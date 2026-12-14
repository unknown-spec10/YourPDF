"""Tests for POST /api/v1/image/watermark and watermark_image_task."""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from PIL import Image, ImageChops

from app.storage import tmp_root


def _make_image_bytes(
    width: int = 300,
    height: int = 200,
    color: tuple[int, ...] = (20, 40, 80),
    fmt: str = "PNG",
    mode: str = "RGB",
) -> bytes:
    buf = io.BytesIO()
    Image.new(mode, (width, height), color).save(buf, format=fmt)
    return buf.getvalue()


def _pixel_diff_count(a: Image.Image, b: Image.Image) -> int:
    ra = a.convert("RGB")
    rb = b.convert("RGB")
    assert ra.size == rb.size
    diff = ImageChops.difference(ra, rb).convert("L")
    return sum(1 for v in diff.tobytes() if v > 0)


def test_watermark_image_requires_text_or_logo(client):
    base = _make_image_bytes()
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"opacity": "0.4"},
    )
    assert resp.status_code == 400
    assert "text" in resp.json()["detail"].lower() or "image" in resp.json()["detail"].lower()

    resp_blank = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"text": "   "},
    )
    assert resp_blank.status_code == 400


def test_watermark_image_rejects_text_over_200_chars(client):
    base = _make_image_bytes()
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"text": "x" * 201},
    )
    assert resp.status_code == 400
    assert "200" in resp.json()["detail"]


def test_watermark_image_long_text_at_max_font_stays_bounded(client):
    # Regression: the text stamp was allocated at full font size before being shrunk to fit,
    # so a long string at font_size=200 on a large image attempted a multi-hundred-MB (or GB)
    # allocation on the in-process light lane. The font is now shrunk until the stamp fits a
    # pixel budget, so this completes as a normal 200 with the canvas size preserved.
    base = _make_image_bytes(width=2000, height=1000)
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"text": "CONFIDENTIAL " * 15, "font_size": "200", "opacity": "0.5"},
    )
    assert resp.status_code == 200
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.size == (2000, 1000)


@pytest.mark.parametrize(
    "position",
    [
        "top-left",
        "top-center",
        "top-right",
        "middle-left",
        "center",
        "middle-right",
        "bottom-left",
        "bottom-center",
        "bottom-right",
    ],
)
def test_watermark_image_text_all_nine_positions_and_rotation(client, position):
    base = _make_image_bytes(400, 300, (15, 25, 35))
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={
            "text": "PROOF",
            "color": "white",
            "opacity": "0.8",
            "rotation": "-45",
            "font_size": "48",
            "position": position,
            "tile": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content))
    orig = Image.open(io.BytesIO(base))
    assert out.size == orig.size
    assert _pixel_diff_count(orig, out) > 20


def test_watermark_image_text_mosaic_tile_and_legacy_position_tile(client):
    base = _make_image_bytes(420, 300, (10, 10, 10))
    # Modern tile=true
    resp_tile = client.post(
        "/api/v1/image/watermark",
        files={"file": ("proof.png", base, "image/png")},
        data={
            "text": "COPY",
            "color": "white",
            "opacity": "0.6",
            "rotation": "-45",
            "font_size": "48",
            "position": "bottom-right",
            "tile": "true",
        },
    )
    assert resp_tile.status_code == 200, resp_tile.text

    # Legacy client: position="tile" without rotation, font_size, or tile fields
    resp_legacy = client.post(
        "/api/v1/image/watermark",
        files={"file": ("proof.png", base, "image/png")},
        data={"text": "LEGACY", "position": "tile"},
    )
    assert resp_legacy.status_code == 200, resp_legacy.text
    orig = Image.open(io.BytesIO(base))
    out = Image.open(io.BytesIO(resp_legacy.content))
    assert out.size == orig.size
    assert _pixel_diff_count(orig, out) > 50


