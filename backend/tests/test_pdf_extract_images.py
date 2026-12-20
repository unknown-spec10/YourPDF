"""Tests for PDF embedded image extraction and quality/WebP support on /pdf-to-images."""

from __future__ import annotations

import io
import os
import zipfile
import zlib
from pathlib import Path
from unittest.mock import patch

import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import notices
from app.errors import InvalidRequest
from app.limits import MAX_IMAGE_DIMENSION, SourceBudgetExceeded
from app.main import app
from app.tasks.pdf import rasterise
from app.tasks.pdf.encrypted import CORRUPT_PDF_MESSAGE, EncryptedPdf
from app.tasks.pdf.extract_images.engine import extract as extract_engine
from app.tasks.pdf.extract_images.task import extract_pdf_images_task

client = TestClient(app)


def _image_bytes(
    fmt: str = "PNG",
    size: tuple[int, int] = (40, 30),
    color: tuple[int, ...] = (220, 90, 50),
    mode: str = "RGB",
) -> bytes:
    buf = io.BytesIO()
    img = Image.new(mode, size, color)
    save_kwargs = {"quality": 90} if fmt == "JPEG" else {}
    img.save(buf, format=fmt, **save_kwargs)
    img.close()
    return buf.getvalue()


def _build_pdf_with_images(
    path: Path,
    *,
    images: list[tuple[int, bytes]],
    num_pages: int = 2,
    reuse_first_on_last: bool = False,
) -> Path:
    """Create a PDF embedding ``images`` as ``(page_index, raw_bytes)`` pairs."""
    doc = pymupdf.open()
    for _ in range(num_pages):
        doc.new_page(width=400, height=400)

    first_xref: int | None = None
    for idx, (page_idx, raw) in enumerate(images):
        rect = pymupdf.Rect(
            20 + (idx % 3) * 110,
            20 + (idx // 3) * 110,
            120 + (idx % 3) * 110,
            120 + (idx // 3) * 110,
        )
        xref = doc[page_idx].insert_image(rect, stream=raw)
        if first_xref is None:
            first_xref = xref

    if reuse_first_on_last and first_xref is not None and num_pages > 1:
        doc[-1].insert_image(pymupdf.Rect(20, 20, 120, 120), xref=first_xref)

    doc.save(path)
    doc.close()
    return path


def _build_text_only_pdf(path: Path, num_pages: int = 1) -> Path:
    doc = pymupdf.open()
    for i in range(num_pages):
        page = doc.new_page(width=400, height=400)
        page.insert_text((50, 100), f"Page {i + 1}: text only, no raster images.")
    doc.save(path)
    doc.close()
    return path


def test_extract_engine_deduplicates_xref_and_returns_webp(tmp_path: Path):
    img1 = _image_bytes("PNG", (48, 32), (200, 80, 40))
    img2 = _image_bytes("JPEG", (64, 48), (40, 120, 200))
    pdf_path = _build_pdf_with_images(
        tmp_path / "report.pdf",
        images=[(0, img1), (1, img2)],
        num_pages=2,
        reuse_first_on_last=True,
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    result = extract_engine(
        {
            "input_path": str(pdf_path),
            "output_dir": str(out_dir),
            "format": "webp",
            "quality": 80,
            "pages": "all",
            "max_pages": 300,
            "max_images": 200,
        }
    )

    assert len(result.image_files) == 2
    assert not result.images_truncated
    assert result.ext == "webp"
    names = [name for name, _ in result.image_files]
    assert names == ["image_p1_1.webp", "image_p2_1.webp"]
    for _, img_path in result.image_files:
        with Image.open(img_path) as parsed:
            assert parsed.format == "WEBP"


def _noise_png_bytes(size: tuple[int, int] = (40, 30)) -> bytes:
    img = Image.frombytes("RGB", size, os.urandom(size[0] * size[1] * 3))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    img.close()
    return buf.getvalue()


def test_extract_engine_truncates_at_cumulative_byte_budget(tmp_path: Path):
    pdf_path = _build_pdf_with_images(
        tmp_path / "noise.pdf",
        images=[(0, _noise_png_bytes()), (0, _noise_png_bytes()), (0, _noise_png_bytes())],
        num_pages=1,
    )
    base = {
        "input_path": str(pdf_path),
        "format": "png",
        "quality": 85,
        "pages": "all",
        "max_pages": 300,
        "max_images": 200,
    }

    measure_dir = tmp_path / "measure"
    measure_dir.mkdir()
    measured = extract_engine({**base, "output_dir": str(measure_dir)})
    assert len(measured.image_files) == 3
    first_size = measured.image_files[0][1].stat().st_size

    budgeted_dir = tmp_path / "budgeted"
    budgeted_dir.mkdir()
    result = extract_engine({**base, "output_dir": str(budgeted_dir), "max_bytes": first_size})

    # Exactly the first image fits; the rest are refused over budget (size truncation,
    # distinct from the count cap), with the kept file intact.
    assert len(result.image_files) == 1
    assert result.size_truncated is True
    assert result.images_truncated is False
    assert result.image_files[0][1].stat().st_size == first_size


def test_extract_engine_first_image_over_byte_budget_is_400(tmp_path: Path):
    pdf_path = _build_pdf_with_images(
        tmp_path / "noise.pdf",
        images=[(0, _noise_png_bytes())],
        num_pages=1,
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    with pytest.raises(InvalidRequest, match="size limit"):
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
                "max_bytes": 1,
            }
        )


def test_extract_engine_corrupt_embedded_image_is_400_not_500(tmp_path: Path, monkeypatch):
    """A decode failure on one embedded image answers 400, not a worker 500.

    MuPDF sanitizes most corrupt streams itself (placeholder pixels), so the failure is
    injected at the extract_image boundary the engine actually calls.
    """

    class _StubPage:
        def get_images(self, full=True):
            return [(7, 0, 4, 4, 8, "DeviceRGB", "", "Im1", "", 0)]

    class _StubDoc:
        needs_pass = False
        page_count = 1

        def __getitem__(self, _index):
            return _StubPage()

        def extract_image(self, _xref):
            raise RuntimeError("corrupt image stream")

        def close(self):
            return None

    monkeypatch.setattr(pymupdf, "open", lambda *_args, **_kwargs: _StubDoc())
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    with pytest.raises(InvalidRequest, match="could not be decoded"):
        extract_engine(
            {
                "input_path": str(tmp_path / "anything.pdf"),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )


def test_extract_engine_rejects_oversized_smask_dimensions(tmp_path: Path):
    rgba_png = _image_bytes("PNG", (32, 32), (255, 0, 0, 128), mode="RGBA")
    pdf_path = _build_pdf_with_images(
        tmp_path / "smask.pdf",
        images=[(0, rgba_png)],
        num_pages=1,
    )

    # Lie about the smask's width in its dictionary: the pre-decode dimension check must
    # refuse before allocating the mask Pixmap (and never silently produce output).
    doc = pymupdf.open(pdf_path)
    smask_xref = 0
    for image in doc[0].get_images(full=True):
        data = doc.extract_image(int(image[0]))
        smask_xref = int(data.get("smask") or 0)
        if smask_xref:
            break
    assert smask_xref, "expected the RGBA insert to create an smask"
    doc.xref_set_key(smask_xref, "Width", str(MAX_IMAGE_DIMENSION + 1))
    doc.saveIncr()
    doc.close()

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    with pytest.raises(InvalidRequest):
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )


def test_extract_engine_passes_through_native_jpeg_bytes(tmp_path: Path):
    native_jpg = _image_bytes("JPEG", (50, 40), (10, 180, 90))
    pdf_path = _build_pdf_with_images(
        tmp_path / "photo.pdf",
        images=[(0, native_jpg)],
        num_pages=1,
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    result = extract_engine(
        {
            "input_path": str(pdf_path),
            "output_dir": str(out_dir),
            "format": "jpg",
            "quality": 50,
            "pages": "all",
            "max_pages": 300,
            "max_images": 200,
        }
    )

    assert len(result.image_files) == 1
    _, extracted_path = result.image_files[0]
    assert extracted_path.read_bytes() == native_jpg


def test_extract_engine_handles_rgba_smask_to_jpg_and_png(tmp_path: Path):
    rgba_png = _image_bytes("PNG", (32, 32), (255, 0, 0, 128), mode="RGBA")
    pdf_path = _build_pdf_with_images(
        tmp_path / "alpha.pdf",
        images=[(0, rgba_png)],
        num_pages=1,
    )

    out_jpg = tmp_path / "out_jpg"
    out_jpg.mkdir()
    res_jpg = extract_engine(
        {
            "input_path": str(pdf_path),
            "output_dir": str(out_jpg),
            "format": "jpg",
            "quality": 85,
            "pages": "all",
            "max_pages": 300,
            "max_images": 200,
        }
    )
    with Image.open(res_jpg.image_files[0][1]) as parsed:
        assert parsed.format == "JPEG"
        assert parsed.mode == "RGB"

    out_png = tmp_path / "out_png"
    out_png.mkdir()
    res_png = extract_engine(
        {
            "input_path": str(pdf_path),
            "output_dir": str(out_png),
            "format": "png",
            "quality": 85,
            "pages": "all",
            "max_pages": 300,
            "max_images": 200,
        }
    )
    with Image.open(res_png.image_files[0][1]) as parsed:
        assert parsed.format == "PNG"
        assert parsed.mode == "RGBA"


def test_extract_engine_raises_400_on_text_only_pdf(tmp_path: Path):
    pdf_path = _build_text_only_pdf(tmp_path / "text.pdf")
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    with pytest.raises(InvalidRequest) as exc_info:
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )
    assert "No embedded images" in str(exc_info.value)
    assert "Pages to Images" in str(exc_info.value)


def test_extract_engine_enforces_source_pages_and_image_cap(tmp_path: Path):
    pdf_path = _build_pdf_with_images(
        tmp_path / "many.pdf",
        images=[(0, _image_bytes("PNG", (20, 20), (i * 40 % 255, 50, 100))) for i in range(4)],
        num_pages=3,
    )

    out_cap = tmp_path / "out_cap"
    out_cap.mkdir()
    result = extract_engine(
        {
            "input_path": str(pdf_path),
            "output_dir": str(out_cap),
            "format": "png",
            "quality": 85,
            "pages": "all",
            "max_pages": 300,
            "max_images": 2,
        }
    )
    assert len(result.image_files) == 2
    assert result.images_truncated is True

    out_pages = tmp_path / "out_pages"
    out_pages.mkdir()
    with pytest.raises(SourceBudgetExceeded):
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_pages),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 2,
                "max_images": 200,
            }
        )


