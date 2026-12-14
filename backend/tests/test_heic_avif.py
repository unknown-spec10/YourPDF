"""End-to-end and security tests for HEIC, HEIF, and AVIF support across all image & PDF tools."""

from __future__ import annotations

import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pypdf import PdfReader

from app.image_formats import register_image_formats
from app.limits import MAX_COMPRESS_IMAGE_DIMENSION, MAX_GATE_DECODE_PIXELS, MAX_IMAGE_DIMENSION
from app.main import app

register_image_formats()

client = TestClient(app)


def _make_image_bytes(
    ext: str,
    size: tuple[int, int] = (64, 48),
    color: tuple[int, ...] = (220, 40, 40),
    mode: str = "RGB",
    *,
    exif_orientation: int | None = None,
    quality: int = 90,
) -> bytes:
    img = Image.new(mode, size, color)
    buf = io.BytesIO()
    fmt = "HEIF" if ext in (".heic", ".heif") else "AVIF" if ext == ".avif" else "PNG"
    save_kwargs: dict = {}
    if fmt in ("HEIF", "AVIF"):
        save_kwargs["quality"] = quality
    if exif_orientation is not None:
        exif = img.getexif()
        exif[274] = exif_orientation
        save_kwargs["exif"] = exif.tobytes()
    img.save(buf, format=fmt, **save_kwargs)
    return buf.getvalue()


def _make_noisy_image_bytes(
    ext: str, size: tuple[int, int] = (200, 150), quality: int = 98
) -> bytes:
    """Create a high-quality patterned image that compresses smaller at lower quality."""
    img = Image.new("RGB", size)
    pixels = img.load()
    for y in range(size[1]):
        for x in range(size[0]):
            pixels[x, y] = ((x * 7 + y * 3) % 256, (x * 5 + y * 11) % 256, (x * 13 + y * 2) % 256)
    buf = io.BytesIO()
    fmt = "HEIF" if ext in (".heic", ".heif") else "AVIF"
    img.save(buf, format=fmt, quality=quality)
    return buf.getvalue()


