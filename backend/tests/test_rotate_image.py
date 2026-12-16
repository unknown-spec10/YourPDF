"""Tests for POST /api/v1/image/rotate with flips, custom angles, and corner fill."""

import io

import pytest
from PIL import Image

from app.limits import MAX_IMAGE_DIMENSION


def _quadrant_image(width: int = 80, height: int = 40, fmt: str = "PNG") -> bytes:
    """Create an asymmetric 4-quadrant image to verify exact flip + rotate orientation.

    Top-left: Red (255, 0, 0)
    Top-right: Green (0, 255, 0)
    Bottom-left: Blue (0, 0, 255)
    Bottom-right: Yellow (255, 255, 0)
    """
    img = Image.new("RGB", (width, height))
    px = img.load()
    half_w, half_h = width // 2, height // 2
    for y in range(height):
        for x in range(width):
            if y < half_h and x < half_w:
                px[x, y] = (255, 0, 0)
            elif y < half_h and x >= half_w:
                px[x, y] = (0, 255, 0)
            elif y >= half_h and x < half_w:
                px[x, y] = (0, 0, 255)
            else:
                px[x, y] = (255, 255, 0)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _solid_image(
    width: int = 80, height: int = 40, color: tuple[int, ...] = (200, 40, 40), fmt: str = "PNG"
) -> bytes:
    mode = "RGBA" if len(color) == 4 else "RGB"
    img = Image.new(mode, (width, height), color)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