def test_extract_engine_rejects_oversized_image_dimension_before_decode(
    tmp_path: Path, monkeypatch
):
    pdf_path = _build_pdf_with_images(
        tmp_path / "one.pdf",
        images=[(0, _image_bytes("PNG", (32, 32), (10, 20, 30)))],
        num_pages=1,
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    original_extract = pymupdf.Document.extract_image

    def fake_extract(self, xref):
        data = original_extract(self, xref)
        data["width"] = MAX_IMAGE_DIMENSION + 1
        return data

    monkeypatch.setattr(pymupdf.Document, "extract_image", fake_extract)

    with pytest.raises(InvalidRequest) as exc_info:
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "format": "webp",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )
    assert str(MAX_IMAGE_DIMENSION) in str(exc_info.value)


def _build_flatedecode_image_pdf(
    path: Path,
    *,
    width: int,
    height: int,
    indirect_dims: bool = False,
) -> Path:
    """Create a 1-page PDF with selectable text and a compressed /DeviceGray Image XObject."""
    compressed = zlib.compress(bytes(width * height), level=9)
    doc = pymupdf.open()
    page = doc.new_page(width=400, height=400)
    page.insert_text((50, 100), "Hello world")

    if indirect_dims:
        w_xref = doc.get_new_xref()
        doc.update_object(w_xref, str(width))
        h_xref = doc.get_new_xref()
        doc.update_object(h_xref, str(height))
        width_entry = f"{w_xref} 0 R"
        height_entry = f"{h_xref} 0 R"
    else:
        width_entry = str(width)
        height_entry = str(height)

    img_xref = doc.get_new_xref()
    doc.update_object(
        img_xref,
        f"<< /Type /XObject /Subtype /Image /Width {width_entry} /Height {height_entry} "
        "/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode >>",
    )
    doc.update_stream(img_xref, compressed, compress=False)

    res_type, res_val = doc.xref_get_key(page.xref, "Resources")
    if res_type == "xref":
        res_xref = int(res_val.split()[0])
        doc.xref_set_key(res_xref, "XObject/Im0", f"{img_xref} 0 R")
    else:
        doc.xref_set_key(page.xref, "Resources/XObject/Im0", f"{img_xref} 0 R")
    content_xref = doc.get_new_xref()
    doc.update_object(content_xref, "<< >>")
    doc.update_stream(content_xref, b"q 100 0 0 100 50 150 cm /Im0 Do Q\n")
    existing_contents = page.get_contents()
    refs = " ".join(f"{xref} 0 R" for xref in [*existing_contents, content_xref])
    doc.xref_set_key(page.xref, "Contents", f"[{refs}]")

    doc.save(path)
    doc.close()
    return path


