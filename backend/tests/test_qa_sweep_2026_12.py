"""Guards for the 2026-12 adversarial sweep.

One test per finding, named after the behaviour it protects. Each was red before its fix:
see dogfood-output/adversarial-2026-12-07/report.md for the evidence.
"""

import io
import os
import subprocess
import zipfile

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageOps
from pypdf import PdfReader, PdfWriter


def _pdf_bytes(pages: int = 1) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _file(name: str = "a.pdf", content: bytes | None = None, ctype: str = "application/pdf"):
    return {"file": (name, content if content is not None else _pdf_bytes(), ctype)}


# ---------------------------------------------------------------- H1 SVG render cap


def _svg(width: str | None, height: str | None, body: str = "") -> bytes:
    attrs = ""
    if width is not None:
        attrs += f' width="{width}"'
    if height is not None:
        attrs += f' height="{height}"'
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg"{attrs}>'
        f'<rect width="100%" height="100%" fill="#369"/>{body}</svg>'
    ).encode()


def test_svg_intrinsic_dimensions_are_capped(client: TestClient):
    response = client.post(
        "/api/image/convert",
        files={"file": ("bomb.svg", _svg("8001", "100"), "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert response.status_code == 400
    assert "8000" in response.json()["detail"]


def test_svg_within_the_cap_still_converts(client: TestClient):
    response = client.post(
        "/api/image/convert",
        files={"file": ("ok.svg", _svg("120", "80"), "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.size == (120, 80)


def test_svg_without_dimensions_uses_the_bounded_default(client: TestClient):
    """No width/height/viewBox: a renderer uses the 300x150 replaced-element default."""
    response = client.post(
        "/api/image/convert",
        files={"file": ("nosize.svg", _svg(None, None), "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert response.status_code == 200


def test_svg_viewbox_is_the_intrinsic_size_when_dimensions_are_missing(client: TestClient):
    """A viewBox-only SVG renders at the viewBox extent, so a huge one must be refused."""
    svg = (
        b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20000 20000">'
        b'<rect width="20000" height="20000" fill="#369"/></svg>'
    )
    response = client.post(
        "/api/image/convert",
        files={"file": ("vb.svg", svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert response.status_code == 400


def test_svg_with_a_long_header_is_still_read(client: TestClient):
    """A legal SVG can carry kilobytes of DOCTYPE/comment before the root element."""
    long_header = b"<!-- " + b"x" * 6000 + b" -->"
    svg = long_header + _svg("100", "100")
    response = client.post(
        "/api/image/convert",
        files={"file": ("long.svg", svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert response.status_code == 200


# ---------------------------------------------------------------- H2 zip bomb


def _docx_with(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        )
        archive.writestr("word/document.xml", "<w:document/>")
        for name, data in entries.items():
            archive.writestr(name, data)
    return buf.getvalue()


def test_office_archive_with_a_bomb_part_is_refused(client: TestClient, monkeypatch):
    import app.validation as validation

    monkeypatch.setattr(validation, "MAX_OFFICE_PART_MB", 1)
    bomb = _docx_with({"word/media/bomb.bin": b"\0" * (2 * 1024 * 1024)})
    response = client.post(
        "/api/docx-to-pdf",
        files=_file(
            "bomb.docx",
            bomb,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
    )
    assert response.status_code == 400
    assert "unpack" in response.json()["detail"]


def test_office_archive_with_too_many_parts_is_refused(client: TestClient, monkeypatch):
    import app.validation as validation

    monkeypatch.setattr(validation, "MAX_OFFICE_ENTRIES", 10)
    many = _docx_with({f"word/media/{i}.bin": b"x" for i in range(11)})
    response = client.post(
        "/api/docx-to-pdf",
        files=_file(
            "many.docx",
            many,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
    )
    assert response.status_code == 400


# ---------------------------------------------------------------- H3 request amplification


def test_page_selection_is_capped(client: TestClient):
    response = client.post(
        "/api/organize",
        files=_file(),
        data={"page_order": "1," * 400},
    )
    assert response.status_code == 400
    assert "limit is" in response.json()["detail"]


def test_merge_plan_block_count_is_capped(client: TestClient):
    import json

    plan = json.dumps([{"file": 0, "pages": "1"}] * 201)
    response = client.post(
        "/api/merge",
        files=[
            ("files", ("a.pdf", _pdf_bytes(), "application/pdf")),
            ("files", ("b.pdf", _pdf_bytes(), "application/pdf")),
        ],
        data={"plan": plan},
    )
    assert response.status_code == 400
    assert "at most" in response.json()["detail"]


def test_merge_plan_output_pages_are_capped(client: TestClient):
    import json

    plan = json.dumps([{"file": 0, "pages": "all"}] * 20)
    response = client.post(
        "/api/merge",
        files=[
            ("files", ("a.pdf", _pdf_bytes(300), "application/pdf")),
            ("files", ("b.pdf", _pdf_bytes(), "application/pdf")),
        ],
        data={"plan": plan},
    )
    assert response.status_code == 400
    assert "3000" in response.json()["detail"]


# ---------------------------------------------------------------- H4 crop EXIF


def _exif_photo() -> bytes:
    """300x200 raw, Orientation=6 (displayed 200x300): left half red, right half blue."""
    image = Image.new("RGB", (300, 200), "blue")
    image.paste(Image.new("RGB", (150, 200), "red"), (0, 0))
    exif = Image.Exif()
    exif[274] = 6
    buf = io.BytesIO()
    image.save(buf, "JPEG", quality=95, exif=exif)
    return buf.getvalue()


def test_crop_uses_the_browser_visible_orientation(client: TestClient):
    raw = Image.open(io.BytesIO(_exif_photo()))
    displayed = ImageOps.exif_transpose(raw)
    assert displayed.size == (200, 300)
    box = (0, 0, 100, 150)  # top-left quadrant of what the user sees
    response = client.post(
        "/api/image/crop",
        files=_file("photo.jpg", _exif_photo(), "image/jpeg"),
        data={"x": box[0], "y": box[1], "width": box[2], "height": box[3]},
    )
    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.size == (100, 150)
        expected = displayed.crop(box).resize((1, 1)).getpixel((0, 0))
        actual = out.convert("RGB").resize((1, 1)).getpixel((0, 0))
    assert all(abs(a - b) <= 30 for a, b in zip(expected, actual)), (expected, actual)


# ---------------------------------------------------------------- H5 AES-256


def test_protect_uses_aes_256(client: TestClient):
    response = client.post("/api/protect", files=_file(), data={"password": "pw-test-123"})
    assert response.status_code == 200
    # AES-256 is the /AESV3 crypt filter (PDF 2.0 / ISO 32000-2); RC4-128 has none.
    assert b"/AESV3" in response.content


# ---------------------------------------------------------------- H6 workflow fallback


def _workflow_engine():
    from app.tasks.pdf import workflow_engine

    return workflow_engine


def test_workflow_ocr_falls_back_when_the_cleanup_worker_crashes(monkeypatch):
    engine = _workflow_engine()

    def fake_enhance(*args, **kwargs):
        raise RuntimeError("worker exited without a result")

    monkeypatch.setattr(engine, "enhance_scan_path", fake_enhance)
    monkeypatch.setattr(engine, "ocr_pdf_task", lambda *a, **k: (b"%PDF-1.4 ocr", "o.pdf"))
    options = {
        "preprocess": True,
        "mode": "ocr_clean",
        "deskew": True,
        "remove_shadows": True,
        "only_scanned_pages": True,
        "dpi": 300,
        "language": "eng",
    }
    assert engine._run_path_step("ocr", options, "input.pdf") == b"%PDF-1.4 ocr"


def test_workflow_ocr_falls_back_on_a_cleanup_cap(monkeypatch):
    engine = _workflow_engine()
    from app.errors import DomainError

    def fake_enhance(*args, **kwargs):
        raise DomainError("This job would process 41 scanned pages", status_code=400)

    monkeypatch.setattr(engine, "enhance_scan_path", fake_enhance)
    monkeypatch.setattr(engine, "ocr_pdf_task", lambda *a, **k: (b"%PDF-1.4 ocr", "o.pdf"))
    options = {"preprocess": True, "language": "eng"}
    assert engine._run_path_step("ocr", options, "input.pdf") == b"%PDF-1.4 ocr"


# ---------------------------------------------------------------- H7 the 500 family


def test_rotate_rejects_nan(client: TestClient):
    response = client.post("/api/rotate", files=_file(), data={"rotation": "nan"})
    assert response.status_code == 400


def test_rotate_rejects_infinity(client: TestClient):
    response = client.post("/api/rotate", files=_file(), data={"rotation": "inf"})
    assert response.status_code == 400


def test_pdf_to_images_answers_400_for_corrupt_bytes(client: TestClient):
    response = client.post(
        "/api/pdf-to-images",
        files=_file(content=b"%PDF-1.4\nnot really a pdf"),
        data={"format": "png", "dpi": "72", "pages": "1"},
    )
    assert response.status_code == 400


def test_compress_refuses_unreadable_input(client: TestClient):
    response = client.post(
        "/api/compress",
        files=_file(content=b"%PDF-1.4\nnot really a pdf"),
        data={"quality": "medium"},
    )
    assert response.status_code == 400
    assert "corrupt" in response.json()["detail"].lower()


def test_compress_refuses_an_encrypted_input(client: TestClient):
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("secret", algorithm="AES-256")
    buf = io.BytesIO()
    writer.write(buf)
    response = client.post(
        "/api/compress", files=_file(content=buf.getvalue()), data={"quality": "medium"}
    )
    assert response.status_code == 422
    assert "unlock" in response.json()["detail"].lower()


# ---------------------------------------------------------------- M3 target rung cleanup


def test_target_attempt_cleans_a_partial_output_when_ghostscript_fails(tmp_path, monkeypatch):
    from app.tasks.pdf import compress as compress_mod

    def fake_run_tool(cmd, timeout=None):
        output = next(a for a in cmd if a.startswith("-sOutputFile=")).split("=", 1)[1]
        with open(output, "wb") as handle:
            handle.write(b"%PDF-1.4 partial")
        raise subprocess.TimeoutExpired(cmd, timeout or 1)

    monkeypatch.setattr(compress_mod, "run_tool", fake_run_tool)
    source = tmp_path / "in.pdf"
    source.write_bytes(_pdf_bytes())
    with pytest.raises(subprocess.TimeoutExpired):
        compress_mod._compress_to_target(str(source), len(source.read_bytes()), 1024, str(tmp_path))
    assert list(tmp_path.glob("target_*.pdf")) == []


def test_empty_ghostscript_output_is_an_error_not_a_miss(tmp_path, monkeypatch):
    from app.errors import DomainError
    from app.tasks.pdf import compress as compress_mod

    def fake_run_tool(cmd, timeout=None):
        output = next(a for a in cmd if a.startswith("-sOutputFile=")).split("=", 1)[1]
        open(output, "wb").close()

    monkeypatch.setattr(compress_mod, "run_tool", fake_run_tool)
    source = tmp_path / "in.pdf"
    source.write_bytes(_pdf_bytes())
    outputs: list[str] = []
    with pytest.raises(DomainError):
        compress_mod._target_attempt(str(source), str(tmp_path), 100, "/ebook", 5, outputs)


# ---------------------------------------------------------------- M4 signature notice


def test_target_rewrite_keeps_the_signature_notice(client: TestClient, monkeypatch):
    from app import notices
    from app.routers import pdf as pdf_router
    from app.tasks.pdf.compress import CompressResult

    monkeypatch.setattr(
        pdf_router, "signature_headers", lambda path: notices.headers(notices.SIGNATURES_INVALIDATED)
    )
    monkeypatch.setattr(
        pdf_router,
        "compress_pdf_task",
        lambda *a, **k: CompressResult(
            data=b"%PDF-1.4 rewritten",
            download_name="c.pdf",
            original_size=100,
            output_size=90,
            notice_code=notices.TARGET_NOT_REACHED,
            target_bytes=50,
            target_reached=False,
            strategy="best_effort",
            returned_original=False,
        ),
    )
    response = client.post("/api/compress", files=_file(), data={"target_kb": "100"})
    assert response.status_code == 200
    assert response.headers.get("x-job-code") == "SIGNATURES_INVALIDATED"


def test_unchanged_original_keeps_the_compression_notice(client: TestClient, monkeypatch):
    from app import notices
    from app.routers import pdf as pdf_router
    from app.tasks.pdf.compress import CompressResult

    data = _pdf_bytes()
    monkeypatch.setattr(
        pdf_router, "signature_headers", lambda path: notices.headers(notices.SIGNATURES_INVALIDATED)
    )
    monkeypatch.setattr(
        pdf_router,
        "compress_pdf_task",
        lambda *a, **k: CompressResult(
            data=data,
            download_name="c.pdf",
            original_size=len(data),
            output_size=len(data),
            notice_code=notices.ALREADY_OPTIMIZED,
            returned_original=True,
        ),
    )
    response = client.post("/api/compress", files=_file(), data={"quality": "medium"})
    assert response.headers.get("x-job-code") == "ALREADY_OPTIMIZED"


# ---------------------------------------------------------------- M12 / L12 contracts


def test_compress_validates_quality_in_target_mode(client: TestClient):
    response = client.post(
        "/api/compress", files=_file(), data={"target_kb": "100", "quality": "banana"}
    )
    assert response.status_code == 400


def _owner_only_encrypted() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("", owner_password="owner-secret", algorithm="AES-256")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_unlock_accepts_restriction_only_files_without_a_password(client: TestClient):
    response = client.post("/api/unlock", files=_file(content=_owner_only_encrypted()))
    assert response.status_code == 200


def test_unlock_without_a_password_says_the_open_password_is_needed(client: TestClient):
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("secret", algorithm="AES-256")
    buf = io.BytesIO()
    writer.write(buf)
    response = client.post("/api/unlock", files=_file(content=buf.getvalue()))
    assert response.status_code == 400
    assert "open password" in response.json()["detail"]


def test_sign_rejects_a_corrupt_signature_image(client: TestClient):
    response = client.post(
        "/api/sign",
        files={
            "file": ("a.pdf", _pdf_bytes(), "application/pdf"),
            "signature": ("sig.png", b"this is not a png", "image/png"),
        },
    )
    assert response.status_code == 400


# ---------------------------------------------------------------- M1 rasterise streaming


def test_sparse_page_selection_renders_only_selected_pages(client: TestClient):
    import zipfile

    from app.storage import ensure_tmp_dir
    from app.tasks.pdf.rasterise import pdf_to_images_task

    name = "qa_sparse.pdf"
    with open(os.path.join(ensure_tmp_dir(), name), "wb") as handle:
        handle.write(_pdf_bytes(3))
    data, download = pdf_to_images_task(f"tmp/{name}", "png", 72, pages="1,3")
    assert download.endswith(".zip")
    names = sorted(zipfile.ZipFile(io.BytesIO(data)).namelist())
    assert names == ["page_1.png", "page_3.png"]