@pytest.mark.parametrize(
    ("ext", "mime"),
    [
        (".heic", "image/heic"),
        (".heif", "image/heif"),
        (".avif", "image/avif"),
    ],
)
class TestHeicHeifAvifEndpoints:
    def test_convert_to_jpg_and_png(self, ext: str, mime: str) -> None:
        payload = _make_image_bytes(ext, (60, 40))
        for target, expected_fmt in (("jpg", "JPEG"), ("png", "PNG"), ("webp", "WEBP")):
            resp = client.post(
                "/api/v1/image/convert",
                files={"file": (f"photo{ext}", payload, mime)},
                data={"target_format": target},
            )
            assert resp.status_code == 200, resp.text
            with Image.open(io.BytesIO(resp.content)) as out:
                assert out.format == expected_fmt
                assert out.size == (60, 40)

    def test_images_to_pdf(self, ext: str, mime: str) -> None:
        payload = _make_image_bytes(ext, (80, 60))
        resp = client.post(
            "/api/v1/images-to-pdf",
            files=[("files", (f"photo{ext}", payload, mime))],
        )
        assert resp.status_code == 200, resp.text
        assert resp.headers["content-type"].startswith("application/pdf")
        reader = PdfReader(io.BytesIO(resp.content))
        assert len(reader.pages) == 1

    def test_compress_image(self, ext: str, mime: str) -> None:
        payload = _make_noisy_image_bytes(ext, (160, 120), quality=98)
        resp = client.post(
            "/api/v1/image/compress",
            files={"file": (f"photo{ext}", payload, mime)},
            data={"quality": "30"},
        )
        assert resp.status_code == 200, resp.text
        assert resp.headers["content-type"].startswith(mime)
        with Image.open(io.BytesIO(resp.content)) as out:
            assert out.size == (160, 120)

    def test_resize_image(self, ext: str, mime: str) -> None:
        payload = _make_image_bytes(ext, (80, 60))
        resp = client.post(
            "/api/v1/image/resize",
            files={"file": (f"photo{ext}", payload, mime)},
            data={"width": "40", "height": "30", "maintain_aspect": "false"},
        )
        assert resp.status_code == 200, resp.text
        with Image.open(io.BytesIO(resp.content)) as out:
            assert out.size == (40, 30)

    def test_crop_image(self, ext: str, mime: str) -> None:
        payload = _make_image_bytes(ext, (80, 60))
        resp = client.post(
            "/api/v1/image/crop",
            files={"file": (f"photo{ext}", payload, mime)},
            data={"x": "10", "y": "10", "width": "30", "height": "20"},
        )
        assert resp.status_code == 200, resp.text
        with Image.open(io.BytesIO(resp.content)) as out:
            assert out.size == (30, 20)

    def test_rotate_image(self, ext: str, mime: str) -> None:
        payload = _make_image_bytes(ext, (80, 40))
        resp = client.post(
            "/api/v1/image/rotate",
            files={"file": (f"photo{ext}", payload, mime)},
            data={"angle": "90"},
        )
        assert resp.status_code == 200, resp.text
        with Image.open(io.BytesIO(resp.content)) as out:
            assert out.size == (40, 80)

    def test_watermark_image_text_and_logo(self, ext: str, mime: str) -> None:
        payload = _make_image_bytes(ext, (120, 80))
        resp_text = client.post(
            "/api/v1/image/watermark",
            files={"file": (f"photo{ext}", payload, mime)},
            data={"text": "CONFIDENTIAL", "opacity": "0.5"},
        )
        assert resp_text.status_code == 200, resp_text.text
        with Image.open(io.BytesIO(resp_text.content)) as out:
            assert out.size == (120, 80)

        logo = _make_image_bytes(ext, (32, 32), (0, 128, 255, 180), mode="RGBA")
        resp_logo = client.post(
            "/api/v1/image/watermark",
            files={
                "file": (f"photo{ext}", payload, mime),
                "image": (f"logo{ext}", logo, mime),
            },
            data={"opacity": "0.6"},
        )
        assert resp_logo.status_code == 200, resp_logo.text
        with Image.open(io.BytesIO(resp_logo.content)) as out:
            assert out.size == (120, 80)

    def test_preview_image_returns_bounded_preview_and_original_dims(
        self, ext: str, mime: str
    ) -> None:
        payload = _make_image_bytes(ext, (90, 60))
        resp = client.post(
            "/api/v1/image/preview",
            files={"file": (f"photo{ext}", payload, mime)},
        )
        assert resp.status_code == 200, resp.text
        assert resp.headers["x-original-width"] == "90"
        assert resp.headers["x-original-height"] == "60"
        assert resp.headers["content-type"].startswith(("image/jpeg", "image/png"))
        assert "preview_photo" in resp.headers["content-disposition"]
        with Image.open(io.BytesIO(resp.content)) as out:
            assert out.size == (90, 60)