def test_extract_engine_rejects_oversized_flatedecode_before_extract_image(
    tmp_path: Path, monkeypatch
):
    pdf_path = _build_flatedecode_image_pdf(
        tmp_path / "bomb.pdf", width=9000, height=9000, indirect_dims=False
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    extract_calls = 0

    def fail_if_called(self, xref):
        nonlocal extract_calls
        extract_calls += 1
        raise AssertionError("doc.extract_image must not run for oversized XObjects")

    monkeypatch.setattr(pymupdf.Document, "extract_image", fail_if_called)

    with pytest.raises(InvalidRequest) as exc_info:
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )
    assert str(MAX_IMAGE_DIMENSION) in str(exc_info.value)
    assert extract_calls == 0


def test_extract_engine_rejects_indirect_oversized_dimensions_before_extract_image(
    tmp_path: Path, monkeypatch
):
    pdf_path = _build_flatedecode_image_pdf(
        tmp_path / "indirect_bomb.pdf", width=9000, height=100, indirect_dims=True
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    extract_calls = 0

    def fail_if_called(self, xref):
        nonlocal extract_calls
        extract_calls += 1
        raise AssertionError("doc.extract_image must not run for indirect oversized XObjects")

    monkeypatch.setattr(pymupdf.Document, "extract_image", fail_if_called)

    with pytest.raises(InvalidRequest) as exc_info:
        extract_engine(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )
    assert str(MAX_IMAGE_DIMENSION) in str(exc_info.value)
    assert extract_calls == 0


def test_extract_engine_rejects_encrypted_pdf(tmp_path: Path):
    src = _build_text_only_pdf(tmp_path / "plain.pdf")
    enc = tmp_path / "locked.pdf"
    doc = pymupdf.open(src)
    doc.save(enc, encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="owner")
    doc.close()

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    with pytest.raises(EncryptedPdf):
        extract_engine(
            {
                "input_path": str(enc),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )


def test_extract_engine_rejects_corrupt_pdf_with_422_corrupt_code(tmp_path: Path):
    corrupt = tmp_path / "broken.pdf"
    corrupt.write_bytes(b"%PDF-1.4\ntruncated-stream")
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    with pytest.raises(InvalidRequest) as exc_info:
        extract_engine(
            {
                "input_path": str(corrupt),
                "output_dir": str(out_dir),
                "format": "png",
                "quality": 85,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )

    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "CORRUPT_PDF"
    assert exc_info.value.detail == CORRUPT_PDF_MESSAGE


def test_extract_endpoint_corrupt_and_encrypted_are_422(tmp_path: Path):
    corrupt_resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("broken.pdf", b"%PDF-1.4\ntruncated-stream", "application/pdf")},
        data={"mode": "extract", "format": "png"},
    )
    assert corrupt_resp.status_code == 422
    assert corrupt_resp.json()["code"] == "CORRUPT_PDF"
    assert corrupt_resp.json()["detail"] == CORRUPT_PDF_MESSAGE

    src = _build_text_only_pdf(tmp_path / "plain.pdf")
    enc = tmp_path / "locked.pdf"
    doc = pymupdf.open(src)
    doc.save(enc, encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="owner")
    doc.close()

    enc_resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("locked.pdf", enc.read_bytes(), "application/pdf")},
        data={"mode": "extract", "format": "png"},
    )
    assert enc_resp.status_code == 422
    assert enc_resp.json()["code"] == "ENCRYPTED_PDF"
    assert enc_resp.json()["detail"] == "Unlock this PDF before processing."