def test_watermark_image_logo_upload_formats_and_placement(client):
    base = _make_image_bytes(400, 300, (20, 20, 20))
    for ext, fmt, mime in [
        ("png", "PNG", "image/png"),
        ("jpg", "JPEG", "image/jpeg"),
        ("webp", "WEBP", "image/webp"),
    ]:
        logo = _make_image_bytes(80, 40, (255, 120, 40), fmt=fmt)
        resp = client.post(
            "/api/v1/image/watermark",
            files={
                "file": ("product.png", base, "image/png"),
                "image": (f"logo.{ext}", logo, mime),
            },
            data={
                "opacity": "0.5",
                "rotation": "-15",
                "image_scale": "0.25",
                "position": "bottom-right",
                "tile": "false",
            },
        )
        assert resp.status_code == 200, resp.text
        out = Image.open(io.BytesIO(resp.content)).convert("RGB")
        # Bottom-right quadrant should be modified while top-left corner stays untouched
        assert out.getpixel((5, 5)) == (20, 20, 20)
        br_crop = out.crop((200, 150, 400, 300))
        orig_br = Image.open(io.BytesIO(base)).convert("RGB").crop((200, 150, 400, 300))
        assert _pixel_diff_count(orig_br, br_crop) > 50


def test_watermark_image_logo_takes_precedence_over_text(client):
    base = _make_image_bytes(300, 300, (0, 0, 0))
    red_logo = _make_image_bytes(60, 60, (255, 0, 0))
    resp = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("logo.png", red_logo, "image/png"),
        },
        data={
            "text": "SHOULD NOT RENDER",
            "color": "blue",
            "opacity": "1.0",
            "image_scale": "0.25",
            "position": "center",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content)).convert("RGB")
    r, g, b = out.getpixel((150, 150))
    assert r > 200 and b < 30


def test_watermark_image_logo_mosaic_tile_and_cleanup(client):
    base = _make_image_bytes(360, 360, (0, 0, 0))
    logo = _make_image_bytes(60, 60, (0, 220, 80))
    before_files = set(Path(tmp_root()).rglob("*"))

    resp = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.jpg", base, "image/jpeg"),
            "image": ("mark.png", logo, "image/png"),
        },
        data={
            "opacity": "0.8",
            "rotation": "30",
            "image_scale": "0.2",
            "tile": "true",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content)).convert("RGB")
    # Center of top-left and bottom-right 3x3 cells should both have green logo pixels
    assert out.getpixel((60, 60))[1] > 100
    assert out.getpixel((300, 300))[1] > 100

    # Both uploaded temp files and streamed output should be cleaned up
    after_files = set(Path(tmp_root()).rglob("*"))
    leaked = [p for p in (after_files - before_files) if p.is_file() and p.name != "yourpdf.log"]
    assert not leaked, f"Leaked temp files: {leaked}"


def test_watermark_image_rejects_bad_logo_and_out_of_range_params(client):
    base = _make_image_bytes(200, 200)

    # Unsupported logo extension
    resp_ext = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("logo.svg", b"<svg width='10' height='10'></svg>", "image/svg+xml"),
        },
    )
    assert resp_ext.status_code == 400

    # Corrupt logo bytes
    resp_corrupt = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("logo.png", b"not-a-valid-png", "image/png"),
        },
    )
    assert resp_corrupt.status_code == 400

    # Oversized logo (> 5 MB)
    oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (5 * 1024 * 1024 + 128))
    resp_large = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("huge.png", oversized, "image/png"),
        },
    )
    assert resp_large.status_code == 413

    # Out-of-range parameters -> 400
    for bad_data in [
        {"text": "OK", "opacity": "1.5"},
        {"text": "OK", "opacity": "-0.1"},
        {"text": "OK", "rotation": "361"},
        {"text": "OK", "rotation": "-361"},
        {"text": "OK", "font_size": "11"},
        {"text": "OK", "font_size": "201"},
        {"text": "OK", "image_scale": "0.01"},
        {"text": "OK", "image_scale": "1.5"},
        {"text": "OK", "position": "diagonal"},
        {"text": "OK", "color": "#12345"},
        {"text": "OK", "color": "#GGGGGG"},
        {"text": "OK", "color": "purple"},
        {"text": "OK", "font_name": "ComicSans"},
        {"text": "OK", "font_name": "Times"},
    ]:
        resp = client.post(
            "/api/v1/image/watermark",
            files={"file": ("photo.png", base, "image/png")},
            data=bad_data,
        )
        assert resp.status_code == 400, f"Expected 400 for {bad_data}, got {resp.status_code}"