def test_convert_to_avif_target_format() -> None:
    src = _make_image_bytes(".png", (50, 40), (10, 120, 200))
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("sample.png", src, "image/png")},
        data={"target_format": "avif"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"].startswith("image/avif")
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.format == "AVIF"
        assert out.size == (50, 40)


def test_exif_orientation_baked_in_heic_convert_and_preview() -> None:
    # Stored 80x40 with EXIF orientation 6 (rotate 90 CW) -> oriented 40x80
    payload = _make_image_bytes(".heic", (80, 40), exif_orientation=6)
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("iphone.heic", payload, "image/heic")},
        data={"target_format": "png"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.size == (40, 80)

    prev = client.post(
        "/api/v1/image/preview",
        files={"file": ("iphone.heic", payload, "image/heic")},
    )
    assert prev.status_code == 200, prev.text
    assert prev.headers["x-original-width"] == "40"
    assert prev.headers["x-original-height"] == "80"


@pytest.mark.parametrize("ext", [".heic", ".heif", ".avif"])
def test_corrupt_payload_rejected_with_400(ext: str) -> None:
    corrupt = b"not a valid heif or avif payload at all"
    for endpoint, extra_data in (
        ("/api/v1/image/convert", {"target_format": "jpg"}),
        ("/api/v1/image/compress", {"quality": "75"}),
        ("/api/v1/image/resize", {"width": "100"}),
        ("/api/v1/image/crop", {"x": "0", "y": "0", "width": "10", "height": "10"}),
        ("/api/v1/image/rotate", {"angle": "90"}),
        ("/api/v1/image/watermark", {"text": "test"}),
        ("/api/v1/image/preview", {}),
    ):
        resp = client.post(
            endpoint,
            files={"file": (f"corrupt{ext}", corrupt, "application/octet-stream")},
            data=extra_data,
        )
        assert resp.status_code == 400, f"{endpoint} returned {resp.status_code}: {resp.text}"

    resp_pdf = client.post(
        "/api/v1/images-to-pdf",
        files=[("files", (f"corrupt{ext}", corrupt, "application/octet-stream"))],
    )
    assert resp_pdf.status_code == 400


def test_spoofed_extension_rejected_with_400() -> None:
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("fake.heic", b"%PDF-1.4\nfake pdf bytes", "image/heic")},
        data={"target_format": "png"},
    )
    assert resp.status_code == 400


def test_oversized_dimensions_rejected_before_full_decode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify header-only dimension gate rejects HEIC/AVIF exceeding MAX_IMAGE_DIMENSION."""

    class _FakeOversizedImage:
        def __init__(self, width: int, height: int) -> None:
            self.size = (width, height)
            self.load_called = False

        def load(self) -> None:
            self.load_called = True

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    fake_standard = _FakeOversizedImage(MAX_IMAGE_DIMENSION + 1, 100)
    monkeypatch.setattr("app.validation.Image.open", lambda *_a, **_kw: fake_standard)

    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("huge.heic", b"fake-header", "image/heic")},
        data={"target_format": "jpg"},
    )
    assert resp.status_code == 400
    assert str(MAX_IMAGE_DIMENSION) in resp.json()["detail"]
    assert fake_standard.load_called is False

    fake_compress = _FakeOversizedImage(MAX_COMPRESS_IMAGE_DIMENSION + 1, 100)
    monkeypatch.setattr("app.validation.Image.open", lambda *_a, **_kw: fake_compress)
    resp_compress = client.post(
        "/api/v1/image/compress",
        files={"file": ("huge.avif", b"fake-header", "image/avif")},
        data={"quality": "75"},
    )
    assert resp_compress.status_code == 400
    assert str(MAX_COMPRESS_IMAGE_DIMENSION) in resp_compress.json()["detail"]
    assert fake_compress.load_called is False


def test_preview_rejects_high_pixel_count_before_decode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Preview is ambient + light-lane: a 12000x12000 solid image passes the per-side cap
    but must be refused by total pixels before any full decode."""

    class _FakeHugeImage:
        def __init__(self, width: int, height: int) -> None:
            self.size = (width, height)
            self.load_called = False

        def load(self) -> None:
            self.load_called = True

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    fake = _FakeHugeImage(MAX_COMPRESS_IMAGE_DIMENSION, MAX_COMPRESS_IMAGE_DIMENSION)
    assert fake.size[0] * fake.size[1] > MAX_GATE_DECODE_PIXELS
    monkeypatch.setattr("app.validation.Image.open", lambda *_a, **_kw: fake)

    resp = client.post(
        "/api/v1/image/preview",
        files={"file": ("huge.heic", b"fake-header", "image/heic")},
    )
    assert resp.status_code == 400
    assert "megapixels" in resp.json()["detail"]
    assert fake.load_called is False