def test_extract_worker_subprocess_single_and_zip(tmp_path: Path):
    single_pdf = _build_pdf_with_images(
        tmp_path / "single.pdf",
        images=[(0, _image_bytes("PNG", (40, 40), (10, 100, 200)))],
        num_pages=1,
    )
    res_single = extract_pdf_images_task(
        str(single_pdf), "webp", quality=80, original_filename="deck.pdf"
    )
    try:
        assert res_single.download_name == "image_deck.webp"
        assert res_single.image_count == 1
        assert res_single.images_truncated is False
        with Image.open(io.BytesIO(res_single.data)) as img:
            assert img.format == "WEBP"
    finally:
        res_single.cleanup()
    assert not single_pdf.exists()

    multi_pdf = _build_pdf_with_images(
        tmp_path / "multi.pdf",
        images=[
            (0, _image_bytes("PNG", (30, 30), (200, 10, 10))),
            (1, _image_bytes("JPEG", (50, 40), (10, 200, 10))),
        ],
        num_pages=2,
    )
    res_multi = extract_pdf_images_task(
        str(multi_pdf), "jpg", quality=75, original_filename="report.pdf"
    )
    try:
        assert res_multi.download_name == "images_report.zip"
        assert res_multi.image_count == 2
        with zipfile.ZipFile(io.BytesIO(res_multi.data)) as zf:
            assert zf.namelist() == ["image_p1_1.jpg", "image_p2_1.jpg"]
            assert [info.compress_type for info in zf.infolist()] == [
                zipfile.ZIP_STORED,
                zipfile.ZIP_STORED,
            ]
    finally:
        res_multi.cleanup()
    assert not multi_pdf.exists()


