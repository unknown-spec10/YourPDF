"""Tests for header-only image upload validation and task-level decode error mapping."""

from __future__ import annotations

import io
import json
import os
from unittest.mock import patch

import pytest
from PIL import Image, ImageFile
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas
from starlette.datastructures import UploadFile

from app.errors import InvalidRequest
from app.limits import (
    MAX_ANIMATED_IMAGE_FRAMES,
    MAX_COMPRESS_IMAGE_DIMENSION,
    MAX_GATE_DECODE_PIXELS,
    MAX_IMAGE_DIMENSION,
)
from app.storage import ensure_tmp_dir
from app.validation import validate_image_content


def _make_textured_image(fmt: str, size: tuple[int, int] = (200, 200), mode: str = "RGB") -> bytes:
    """Create a non-trivial image so half-truncated payloads keep valid headers but lack pixel tail."""
    img = Image.new(mode, size)
    px = img.load()
    for y in range(0, size[1], 4):
        for x in range(0, size[0], 4):
            if mode == "RGBA":
                px[x, y] = ((x * 7) % 256, (y * 13) % 256, ((x + y) * 3) % 256, 255)
            else:
                px[x, y] = ((x * 7) % 256, (y * 13) % 256, ((x + y) * 3) % 256)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _make_truncated_image(fmt: str) -> bytes:
    raw = _make_textured_image(fmt)
    return raw[: len(raw) // 2]


def _make_pdf() -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    c.drawString(72, 720, "upload gate test")
    c.showPage()
    c.save()
    return buf.getvalue()


def _tmp_entries() -> set[str]:
    """Snapshot tmp_root entries excluding rotating app log files."""
    tmp_dir = ensure_tmp_dir()
    return {name for name in os.listdir(tmp_dir) if not name.startswith("yourpdf.log")}


# --- Header-only gate unit tests + optimization regression test ------------------------


@pytest.mark.parametrize(
    ("fmt", "filename"),
    [
        ("JPEG", "photo.jpg"),
        ("PNG", "graphic.png"),
        ("WEBP", "modern.webp"),
        ("HEIF", "phone.heic"),
        ("AVIF", "nextgen.avif"),
    ],
)
def test_validate_image_content_never_calls_load(
    monkeypatch: pytest.MonkeyPatch, fmt: str, filename: str
) -> None:
    """Optimization regression guard: validate_image_content must never decode pixels via load()."""
    raw = _make_textured_image(fmt, size=(128, 96))
    upload = UploadFile(file=io.BytesIO(raw), filename=filename)

    load_calls: list[str] = []

    def _forbid_load(self, *args, **kwargs):
        load_calls.append(type(self).__name__)
        raise AssertionError(f"validate_image_content called load() on {type(self).__name__}")

    monkeypatch.setattr(Image.Image, "load", _forbid_load)
    monkeypatch.setattr(ImageFile.ImageFile, "load", _forbid_load)

    validate_image_content(upload)
    assert load_calls == []
    assert upload.file.tell() == 0


def test_validate_image_content_rejects_invalid_header() -> None:
    upload = UploadFile(file=io.BytesIO(b"not an image at all"), filename="fake.jpg")
    with pytest.raises(InvalidRequest) as exc_info:
        validate_image_content(upload)
    assert exc_info.value.http_status == 400
    assert upload.file.tell() == 0


@pytest.mark.parametrize(
    ("fmt", "filename"),
    [("JPEG", "photo.jpg"), ("PNG", "graphic.png")],
)
def test_validate_image_content_rejects_truncated_jpeg_png_by_trailer(
    fmt: str, filename: str
) -> None:
    """Truncated JPEG/PNG lack their EOI/IEND trailer on every Pillow build.

    ``img.load()`` alone is not a reliable truncation oracle (some libjpeg builds
    decode a half-truncated JPEG with filled-in data instead of raising), so the
    gate checks the end-of-stream marker directly.
    """
    upload = UploadFile(file=io.BytesIO(_make_truncated_image(fmt)), filename=filename)
    with pytest.raises(InvalidRequest) as exc_info:
        validate_image_content(upload)
    assert exc_info.value.http_status == 400
    assert upload.file.tell() == 0


@pytest.mark.parametrize(
    ("fmt", "filename"),
    [("JPEG", "photo.jpg"), ("PNG", "graphic.png")],
)
def test_validate_image_content_accepts_valid_and_zero_padded_jpeg_png(
    fmt: str, filename: str
) -> None:
    valid = _make_textured_image(fmt, size=(64, 48))
    for payload in (valid, valid + b"\x00\x00\x00"):
        upload = UploadFile(file=io.BytesIO(payload), filename=filename)
        validate_image_content(upload)
        assert upload.file.tell() == 0


@pytest.mark.parametrize("size", [(0, 100), (100, 0), (-1, 50)])
def test_validate_image_content_rejects_non_positive_dimensions(
    monkeypatch: pytest.MonkeyPatch, size: tuple[int, int]
) -> None:
    class _FakeZeroImage:
        def __init__(self, dims: tuple[int, int]) -> None:
            self.size = dims

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    monkeypatch.setattr("app.validation.Image.open", lambda *_a, **_kw: _FakeZeroImage(size))
    upload = UploadFile(file=io.BytesIO(b"header"), filename="zero.png")
    with pytest.raises(InvalidRequest) as exc_info:
        validate_image_content(upload)
    assert exc_info.value.http_status == 400


def test_validate_image_content_enforces_dimension_and_pixel_caps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeImage:
        def __init__(self, dims: tuple[int, int]) -> None:
            self.size = dims

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    monkeypatch.setattr(
        "app.validation.Image.open",
        lambda *_a, **_kw: _FakeImage((MAX_IMAGE_DIMENSION + 1, 100)),
    )
    upload = UploadFile(file=io.BytesIO(b"header"), filename="wide.jpg")
    with pytest.raises(InvalidRequest, match=str(MAX_IMAGE_DIMENSION)):
        validate_image_content(upload)

    monkeypatch.setattr(
        "app.validation.Image.open",
        lambda *_a, **_kw: _FakeImage((MAX_COMPRESS_IMAGE_DIMENSION, MAX_COMPRESS_IMAGE_DIMENSION)),
    )
    upload_px = UploadFile(file=io.BytesIO(b"header"), filename="huge.jpg")
    with pytest.raises(InvalidRequest, match="megapixels"):
        validate_image_content(
            upload_px,
            max_dimension=MAX_COMPRESS_IMAGE_DIMENSION,
            max_pixels=MAX_GATE_DECODE_PIXELS,
        )


def test_validate_image_content_enforces_decompression_bomb_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = _make_textured_image("PNG", size=(64, 64))
    upload = UploadFile(file=io.BytesIO(raw), filename="bomb.png")
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 100)
    with pytest.raises(InvalidRequest) as exc_info:
        validate_image_content(upload)
    assert exc_info.value.http_status == 400