@pytest.mark.parametrize(
    ("color", "expected_rgb"),
    [
        ("#1E3A8A", (30, 58, 138)),
        ("#0f0", (0, 255, 0)),
        ("red", (255, 0, 0)),
    ],
)
def test_watermark_image_custom_hex_and_preset_colors(
    client, color: str, expected_rgb: tuple[int, int, int]
):
    base = _make_image_bytes(320, 200, (255, 255, 255))
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={
            "text": "BRAND",
            "color": color,
            "opacity": "1.0",
            "rotation": "0",
            "font_size": "72",
            "position": "center",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content)).convert("RGB")
    er, eg, eb = expected_rgb
    raw = out.tobytes()
    found = any(
        abs(raw[i] - er) <= 25 and abs(raw[i + 1] - eg) <= 25 and abs(raw[i + 2] - eb) <= 25
        for i in range(0, len(raw), 3)
        if (raw[i], raw[i + 1], raw[i + 2]) != (255, 255, 255)
    )
    assert found, f"Expected pixels close to {expected_rgb} for color={color}"


@pytest.mark.parametrize(
    "font_name",
    [
        "Helvetica",
        "Helvetica-Bold",
        "Helvetica-Oblique",
        "Helvetica-BoldOblique",
        "Times-Roman",
        "Times-Bold",
        "Times-Italic",
        "Times-BoldItalic",
        "Courier",
        "Courier-Bold",
        "Courier-Oblique",
        "Courier-BoldOblique",
    ],
)
def test_watermark_image_all_twelve_fonts_render(client, font_name: str):
    base = _make_image_bytes(320, 200, (255, 255, 255))
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={
            "text": "CONFIDENTIAL",
            "color": "#1E3A8A",
            "font_name": font_name,
            "opacity": "0.9",
            "font_size": "48",
        },
    )
    assert resp.status_code == 200, resp.text
    orig = Image.open(io.BytesIO(base))
    out = Image.open(io.BytesIO(resp.content))
    assert out.size == orig.size
    assert _pixel_diff_count(orig, out) > 30


def test_load_watermark_font_resolves_distinct_family_faces():
    """Each family/style key must resolve to its real face, not a uniform fallback:
    pixel-diff alone cannot distinguish families. Skips where no candidate font
    files exist at all (every key falls back to Pillow's default face)."""
    from app.tasks import image_tasks

    faces = {
        name: image_tasks._load_watermark_font(24, name).getname()[0]
        for name in (
            "Helvetica",
            "Helvetica-Bold",
            "Times-Roman",
            "Times-BoldItalic",
            "Courier",
            "Courier-BoldOblique",
        )
    }
    if len(set(faces.values())) == 1:
        pytest.skip("no candidate watermark fonts installed in this environment")
    assert faces["Helvetica"] != faces["Times-Roman"]
    assert faces["Helvetica"] != faces["Courier"]
    assert faces["Times-Roman"] != faces["Courier"]


def test_load_watermark_font_falls_back_when_truetype_missing(monkeypatch):
    from app.tasks import image_tasks

    real_truetype = image_tasks.ImageFont.truetype

    def _fail_system_truetype(font=None, *args, **kwargs):
        if isinstance(font, str):
            raise OSError("font not found")
        return real_truetype(font, *args, **kwargs)

    monkeypatch.setattr(image_tasks.ImageFont, "truetype", _fail_system_truetype)
    font = image_tasks._load_watermark_font(24, "Times-BoldItalic")
    assert font is not None
