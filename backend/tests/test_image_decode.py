"""Unit tests for the shared lazy RGBA decode module (app.tasks.image_decode)."""

from __future__ import annotations

import ast
import io
from pathlib import Path
from unittest.mock import patch

import pytest
from PIL import Image, ImageOps

from app.errors import InvalidRequest
from app.tasks.image_decode import (
    DEFAULT_MAX_OVERLAY_DECODE_SIDE,
    decode_bounded_rgba,
    decode_bounded_rgba_png,
)
from app.tasks.image_tasks import _MAX_LOGO_DECODE_SIDE, _build_logo_stamp
from app.tasks.pdf.annotate import MAX_SIGN_IMAGE_SIDE, _load_rgba_png, watermark_pdf_task

BACKEND_APP = Path(__file__).resolve().parents[1] / "app"


def _top_level_pil_imports(path: Path) -> list[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: list[str] = []
    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "PIL" or alias.name.startswith("PIL."):
                    found.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod == "PIL" or mod.startswith("PIL."):
                found.append(mod)
    return found


def test_lazy_pillow_imports_in_image_decode_and_annotate():
    assert _top_level_pil_imports(BACKEND_APP / "tasks" / "image_decode.py") == []
    assert _top_level_pil_imports(BACKEND_APP / "tasks" / "pdf" / "annotate.py") == []


def test_constants_remain_2000():
    assert DEFAULT_MAX_OVERLAY_DECODE_SIDE == 2000
    assert MAX_SIGN_IMAGE_SIDE == 2000
    assert _MAX_LOGO_DECODE_SIDE == 2000


def test_missing_file_raises_invalid_request_with_exact_detail(tmp_path):
    missing = str(tmp_path / "does-not-exist.png")
    with pytest.raises(InvalidRequest) as exc_info:
        decode_bounded_rgba(missing, error_detail="Custom missing detail.")
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == "Custom missing detail."


def test_corrupt_file_raises_invalid_request_without_leaking_exception(tmp_path):
    corrupt = tmp_path / "corrupt.png"
    corrupt.write_bytes(b"definitely-not-an-image-payload")
    with pytest.raises(InvalidRequest) as exc_info:
        decode_bounded_rgba_png(
            str(corrupt), error_detail="Watermark image is invalid or unreadable."
        )
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == "Watermark image is invalid or unreadable."


@pytest.mark.parametrize("bad_size", [(0, 100), (100, 0), (0, 0), (-1, 50)])
def test_empty_or_non_positive_dimensions_rejected(tmp_path, bad_size):
    img_path = tmp_path / "valid.png"
    Image.new("RGB", (10, 10), (255, 0, 0)).save(img_path, format="PNG")

    class _FakeZeroImage:
        size = bad_size

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def draft(self, mode, size):
            return None

        def load(self):
            return None

    with patch("PIL.Image.open", return_value=_FakeZeroImage()):
        with pytest.raises(InvalidRequest) as exc_info:
            decode_bounded_rgba(
                str(img_path), error_detail="Signature image is invalid or unreadable."
            )
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == "Signature image is invalid or unreadable."


def test_oversized_image_downscaled_within_2000_pixels(tmp_path):
    img_path = tmp_path / "oversized.png"
    Image.new("RGB", (2600, 1300), (10, 20, 30)).save(img_path, format="PNG")

    rgba = decode_bounded_rgba(str(img_path))
    try:
        assert rgba.mode == "RGBA"
        assert max(rgba.size) <= DEFAULT_MAX_OVERLAY_DECODE_SIDE
        assert rgba.size == (2000, 1000)
    finally:
        rgba.close()

    png_bytes, out_w, out_h = decode_bounded_rgba_png(str(img_path))
    assert (out_w, out_h) == (2000, 1000)
    with Image.open(io.BytesIO(png_bytes)) as decoded:
        assert decoded.mode == "RGBA"
        assert decoded.size == (2000, 1000)


def test_exif_rotation_applied(tmp_path):
    img_path = tmp_path / "rotated.jpg"
    img = Image.new("RGB", (400, 200), (100, 150, 200))
    exif = img.getexif()
    exif[274] = 6  # Orientation: Rotate 90 CW -> 400x200 becomes 200x400
    img.save(img_path, format="JPEG", exif=exif.tobytes())

    rgba = decode_bounded_rgba(str(img_path))
    try:
        assert rgba.mode == "RGBA"
        assert rgba.size == (200, 400)
    finally:
        rgba.close()


def test_animated_logo_skips_exif_transpose_when_flagged(tmp_path):
    gif_path = tmp_path / "animated.gif"
    frame1 = Image.new("RGB", (120, 60), (255, 0, 0))
    frame2 = Image.new("RGB", (120, 60), (0, 255, 0))
    frame1.save(gif_path, format="GIF", save_all=True, append_images=[frame2], duration=100, loop=0)

    with patch("PIL.ImageOps.exif_transpose", wraps=ImageOps.exif_transpose) as mock_transpose:
        rgba = decode_bounded_rgba(str(gif_path), skip_animated_exif=True)
        try:
            assert rgba.mode == "RGBA"
            assert rgba.size == (120, 60)
        finally:
            rgba.close()
        mock_transpose.assert_not_called()

    with patch("PIL.ImageOps.exif_transpose", wraps=ImageOps.exif_transpose) as mock_transpose:
        rgba = decode_bounded_rgba(str(gif_path), skip_animated_exif=False)
        try:
            assert rgba.mode == "RGBA"
            assert rgba.size == (120, 60)
        finally:
            rgba.close()
        mock_transpose.assert_called_once()


def test_oriented_intermediate_and_rgba_closed_in_finally(tmp_path):
    img_path = tmp_path / "sample.png"
    Image.new("RGB", (100, 80), (50, 60, 70)).save(img_path, format="PNG")

    closed_oriented = False
    orig_transpose = ImageOps.exif_transpose

    def _tracking_transpose(im):
        oriented = orig_transpose(im)
        orig_close = oriented.close

        def _wrapped_close():
            nonlocal closed_oriented
            closed_oriented = True
            return orig_close()

        oriented.close = _wrapped_close
        return oriented

    with patch("PIL.ImageOps.exif_transpose", side_effect=_tracking_transpose):
        rgba = decode_bounded_rgba(str(img_path))
        rgba.close()
    assert closed_oriented is True

    # Also verify decode_bounded_rgba_png closes rgba even when save() raises.
    closed_rgba = False

    class _FailingRgba:
        size = (10, 10)

        def getchannel(self, name):
            raise AssertionError("not expected when opacity is None")

        def save(self, buf, format="PNG"):
            raise RuntimeError("boom during save")

        def close(self):
            nonlocal closed_rgba
            closed_rgba = True

    with patch("app.tasks.image_decode.decode_bounded_rgba", return_value=_FailingRgba()):
        with pytest.raises(InvalidRequest) as exc_info:
            decode_bounded_rgba_png(
                str(img_path), error_detail="Watermark image is invalid or unreadable."
            )
    assert closed_rgba is True
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == "Watermark image is invalid or unreadable."


def test_opacity_scaling_in_decode_bounded_rgba_png(tmp_path):
    img_path = tmp_path / "opaque.png"
    Image.new("RGBA", (32, 32), (200, 100, 50, 200)).save(img_path, format="PNG")

    png_full, w1, h1 = decode_bounded_rgba_png(str(img_path), opacity=None)
    assert (w1, h1) == (32, 32)
    with Image.open(io.BytesIO(png_full)) as full_im:
        assert full_im.getpixel((16, 16))[3] == 200

    png_half, w2, h2 = decode_bounded_rgba_png(str(img_path), opacity=0.5)
    assert (w2, h2) == (32, 32)
    with Image.open(io.BytesIO(png_half)) as half_im:
        assert half_im.getpixel((16, 16))[3] == 100


def test_caller_exact_error_messages(tmp_path):
    missing = str(tmp_path / "missing.png")

    with pytest.raises(InvalidRequest) as sig_exc:
        _load_rgba_png(missing)
    assert sig_exc.value.http_status == 400
    assert sig_exc.value.detail == "Signature image is invalid or unreadable."

    with pytest.raises(InvalidRequest) as logo_exc:
        _build_logo_stamp(missing, 400, 300, 0.25, 0.5, 0, False)
    assert logo_exc.value.http_status == 400
    assert logo_exc.value.detail == "Watermark image is invalid or unreadable."

    # PDF watermark path with a real 1-page PDF and a missing watermark image.
    from reportlab.pdfgen import canvas

    pdf_path = tmp_path / "doc.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=(200, 200))
    c.drawString(20, 100, "hello")
    c.save()

    with pytest.raises(InvalidRequest) as wm_exc:
        watermark_pdf_task(str(pdf_path), image_path=missing)
    assert wm_exc.value.http_status == 400
    assert wm_exc.value.detail == "Watermark image is invalid or unreadable."