def test_validate_image_content_enforces_animated_frame_and_pixel_budgets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeMultiFrameImage:
        def __init__(self, dims: tuple[int, int], n_frames: int, fmt: str) -> None:
            self.size = dims
            self.n_frames = n_frames
            self.is_animated = n_frames > 1
            self.format = fmt

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    # Exceeds cumulative 64 MP animated pixel budget (80 * 1000 * 1000 = 80 MP).
    monkeypatch.setattr(
        "app.validation.Image.open",
        lambda *_a, **_kw: _FakeMultiFrameImage((1000, 1000), 80, "GIF"),
    )
    with pytest.raises(InvalidRequest, match="megapixel"):
        validate_image_content(UploadFile(file=io.BytesIO(b"gif"), filename="big.gif"))

    # Exceeds frame count budget.
    monkeypatch.setattr(
        "app.validation.Image.open",
        lambda *_a, **_kw: _FakeMultiFrameImage((10, 10), MAX_ANIMATED_IMAGE_FRAMES + 1, "GIF"),
    )
    with pytest.raises(InvalidRequest, match="frames"):
        validate_image_content(UploadFile(file=io.BytesIO(b"gif"), filename="many.gif"))

    # HEIF/HEIC/AVIF multi-frame containers (Live Photos) remain allowed because tasks decode frame 0 only.
    for fmt, fname in (("HEIF", "live.heic"), ("HEIC", "live.heic"), ("AVIF", "live.avif")):
        monkeypatch.setattr(
            "app.validation.Image.open",
            lambda *_a, _fmt=fmt, **_kw: _FakeMultiFrameImage((1000, 1000), 80, _fmt),
        )
        validate_image_content(UploadFile(file=io.BytesIO(b"heif"), filename=fname))