@pytest.mark.parametrize("angle", [90, 180, 270])
def test_legacy_quarter_turn_without_flip_params(client, angle):
    payload = _quadrant_image(80, 40, "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("quad.png", payload, "image/png")},
        data={"angle": str(angle)},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        if angle in (90, 270):
            assert out.size == (40, 80)
        else:
            assert out.size == (80, 40)


def test_legacy_270_and_180_rotate_pixels_clockwise(client):
    payload = _quadrant_image(80, 40, "PNG")

    resp_270 = client.post(
        "/api/v1/image/rotate",
        files={"file": ("quad.png", payload, "image/png")},
        data={"angle": "270"},
    )
    assert resp_270.status_code == 200, resp_270.text
    with Image.open(io.BytesIO(resp_270.content)) as out:
        assert out.size == (40, 80)
        # 270° CW: TL=Green, TR=Yellow, BL=Red, BR=Blue
        assert out.getpixel((5, 5)) == (0, 255, 0)
        assert out.getpixel((35, 5)) == (255, 255, 0)
        assert out.getpixel((5, 75)) == (255, 0, 0)
        assert out.getpixel((35, 75)) == (0, 0, 255)

    resp_180 = client.post(
        "/api/v1/image/rotate",
        files={"file": ("quad.png", payload, "image/png")},
        data={"angle": "180"},
    )
    assert resp_180.status_code == 200, resp_180.text
    with Image.open(io.BytesIO(resp_180.content)) as out:
        assert out.size == (80, 40)
        assert out.getpixel((5, 5)) == (255, 255, 0)
        assert out.getpixel((75, 5)) == (0, 0, 255)
        assert out.getpixel((5, 35)) == (0, 255, 0)
        assert out.getpixel((75, 35)) == (255, 0, 0)


def test_custom_angle_rgba_png_white_fill_preserves_interior_alpha(client):
    payload = _solid_image(100, 60, (200, 40, 40, 160), "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("alpha.png", payload, "image/png")},
        data={"angle": "15", "background_color": "white"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.mode == "RGBA"
        corner = out.getpixel((0, 0))
        assert corner[:3] == (255, 255, 255)
        assert corner[3] == 255
        # Interior alpha is preserved from the source image.
        center = out.getpixel((out.width // 2, out.height // 2))
        assert center[3] == 160


def test_flip_horizontal_only_at_zero_degrees(client):
    payload = _quadrant_image(80, 40, "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("quad.png", payload, "image/png")},
        data={"angle": "0", "flip_horizontal": "true"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.size == (80, 40)
        # Top-left was Red, top-right was Green -> after flip H, top-left is Green.
        assert out.getpixel((5, 5)) == (0, 255, 0)
        assert out.getpixel((75, 5)) == (255, 0, 0)


def test_flip_vertical_only_without_angle_param(client):
    payload = _quadrant_image(80, 40, "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("quad.png", payload, "image/png")},
        data={"flip_vertical": "true"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.size == (80, 40)
        # Top-left was Red, bottom-left was Blue -> after flip V, top-left is Blue.
        assert out.getpixel((5, 5)) == (0, 0, 255)
        assert out.getpixel((5, 35)) == (255, 0, 0)


def test_flip_horizontal_then_rotate_90_cw_order(client):
    """Verify flip happens BEFORE rotate (matching CSS rotate(90deg) scale(-1, 1))."""
    payload = _quadrant_image(80, 40, "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("quad.png", payload, "image/png")},
        data={"angle": "90", "flip_horizontal": "true"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.size == (40, 80)
        # Original TL=Red, TR=Green, BL=Blue, BR=Yellow
        # After flip H: TL=Green, TR=Red, BL=Yellow, BR=Blue
        # After rotate 90° CW: TL=Yellow, TR=Green, BL=Blue, BR=Red
        assert out.getpixel((5, 5)) == (255, 255, 0)
        assert out.getpixel((35, 5)) == (0, 255, 0)
        assert out.getpixel((5, 75)) == (0, 0, 255)
        assert out.getpixel((35, 75)) == (255, 0, 0)


def test_custom_angle_png_defaults_to_transparent_corners(client):
    payload = _solid_image(100, 60, (200, 40, 40), "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("solid.png", payload, "image/png")},
        data={"angle": "-7", "flip_horizontal": "true"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.mode == "RGBA"
        assert out.width > 100 and out.height > 60
        # Extreme corner pixel should be fully transparent
        assert out.getpixel((0, 0))[3] == 0


def test_custom_angle_jpeg_defaults_to_white_corners(client):
    payload = _solid_image(100, 60, (200, 40, 40), "JPEG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("solid.jpg", payload, "image/jpeg")},
        data={"angle": "15"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.mode == "RGB"
        assert out.width > 100 and out.height > 60
        r, g, b = out.getpixel((0, 0))
        assert r > 240 and g > 240 and b > 240


def test_custom_angle_jpeg_transparent_falls_back_to_white(client):
    payload = _solid_image(100, 60, (200, 40, 40), "JPEG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("solid.jpg", payload, "image/jpeg")},
        data={"angle": "15", "background_color": "transparent"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        r, g, b = out.getpixel((0, 0))
        assert r > 240 and g > 240 and b > 240


def test_custom_angle_png_white_and_black_corner_fill(client):
    payload = _solid_image(100, 60, (200, 40, 40), "PNG")

    resp_white = client.post(
        "/api/v1/image/rotate",
        files={"file": ("solid.png", payload, "image/png")},
        data={"angle": "25", "background_color": "white"},
    )
    assert resp_white.status_code == 200, resp_white.text
    with Image.open(io.BytesIO(resp_white.content)) as out:
        assert out.getpixel((0, 0))[:3] == (255, 255, 255)

    resp_black = client.post(
        "/api/v1/image/rotate",
        files={"file": ("solid.png", payload, "image/png")},
        data={"angle": "25", "background_color": "black"},
    )
    assert resp_black.status_code == 200, resp_black.text
    with Image.open(io.BytesIO(resp_black.content)) as out:
        assert out.getpixel((0, 0))[:3] == (0, 0, 0)


def test_custom_angle_palette_png_succeeds(client):
    img = Image.new("P", (80, 40), 1)
    img.putpalette([255, 0, 0, 0, 255, 0] + [0] * 762)
    buf = io.BytesIO()
    img.save(buf, format="PNG")

    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("palette.png", buf.getvalue(), "image/png")},
        data={"angle": "12", "background_color": "white"},
    )
    assert resp.status_code == 200, resp.text
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.width > 80 and out.height > 40


@pytest.mark.parametrize(
    "data",
    [
        {"angle": "0"},
        {"angle": "0", "flip_horizontal": "false", "flip_vertical": "false"},
        {"angle": "200"},
        {"angle": "-181"},
        {"angle": "181"},
        {"angle": "360"},
        {"angle": "15", "background_color": "purple"},
    ],
)
def test_rotate_image_validation_errors(client, data):
    payload = _solid_image(40, 40, (100, 100, 100), "PNG")
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("img.png", payload, "image/png")},
        data=data,
    )
    assert resp.status_code == 400
    assert resp.json().get("detail")


def test_custom_angle_rejects_expanded_dimensions_over_limit(client, monkeypatch):
    # Monkeypatch MAX_IMAGE_DIMENSION in image_tasks to a small value so we don't allocate 8000x8000
    import app.tasks.image_tasks as image_tasks

    monkeypatch.setattr(image_tasks, "MAX_IMAGE_DIMENSION", 120)
    payload = _solid_image(100, 100, (100, 100, 100), "PNG")
    # 100x100 rotated 45° expands to ~142x142 > 120
    resp = client.post(
        "/api/v1/image/rotate",
        files={"file": ("big.png", payload, "image/png")},
        data={"angle": "45"},
    )
    assert resp.status_code == 400
    assert "120" in resp.json().get("detail", "")
    assert MAX_IMAGE_DIMENSION == 8000