def test_endpoint_extract_mode_and_truncation_header(tmp_path: Path, monkeypatch):
    multi_pdf = _build_pdf_with_images(
        tmp_path / "slides.pdf",
        images=[
            (0, _image_bytes("PNG", (24, 24), (255, 0, 0))),
            (0, _image_bytes("PNG", (24, 24), (0, 255, 0))),
            (1, _image_bytes("PNG", (24, 24), (0, 0, 255))),
        ],
        num_pages=2,
    )

    from app.tasks.pdf.extract_images import task as extract_task_mod

    orig_task = extract_task_mod.extract_pdf_images_task

    def capped_task(*args, **kwargs):
        kwargs["max_images"] = 2
        return orig_task(*args, **kwargs)

    monkeypatch.setattr("app.routers.pdf.extract_pdf_images_task", capped_task)

    resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("slides.pdf", multi_pdf.read_bytes(), "application/pdf")},
        data={"mode": "extract", "format": "webp", "quality": "85", "pages": "all"},
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/zip")
    assert resp.headers.get(notices.CODE_HEADER) == notices.IMAGES_TRUNCATED
    assert resp.headers.get(notices.NOTICE_HEADER)
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        assert len(zf.namelist()) == 2
        assert all(info.compress_type == zipfile.ZIP_STORED for info in zf.infolist())


