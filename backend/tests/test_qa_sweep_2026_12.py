"""Guards for the 2026-12 adversarial sweep.

One test per finding, named after the behaviour it protects. Each was red before its fix:
see dogfood-output/adversarial-2026-12-07/report.md for the evidence.
"""

import io
import os
import re
import subprocess
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageOps
from pypdf import PdfWriter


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
    assert response.status_code == 422
    assert response.json()["code"] == "CORRUPT_PDF"


def test_compress_refuses_unreadable_input(client: TestClient):
    response = client.post(
        "/api/compress",
        files=_file(content=b"%PDF-1.4\nnot really a pdf"),
        data={"quality": "medium"},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "CORRUPT_PDF"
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


@pytest.mark.parametrize(
    "returned_original, expected_code",
    [
        (False, "SIGNATURES_INVALIDATED"),
        (True, "ALREADY_OPTIMIZED"),
    ],
)
def test_signature_notice_precedence(
    client: TestClient, monkeypatch, returned_original, expected_code
):
    """A rewrite of a signed PDF warns about the signature; an untouched original does not."""
    from app import notices
    from app.routers import pdf as pdf_router
    from app.tasks.pdf.compress import CompressResult

    data = _pdf_bytes()
    monkeypatch.setattr(
        pdf_router,
        "compress_pdf_task",
        lambda *a, **k: CompressResult(
            data=data if returned_original else b"%PDF-1.4 rewritten",
            download_name="c.pdf",
            original_size=len(data),
            output_size=len(data),
            notice_code=notices.ALREADY_OPTIMIZED
            if returned_original
            else notices.TARGET_NOT_REACHED,
            target_bytes=None if returned_original else 50,
            target_reached=None if returned_original else False,
            strategy=None if returned_original else "best_effort",
            returned_original=returned_original,
            signatures_invalidated=True,
        ),
    )
    response = client.post(
        "/api/compress",
        files=_file(),
        data={"quality": "medium"} if returned_original else {"target_kb": "100"},
    )
    assert response.status_code == 200
    assert response.headers.get("x-job-code") == expected_code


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


def test_unlock_omitted_password_is_accepted_by_the_router(client: TestClient):
    """The router contract only: no 422 for a missing field. Decryption is covered by
    test_pdf_security.py::test_owner_only_pdf_unlocks_without_a_password."""
    response = client.post("/api/unlock", files=_file(content=_owner_only_encrypted()))
    assert response.status_code == 200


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


# ---------------------------------------------------------------- L10 security headers


def test_security_headers_on_every_response(client: TestClient):
    response = client.get("/health")
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    csp = response.headers["content-security-policy"]
    assert "frame-ancestors 'none'" in csp
    assert "object-src 'none'" in csp
    # Every directive runtime code depends on: PDF.js fetches its blob: URL
    # (connect-src), runs its worker (worker-src), and draws to canvas; previews show
    # data:/blob: images and media; the export's inline bootstrap needs script/style
    # 'unsafe-inline'. Losing one of these breaks the app while the header still looks fine.
    for directive in (
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        "worker-src 'self' blob:",
        "connect-src 'self' blob:",
        "base-uri 'self'",
        "form-action 'self'",
    ):
        assert directive in csp, directive
    # The API carries them too, not only the static export.
    api = client.post("/api/compress", files=_file(), data={"quality": "low"})
    assert api.headers["x-content-type-options"] == "nosniff"


# ---------------------------------------------------------------- L5 workflow copy


def test_workflow_without_steps_asks_for_a_step(client: TestClient):
    response = client.post(
        "/api/workflow/run", files=[("files", ("a.pdf", _pdf_bytes(), "application/pdf"))]
    )
    assert response.status_code == 400
    assert "Add at least one workflow step" in response.json()["detail"]


# ---------------------------------------------------------------- remaining guard gaps


def test_standalone_ocr_falls_back_when_the_cleanup_worker_crashes(tmp_path, monkeypatch):
    """Same policy as the workflow path: a crashed cleanup worker is not a failed OCR."""
    import app.tasks.pdf.enhance_scan.task as enhance_task
    from app.tasks.pdf import ocr as ocr_tasks

    source = tmp_path / "scan.pdf"
    source.write_bytes(_pdf_bytes())
    seen = {}

    def fake_enhance(path, *, options, keep_input=False):
        raise RuntimeError("worker exited without a result")

    def fake_ocr(input_path, language, original_filename=None, *, lossless=False, **kwargs):
        seen["input"] = input_path
        return b"%PDF-1.4 ocr", "ocr.pdf"

    monkeypatch.setattr(enhance_task, "enhance_scan_task", fake_enhance)
    monkeypatch.setattr(ocr_tasks, "ocr_pdf_task", fake_ocr)

    result = ocr_tasks.preprocess_ocr_task(str(source), "eng", original_filename="scan.pdf")
    assert result.cleanup_skipped is True
    assert Path(seen["input"]) == source


def test_target_ladder_stops_when_the_time_budget_runs_out(tmp_path, monkeypatch):
    """The wall-clock budget is the only thing between a pathological file and five full
    Ghostscript passes; deleting the break must fail a test."""
    from app.tasks.pdf import compress as compress_mod

    monkeypatch.setattr(compress_mod, "TARGET_SEARCH_TIMEOUT_SEC", -1)
    calls = []

    def fake_attempt(*args, **kwargs):
        calls.append(args)
        return args[0], 1

    monkeypatch.setattr(compress_mod, "_target_attempt", fake_attempt)
    source = tmp_path / "in.pdf"
    source.write_bytes(_pdf_bytes())
    data, reached, strategy, code = compress_mod._compress_to_target(
        str(source), len(_pdf_bytes()), 1024, str(tmp_path)
    )
    assert calls == []
    assert reached is False and code == "TARGET_NOT_REACHED"


def test_target_mode_timeout_is_504(tmp_path, monkeypatch):
    import subprocess

    from app.errors import DomainError
    from app.tasks.pdf import compress as compress_mod
    from tests.test_compress import _big_pdf

    def fake_attempt(file_path, output_dir, resolution, preset, timeout, outputs, **kwargs):
        raise subprocess.TimeoutExpired("gs", timeout)

    monkeypatch.setattr(compress_mod, "_target_attempt", fake_attempt)
    source = tmp_path / "in.pdf"
    content = _big_pdf(20_000)
    assert len(content) > 10 * 1024
    source.write_bytes(content)
    with pytest.raises(DomainError) as caught:
        compress_mod.compress_pdf_task(str(source), "medium", target_kb=10)
    assert caught.value.http_status == 504


@pytest.mark.parametrize("target", ["20481", "abc", "10.5"])
def test_target_field_edges(client: TestClient, target):
    response = client.post("/api/compress", files=_file(), data={"target_kb": target})
    assert response.status_code in (400, 422)


def test_target_upper_bound_is_accepted(client: TestClient):
    response = client.post("/api/compress", files=_file(), data={"target_kb": "20480"})
    assert response.status_code == 200


def test_workflow_compress_target_out_of_range_is_400(client: TestClient):
    import json

    steps = json.dumps([{"tool": "compress", "options": {"target_kb": 5}}])
    response = client.post(
        "/api/workflow/run",
        files=[("files", ("a.pdf", _pdf_bytes(), "application/pdf"))],
        data={"steps": steps},
    )
    assert response.status_code == 400


def _exif_six_jpeg() -> bytes:
    image = Image.new("RGB", (300, 200), "red")
    exif = Image.Exif()
    exif[274] = 6
    buf = io.BytesIO()
    image.save(buf, "JPEG", quality=95, exif=exif)
    return buf.getvalue()


@pytest.mark.parametrize(
    "path,data,expected",
    [
        ("/api/image/convert", {"target_format": "png"}, (200, 300)),
        ("/api/image/resize", {"percentage": "100", "maintain_aspect": "true"}, (200, 300)),
        ("/api/image/rotate", {"angle": "90"}, (300, 200)),
        ("/api/image/watermark", {"text": "X"}, (200, 300)),
        ("/api/image/compress", {"quality": "40"}, (200, 300)),
    ],
)
def test_image_tools_bake_exif_orientation(client: TestClient, path, data, expected):
    """Every re-encoding tool must output the orientation the browser shows, not raw pixels."""
    response = client.post(
        path, files=_file("photo.jpg", _exif_six_jpeg(), "image/jpeg"), data=data
    )
    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.size == expected
        # Dropping the tag without transposing would show a sideways image, so the saved
        # pixels must carry the orientation.
        assert out.getexif().get(274) in (None, 1)


def test_animated_webp_compression_keeps_every_frame(client: TestClient):
    frames = [Image.new("RGB", (60, 40), colour) for colour in ("red", "green", "blue")]
    buf = io.BytesIO()
    frames[0].save(buf, "WEBP", save_all=True, append_images=frames[1:], duration=100, loop=0)
    response = client.post(
        "/api/image/compress",
        files=_file("anim.webp", buf.getvalue(), "image/webp"),
        data={"quality": "75"},
    )
    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as out:
        assert getattr(out, "n_frames", 1) >= 3


def _animated_webp_bytes(width: int, height: int, n_frames: int) -> bytes:
    frames = [
        Image.new("RGB", (width, height), color=((i * 11) % 256, (i * 23) % 256, (i * 37) % 256))
        for i in range(n_frames)
    ]
    buf = io.BytesIO()
    frames[0].save(
        buf,
        format="WEBP",
        save_all=True,
        append_images=frames[1:],
        duration=50,
        loop=0,
    )
    return buf.getvalue()


def test_animated_webp_exceeding_frame_budget_is_400(client: TestClient):
    from app.limits import MAX_ANIMATED_FRAMES

    payload = _animated_webp_bytes(16, 16, MAX_ANIMATED_FRAMES + 1)
    response = client.post(
        "/api/v1/image/compress",
        files=_file("many_frames.webp", payload, "image/webp"),
        data={"quality": "75"},
    )
    assert response.status_code == 400
    assert str(MAX_ANIMATED_FRAMES) in response.json()["detail"]


def test_animated_webp_exceeding_total_pixel_budget_is_400(client: TestClient):
    from app.limits import MAX_ANIMATED_TOTAL_PIXELS

    # 20 frames x 2000x2000 = 80,000,000 pixels > 64,000,000 (each axis <= MAX_IMAGE_DIMENSION).
    payload = _animated_webp_bytes(2000, 2000, 20)
    assert 2000 * 2000 * 20 > MAX_ANIMATED_TOTAL_PIXELS
    response = client.post(
        "/api/v1/image/compress",
        files=_file("huge_pixels.webp", payload, "image/webp"),
        data={"quality": "75"},
    )
    assert response.status_code == 400
    assert "total pixels" in response.json()["detail"].lower()


def test_animated_webp_exceeding_max_image_dimension_is_400(client: TestClient):
    from app.limits import MAX_IMAGE_DIMENSION

    # 2 frames x 8100x1000 = 16.2 MP (under total pixel & frame caps, and under
    # MAX_COMPRESS_IMAGE_DIMENSION, but over MAX_IMAGE_DIMENSION on width).
    payload = _animated_webp_bytes(MAX_IMAGE_DIMENSION + 100, 1000, 2)
    response = client.post(
        "/api/v1/image/compress",
        files=_file("wide_anim.webp", payload, "image/webp"),
        data={"quality": "75"},
    )
    assert response.status_code == 400
    assert str(MAX_IMAGE_DIMENSION) in response.json()["detail"]


def test_animated_webp_20_frame_8100x1000_rejected_fast(client: TestClient):
    # Verification scenario: 20 frames x 8100x1000 = 162,000,000 total pixels.
    payload = _animated_webp_bytes(8100, 1000, 20)
    response = client.post(
        "/api/v1/image/compress",
        files=_file("bomb.webp", payload, "image/webp"),
        data={"quality": "75"},
    )
    assert response.status_code == 400


def test_compress_image_task_enforces_animated_budget_defense_in_depth(tmp_path):
    from app.errors import InvalidRequest
    from app.tasks.image_tasks import compress_image_task

    src = tmp_path / "bomb.webp"
    src.write_bytes(_animated_webp_bytes(2000, 2000, 20))
    with pytest.raises(InvalidRequest, match="total pixels"):
        compress_image_task(str(src), quality=75, original_filename="bomb.webp")


def test_animated_budget_excludes_heif_and_handles_malformed_n_frames():
    from app.limits import validate_animated_image_budget

    class _FakeImage:
        def __init__(self, size, n_frames=1, is_animated=False, fmt=None):
            self.size = size
            self.n_frames = n_frames
            self.is_animated = is_animated
            self.format = fmt

    # Multi-frame HEIF/AVIF (Live Photo) is excluded because only frame 0 is decoded.
    validate_animated_image_budget(
        _FakeImage((4000, 3000), n_frames=200, is_animated=True, fmt="HEIF"), ext=".heic"
    )
    validate_animated_image_budget(
        _FakeImage((4000, 3000), n_frames=200, is_animated=True, fmt="AVIF"), ext=".avif"
    )
    # Single-frame oversized photo (<= 12,000 px) is not rejected by the animated budget.
    validate_animated_image_budget(
        _FakeImage((12000, 8000), n_frames=1, is_animated=False, fmt="JPEG"), ext=".jpg"
    )
    # Missing or malformed n_frames safely falls back to 1.
    for bad_frames in (None, 0, -5, "bad", True, float("nan")):
        validate_animated_image_budget(
            _FakeImage((100, 100), n_frames=bad_frames, is_animated=False, fmt="WEBP"),
            ext=".webp",
        )


def _drive_middleware(middleware_cls, path):
    from starlette.applications import Starlette
    from starlette.responses import PlainTextResponse
    from starlette.routing import Route
    from starlette.testclient import TestClient as StarletteClient

    async def ok(request):
        if request.url.path == "/missing":
            return PlainTextResponse("nope", status_code=404)
        return PlainTextResponse("ok")

    inner = Starlette(routes=[Route("/{rest:path}", ok)])
    wrapped = middleware_cls(inner)
    return StarletteClient(wrapped).get(path)


def test_cache_middleware_policies():
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from web.serve import StaticCacheHeadersMiddleware as Cache

    assert _drive_middleware(Cache, "/tools/").headers["cache-control"] == "no-cache"
    assert (
        _drive_middleware(Cache, "/tools/__next.tools.txt").headers["cache-control"] == "no-cache"
    )
    assert (
        _drive_middleware(Cache, "/_next/static/chunk.js").headers["cache-control"]
        == "public, max-age=31536000, immutable"
    )
    assert (
        _drive_middleware(Cache, "/brand/logo.png").headers["cache-control"]
        == "public, max-age=3600"
    )
    assert _drive_middleware(Cache, "/api/anything").headers.get("cache-control") is None
    assert _drive_middleware(Cache, "/missing").headers["cache-control"] == "no-store"


# ---------------------------------------------------------------- request id hygiene


def test_untrusted_request_id_is_replaced(client: TestClient):
    """A Latin-1 id is echoed as a header and logged, so it must be replaced with a fresh one."""
    response = client.post(
        "/api/compress",
        files=_file(),
        data={"quality": "low"},
        headers={"X-Request-ID": b"abc\xff"},
    )
    assert response.status_code == 200
    echoed = response.headers["x-request-id"]
    assert echoed != "abc\u00ff"
    assert re.fullmatch(r"[0-9a-f]{12}", echoed)


# ---------------------------------------------------------------- storage failures are 5xx


def test_storage_failure_is_a_server_error_without_a_path(client: TestClient, monkeypatch):
    """A full disk or a permission error is the server's fault, and its message names no path."""
    import shutil

    def broken(src, dst, length=0):
        raise OSError("No space left on device: C:\\secret\\path")

    monkeypatch.setattr(shutil, "copyfileobj", broken)
    response = client.post("/api/compress", files=_file(), data={"quality": "low"})

    assert response.status_code >= 500
    detail = response.json()["detail"]
    assert "secret" not in detail and "C:\\" not in detail


# ---------------------------------------------------------------- malformed PDFs through workers


@pytest.mark.parametrize(
    "path,data",
    [
        ("/api/compare/text", {}),
        ("/api/compare/visual", {"page_a": "1", "page_b": "1"}),
        ("/api/pdf-to-markdown", {"pages": "all"}),
    ],
)
def test_worker_backed_tools_answer_400_for_a_malformed_pdf(client: TestClient, path, data):
    """Passes the %PDF magic gate but cannot be opened: a 400, never a 500 with a path."""
    malformed = b"%PDF-1.7\nthis is not really a pdf"
    fields = {
        "file_a": ("a.pdf", malformed, "application/pdf"),
        "file_b": ("b.pdf", malformed, "application/pdf"),
    }
    if path.startswith("/api/compare"):
        files = fields
    else:
        files = {"file": ("a.pdf", malformed, "application/pdf")}
    response = client.post(path, files=files, data=data)
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "Traceback" not in detail and "upload_" not in detail