def test_validate_image_content_animated_gif_never_calls_load(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frames = [Image.new("RGB", (64, 48), (idx * 50, 20, 80)) for idx in range(4)]
    buf = io.BytesIO()
    frames[0].save(buf, format="GIF", save_all=True, append_images=frames[1:], duration=50)
    upload = UploadFile(file=io.BytesIO(buf.getvalue()), filename="anim.gif")

    def _forbid_load(self, *args, **kwargs):
        raise AssertionError(f"validate_image_content called load() on {type(self).__name__}")

    monkeypatch.setattr(Image.Image, "load", _forbid_load)
    monkeypatch.setattr(ImageFile.ImageFile, "load", _forbid_load)

    validate_image_content(upload)
    assert upload.file.tell() == 0


# --- Truncated & corrupt payload regression suite across all 10 endpoints --------------


_BAD_RASTER_CASES = [
    pytest.param("trunc.jpg", _make_truncated_image("JPEG"), "image/jpeg", id="truncated-jpeg"),
    pytest.param("trunc.png", _make_truncated_image("PNG"), "image/png", id="truncated-png"),
    pytest.param("trunc.webp", _make_truncated_image("WEBP"), "image/webp", id="truncated-webp"),
    pytest.param("spoof.jpg", b"plain text pretending to be jpg", "image/jpeg", id="non-image"),
]


@pytest.mark.parametrize(
    ("endpoint", "extra_data"),
    [
        ("/api/v1/image/compress", {"quality": "75"}),
        ("/api/v1/image/resize", {"width": "100"}),
        ("/api/v1/image/resize", {"width": "500", "do_not_enlarge": "true"}),
        ("/api/v1/image/crop", {"x": "0", "y": "0", "width": "50", "height": "50"}),
        ("/api/v1/image/convert", {"target_format": "png"}),
        ("/api/v1/image/convert", {"target_format": "svg"}),
        ("/api/v1/image/rotate", {"angle": "90"}),
        ("/api/v1/image/watermark", {"text": "CONFIDENTIAL"}),
        ("/api/v1/image/preview", {}),
    ],
)
@pytest.mark.parametrize(("filename", "payload", "mime"), _BAD_RASTER_CASES)
def test_single_image_endpoints_return_400_and_clean_tmp_on_bad_uploads(
    client,
    endpoint: str,
    extra_data: dict[str, str],
    filename: str,
    payload: bytes,
    mime: str,
) -> None:
    before = _tmp_entries()
    resp = client.post(
        endpoint,
        files={"file": (filename, payload, mime)},
        data=extra_data,
    )
    assert resp.status_code == 400, f"{endpoint} ({filename}) -> {resp.status_code}: {resp.text}"
    assert _tmp_entries() - before == set()


@pytest.mark.parametrize(("filename", "payload", "mime"), _BAD_RASTER_CASES)
def test_image_watermark_logo_returns_400_and_cleans_tmp_on_bad_upload(
    client, filename: str, payload: bytes, mime: str
) -> None:
    valid_base = _make_textured_image("PNG", size=(120, 120))
    before = _tmp_entries()
    resp = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("base.png", valid_base, "image/png"),
            "image": (filename, payload, mime),
        },
        data={"opacity": "0.5"},
    )
    assert resp.status_code == 400, (
        f"watermark logo ({filename}) -> {resp.status_code}: {resp.text}"
    )
    assert _tmp_entries() - before == set()


@pytest.mark.parametrize(("filename", "payload", "mime"), _BAD_RASTER_CASES)
def test_images_to_pdf_returns_400_and_cleans_tmp_on_bad_uploads(
    client, filename: str, payload: bytes, mime: str
) -> None:
    before = _tmp_entries()
    resp = client.post(
        "/api/v1/images-to-pdf",
        files=[("files", (filename, payload, mime))],
    )
    assert resp.status_code == 400, f"images-to-pdf ({filename}) -> {resp.status_code}: {resp.text}"
    assert _tmp_entries() - before == set()