def test_endpoint_extract_mode_text_only_returns_400(tmp_path: Path):
    text_pdf = _build_text_only_pdf(tmp_path / "text.pdf")
    resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("text.pdf", text_pdf.read_bytes(), "application/pdf")},
        data={"mode": "extract", "format": "png"},
    )
    assert resp.status_code == 400
    assert "No embedded images" in resp.json()["detail"]


def test_endpoint_validates_mode_format_and_quality(tmp_path: Path):
    pdf_bytes = _build_text_only_pdf(tmp_path / "sample.pdf").read_bytes()

    bad_mode = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("sample.pdf", pdf_bytes, "application/pdf")},
        data={"mode": "vectors"},
    )
    assert bad_mode.status_code == 400

    bad_fmt = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("sample.pdf", pdf_bytes, "application/pdf")},
        data={"format": "bmp"},
    )
    assert bad_fmt.status_code == 400

    bad_q_low = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("sample.pdf", pdf_bytes, "application/pdf")},
        data={"quality": "0"},
    )
    assert bad_q_low.status_code == 400

    bad_q_high = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("sample.pdf", pdf_bytes, "application/pdf")},
        data={"quality": "101"},
    )
    assert bad_q_high.status_code == 400


def test_endpoint_extract_mode_ignores_dpi_but_pages_mode_validates_it(tmp_path: Path):
    """Shared image-option validation must preserve the pre-extraction branch: extract
    mode never rasterizes pages, so an out-of-range dpi is accepted there and rejected
    only in pages mode."""
    pdf_path = _build_pdf_with_images(
        tmp_path / "dpi.pdf",
        images=[(0, _image_bytes("PNG", (24, 24), (10, 20, 30)))],
        num_pages=1,
    )
    pdf_bytes = pdf_path.read_bytes()

    extract_resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("dpi.pdf", pdf_bytes, "application/pdf")},
        data={"mode": "extract", "format": "png", "dpi": "99999"},
    )
    assert extract_resp.status_code == 200

    pages_resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("dpi.pdf", pdf_bytes, "application/pdf")},
        data={"mode": "pages", "format": "png", "dpi": "99999"},
    )
    assert pages_resp.status_code == 400


@pytest.mark.parametrize(
    ("req_fmt", "expected_ext", "expected_pillow_fmt", "expected_kwargs"),
    [
        ("png", "png", "PNG", {}),
        ("jpg", "jpg", "JPEG", {"quality": 72, "optimize": True}),
        ("jpeg", "jpg", "JPEG", {"quality": 72, "optimize": True}),
        ("webp", "webp", "WEBP", {"quality": 72}),
    ],
)
def test_rasterise_forwards_quality_and_normalizes_format(
    tmp_path: Path, monkeypatch, req_fmt, expected_ext, expected_pillow_fmt, expected_kwargs
):
    monkeypatch.setattr(rasterise, "ensure_tmp_dir", lambda: str(tmp_path))
    pdf_path = _build_text_only_pdf(tmp_path / "one.pdf", num_pages=1)
    recorded_saves: list[tuple[str | None, dict]] = []

    class _SpyImage:
        def __init__(self):
            self._img = Image.new("RGB", (16, 16), (100, 120, 140))

        def save(self, fp, format=None, **kwargs):
            recorded_saves.append((format, dict(kwargs)))
            self._img.save(fp, format=format, **kwargs)

        def close(self):
            self._img.close()

    with patch.object(rasterise, "convert_from_path", return_value=[_SpyImage()]):
        artifact = rasterise.pdf_to_images_task(
            str(pdf_path),
            req_fmt,
            150,
            original_filename="one.pdf",
            pages="1",
            quality=72,
        )
        data, download_name = artifact
    artifact.cleanup()

    assert download_name == f"image_one.{expected_ext}"
    assert recorded_saves == [(expected_pillow_fmt, expected_kwargs)]
    with Image.open(io.BytesIO(data)) as parsed:
        assert parsed.format == expected_pillow_fmt