def test_images_to_pdf_cleans_normalized_files_when_second_image_truncated(client) -> None:
    valid_webp = _make_textured_image("WEBP", size=(100, 80), mode="RGBA")
    trunc_jpg = _make_truncated_image("JPEG")
    before = _tmp_entries()
    resp = client.post(
        "/api/v1/images-to-pdf",
        files=[
            ("files", ("first.webp", valid_webp, "image/webp")),
            ("files", ("second.jpg", trunc_jpg, "image/jpeg")),
        ],
    )
    assert resp.status_code == 400, resp.text
    assert _tmp_entries() - before == set()


@pytest.mark.parametrize(("filename", "payload", "mime"), _BAD_RASTER_CASES)
def test_pdf_watermark_image_returns_400_and_cleans_tmp_on_bad_upload(
    client, filename: str, payload: bytes, mime: str
) -> None:
    pdf_bytes = _make_pdf()
    before = _tmp_entries()
    resp = client.post(
        "/api/v1/watermark",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "image": (filename, payload, mime),
        },
        data={"opacity": "0.4"},
    )
    assert resp.status_code == 400, f"/watermark ({filename}) -> {resp.status_code}: {resp.text}"
    assert _tmp_entries() - before == set()


_BAD_SIGN_CASES = [
    pytest.param("sig.jpg", _make_truncated_image("JPEG"), "image/jpeg", id="truncated-jpeg"),
    pytest.param("sig.png", _make_truncated_image("PNG"), "image/png", id="truncated-png"),
    pytest.param("sig.png", b"not a png", "image/png", id="non-image"),
]


@pytest.mark.parametrize(("filename", "payload", "mime"), _BAD_SIGN_CASES)
def test_pdf_sign_legacy_and_placements_return_400_and_clean_tmp_on_bad_upload(
    client, filename: str, payload: bytes, mime: str
) -> None:
    pdf_bytes = _make_pdf()

    # Legacy single-signature mode
    before_legacy = _tmp_entries()
    resp_legacy = client.post(
        "/api/v1/sign",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "signature": (filename, payload, mime),
        },
        data={"pages": "1", "cx": "50", "cy": "50", "width": "25"},
    )
    assert resp_legacy.status_code == 400, resp_legacy.text
    assert _tmp_entries() - before_legacy == set()

    # Multi-field placements mode
    placements = json.dumps(
        [{"type": "signature", "page": 1, "cx": 50, "cy": 50, "width": 25, "asset_index": 0}]
    )
    before_multi = _tmp_entries()
    resp_multi = client.post(
        "/api/v1/sign",
        files=[
            ("file", ("doc.pdf", pdf_bytes, "application/pdf")),
            ("assets", (filename, payload, mime)),
        ],
        data={"placements": placements},
    )
    assert resp_multi.status_code == 400, resp_multi.text
    assert _tmp_entries() - before_multi == set()


def test_compress_target_size_passthrough_rejects_truncated_image(client) -> None:
    """target_kb already-met returns the original bytes — but only after a decode check.

    The truncated payload passes the header-only gate and is under the target size,
    so without the pre-passthrough decode it would be returned untouched as 200.
    """
    payload = _make_truncated_image("JPEG")
    before = _tmp_entries()
    resp = client.post(
        "/api/v1/image/compress",
        files={"file": ("photo.jpg", payload, "image/jpeg")},
        data={"target_kb": "1000"},
    )
    assert resp.status_code == 400, resp.text
    assert _tmp_entries() - before == set()


def test_images_to_pdf_maps_img2pdf_read_error_to_400(client) -> None:
    """If a corrupt image passes trailer checks and fails inside img2pdf.convert, answer 400."""
    import img2pdf

    valid_jpg = _make_textured_image("JPEG", size=(80, 80))
    before = _tmp_entries()
    with patch(
        "app.tasks.pdf.rasterise.img2pdf.convert",
        side_effect=img2pdf.ImageOpenError("corrupt jpeg"),
    ):
        resp = client.post(
            "/api/v1/images-to-pdf",
            files=[("files", ("bad.jpg", valid_jpg, "image/jpeg"))],
        )
    assert resp.status_code == 400, resp.text
    assert _tmp_entries() - before == set()
