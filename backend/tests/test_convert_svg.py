"""SVG input support for POST /image/convert."""

import base64
import io
from pathlib import Path

import pytest
from PIL import Image

from app.errors import InvalidRequest
from app.storage import ensure_tmp_dir
from app.tasks.image_tasks import convert_image_task


def _svg_bytes(width: int = 120, height: int = 60) -> bytes:
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}">'
        f'<rect width="{width}" height="{height}" fill="red"/>'
        '<circle cx="30" cy="30" r="20" fill="blue"/>'
        "</svg>"
    ).encode()


def _svg_file(name: str = "vector.svg", width: int = 120, height: int = 60):
    return {"file": (name, _svg_bytes(width, height), "image/svg+xml")}


def _pillow_file(name: str, fmt: str):
    img = Image.new("RGB", (10, 10), color="green")
    buf = io.BytesIO()
    img.save(buf, fmt)
    mime = {"BMP": "image/bmp", "GIF": "image/gif"}[fmt]
    return {"file": (name, buf.getvalue(), mime)}


def test_svg_to_png_natural_size(client):
    r = client.post("/api/image/convert", files=_svg_file(), data={"target_format": "png"})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/png"
    assert Image.open(io.BytesIO(r.content)).size == (120, 60)


def test_svg_render_width(client):
    r = client.post(
        "/api/image/convert",
        files=_svg_file(),
        data={"target_format": "png", "render_width": "240"},
    )
    assert r.status_code == 200
    assert Image.open(io.BytesIO(r.content)).size == (240, 120)


def test_svg_to_jpg_rgb(client):
    r = client.post("/api/image/convert", files=_svg_file(), data={"target_format": "jpg"})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert Image.open(io.BytesIO(r.content)).mode == "RGB"


def test_invalid_svg_400(client):
    files = {"file": ("bad.svg", b"this is not an svg at all", "image/svg+xml")}
    r = client.post("/api/image/convert", files=files, data={"target_format": "png"})
    assert r.status_code == 400


def test_bmp_and_gif_inputs_accepted(client):
    for name, fmt in (("photo.bmp", "BMP"), ("anim.gif", "GIF")):
        r = client.post(
            "/api/image/convert", files=_pillow_file(name, fmt), data={"target_format": "png"}
        )
        assert r.status_code == 200, name
        Image.open(io.BytesIO(r.content)).verify()


def _png_file(name: str = "photo.png", width: int = 50, height: int = 40):
    img = Image.new("RGB", (width, height), color="red")
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return {"file": (name, buf.getvalue(), "image/png")}


def _jpg_file(name: str = "photo.jpg", width: int = 33, height: int = 21):
    img = Image.new("RGB", (width, height), color="blue")
    buf = io.BytesIO()
    img.save(buf, "JPEG")
    return {"file": (name, buf.getvalue(), "image/jpeg")}, width, height


def _parse_svg(body: bytes):
    import xml.etree.ElementTree as ET

    root = ET.fromstring(body)
    local = root.tag.rsplit("}", 1)[-1]
    assert local == "svg"
    images = [el for el in root.iter() if el.tag.rsplit("}", 1)[-1] == "image"]
    assert len(images) >= 1
    href = images[0].get("href") or images[0].get("{http://www.w3.org/1999/xlink}href")
    assert href is not None and href.startswith("data:image/png;base64,")
    return root


def test_png_to_svg_wrapper(client):
    r = client.post("/api/image/convert", files=_png_file(), data={"target_format": "svg"})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/svg+xml"
    root = _parse_svg(r.content)
    assert root.get("width") == "50"
    assert root.get("height") == "40"


def test_jpg_to_svg_wrapper(client):
    files, w, h = _jpg_file()
    r = client.post("/api/image/convert", files=files, data={"target_format": "svg"})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/svg+xml"
    root = _parse_svg(r.content)
    assert root.get("width") == str(w)
    assert root.get("height") == str(h)


def test_svg_to_svg_passthrough(client):
    original = _svg_bytes(120, 60)
    files = {"file": ("vector.svg", original, "image/svg+xml")}
    r = client.post("/api/image/convert", files=files, data={"target_format": "svg"})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/svg+xml"
    assert r.content == original


def test_svg_target_format_accepted(client):
    r = client.post(
        "/api/image/convert",
        files=_pillow_file("photo.bmp", "BMP"),
        data={"target_format": "svg"},
    )
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/svg+xml"


def test_render_width_out_of_range_400(client):
    r = client.post(
        "/api/image/convert",
        files=_svg_file(),
        data={"target_format": "png", "render_width": "10"},
    )
    assert r.status_code == 400


# --- SVG external href & XML security --------------------------------------------------


def _make_canary_files(tmp_path):
    canary_png = tmp_path / "canary.png"
    Image.new("RGBA", (64, 64), (255, 0, 0, 255)).save(canary_png, "PNG")
    canary_svg = tmp_path / "canary.svg"
    canary_svg.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        '<rect id="r" width="64" height="64" fill="#00ff00"/></svg>',
        encoding="utf-8",
    )
    return canary_png, canary_svg


@pytest.mark.parametrize(
    "vector",
    [
        "image_href_png",
        "image_xlink_href_png",
        "image_href_svg",
        "feimage_href_png",
        "feimage_xlink_href_png",
        "use_external_href",
        "relative_path",
        "parent_relative_path",
        "file_scheme",
        "http_scheme",
        "empty_href",
        "dtd_entity",
        "malformed_xml",
    ],
)
def test_svg_external_href_and_dtd_rejected_400(client, tmp_path, vector):
    canary_png, canary_svg = _make_canary_files(tmp_path)
    payloads = {
        "image_href_png": (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            f'<image href="{canary_png}" width="64" height="64"/></svg>'
        ),
        "image_xlink_href_png": (
            f'<svg xmlns="http://www.w3.org/2000/svg" '
            f'xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64">'
            f'<image xlink:href="{canary_png}" width="64" height="64"/></svg>'
        ),
        "image_href_svg": (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            f'<image href="{canary_svg}" width="64" height="64"/></svg>'
        ),
        "feimage_href_png": (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            f'<defs><filter id="f"><feImage href="{canary_png}" width="64" height="64"/>'
            f'</filter></defs><rect width="64" height="64" filter="url(#f)"/></svg>'
        ),
        "feimage_xlink_href_png": (
            f'<svg xmlns="http://www.w3.org/2000/svg" '
            f'xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64">'
            f'<defs><filter id="f"><feImage xlink:href="{canary_png}" width="64" height="64"/>'
            f'</filter></defs><rect width="64" height="64" filter="url(#f)"/></svg>'
        ),
        "use_external_href": (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            f'<use href="{canary_svg}#r"/></svg>'
        ),
        "relative_path": (
            '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            '<image href="canary.png" width="64" height="64"/></svg>'
        ),
        "parent_relative_path": (
            '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            '<image href="../canary.png" width="64" height="64"/></svg>'
        ),
        "file_scheme": (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            f'<image href="file://{canary_png}" width="64" height="64"/></svg>'
        ),
        "http_scheme": (
            '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            '<image href="https://example.com/secret.png" width="64" height="64"/></svg>'
        ),
        "empty_href": (
            '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            '<image href="   " width="64" height="64"/></svg>'
        ),
        "dtd_entity": (
            '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
            '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
            "<text>&xxe;</text></svg>"
        ),
        "malformed_xml": ('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect'),
    }
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("test.svg", payloads[vector].encode("utf-8"), "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert resp.status_code == 400, f"{vector}: expected 400, got {resp.status_code} ({resp.text})"


def test_svg_metadata_stripped_header_reflects_passthrough_and_rasterization(client):
    original = (
        b'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        b'<metadata>secret</metadata><rect width="64" height="64" fill="red"/></svg>'
    )
    passthrough = client.post(
        "/api/v1/image/convert",
        files={"file": ("vector.svg", original, "image/svg+xml")},
        data={"target_format": "svg", "strip_metadata": "true"},
    )
    assert passthrough.status_code == 200
    assert passthrough.content == original
    assert passthrough.headers.get("x-metadata-stripped") == "false"

    rasterized = client.post(
        "/api/v1/image/convert",
        files={"file": ("vector.svg", original, "image/svg+xml")},
        data={"target_format": "png", "strip_metadata": "true"},
    )
    assert rasterized.status_code == 200
    assert rasterized.headers.get("x-metadata-stripped") == "false"

    wrapped = client.post(
        "/api/v1/image/convert",
        files=_pillow_file("photo.gif", "GIF"),
        data={"target_format": "svg", "strip_metadata": "true"},
    )
    assert wrapped.status_code == 200
    assert wrapped.headers.get("x-metadata-stripped") == "false"


def test_svg_to_svg_passthrough_rejects_external_href(client, tmp_path):
    canary_png, _ = _make_canary_files(tmp_path)
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        f'<image href="{canary_png}" width="64" height="64"/></svg>'
    ).encode("utf-8")
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("test.svg", svg, "image/svg+xml")},
        data={"target_format": "svg"},
    )
    assert resp.status_code == 400


def test_svg_benign_public_doctype_and_anchor_href_allowed(client):
    # Illustrator/Inkscape-style bare PUBLIC doctype (no internal subset) plus a
    # hyperlink wrapper: both inert in resvg and must not be rejected.
    svg = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" '
        '"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        '<a href="https://example.com/"><rect width="64" height="64" fill="green"/></a>'
        "</svg>"
    ).encode("utf-8")
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("linked.svg", svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert resp.status_code == 200, resp.text
    assert Image.open(io.BytesIO(resp.content)).size == (64, 64)


def test_svg_internal_dtd_subset_rejected_with_dtd_detail(client):
    # Internal entity declarations (XXE / billion-laughs surface) stay rejected,
    # with the DTD-specific detail rather than the generic parse detail.
    svg = (
        '<?xml version="1.0"?>\n'
        '<!DOCTYPE svg [<!ENTITY a "xxxxxxxxxx"><!ENTITY b "&a;&a;&a;&a;&a;">'
        '<!ENTITY c "&b;&b;&b;&b;&b;">]>\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        "<text>&c;</text></svg>"
    ).encode("utf-8")
    resp = client.post(
        "/api/v1/image/convert",
        files={"file": ("payload.svg", svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert resp.status_code == 400
    assert "document type definition" in resp.json()["detail"]


def test_svg_valid_self_contained_references_succeed(client):
    # Control SVG with blue rectangle
    control_svg = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        '<rect width="64" height="64" fill="#0000ff"/></svg>'
    ).encode("utf-8")
    r_ctrl = client.post(
        "/api/v1/image/convert",
        files={"file": ("control.svg", control_svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert r_ctrl.status_code == 200
    assert Image.open(io.BytesIO(r_ctrl.content)).convert("RGBA").getpixel((32, 32)) == (
        0,
        0,
        255,
        255,
    )

    # Fragment reference via <defs>/<use href="#..."> and xlink:href="#..."
    fragment_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" '
        'xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64">'
        '<defs><rect id="box" width="64" height="64" fill="#0000ff"/></defs>'
        '<use href="#box"/><use xlink:href=" #box "/></svg>'
    ).encode("utf-8")
    r_frag = client.post(
        "/api/v1/image/convert",
        files={"file": ("frag.svg", fragment_svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert r_frag.status_code == 200
    assert Image.open(io.BytesIO(r_frag.content)).convert("RGBA").getpixel((32, 32)) == (
        0,
        0,
        255,
        255,
    )

    # Embedded data: URI image (case-insensitive scheme with surrounding whitespace)
    buf = io.BytesIO()
    Image.new("RGBA", (64, 64), (0, 0, 255, 255)).save(buf, "PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    data_uri_svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        f'<image href=" DATA:image/png;base64,{b64} " width="64" height="64"/></svg>'
    ).encode("utf-8")
    r_data = client.post(
        "/api/v1/image/convert",
        files={"file": ("data.svg", data_uri_svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert r_data.status_code == 200
    assert Image.open(io.BytesIO(r_data.content)).convert("RGBA").getpixel((32, 32)) == (
        0,
        0,
        255,
        255,
    )


@pytest.mark.parametrize("target_format", ["png", "svg"])
def test_convert_image_task_defense_in_depth_rejects_external_svg_href(tmp_path, target_format):
    """Direct task calls must also reject external SVG hrefs without relying on the router gate."""
    canary_png, _ = _make_canary_files(tmp_path)
    work_dir = Path(ensure_tmp_dir())
    svg_path = work_dir / f"attack_{target_format}.svg"
    svg_path.write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        f'<image href="{canary_png}" width="64" height="64"/></svg>',
        encoding="utf-8",
    )
    with pytest.raises(InvalidRequest):
        convert_image_task(str(svg_path), target_format)


@pytest.mark.parametrize("target_format", ["png", "svg"])
@pytest.mark.parametrize(
    "payload",
    [
        (
            b'<!-- <svg width="10" height="10"> -->\n'
            b'<svg xmlns="http://www.w3.org/2000/svg" width="50000" height="50000">'
            b'<rect width="10" height="10" fill="red"/></svg>'
        ),
        (
            b'<?xml-stylesheet type="text/css" href="x.css" <svg width="10" height="10"> ?>\n'
            b'<svg xmlns="http://www.w3.org/2000/svg" width="50000" height="50000">'
            b'<rect width="10" height="10" fill="red"/></svg>'
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg" data-note="a>b" width="50000" height="50000">'
            b'<rect width="10" height="10" fill="red"/></svg>'
        ),
    ],
    ids=["leading_comment", "leading_pi", "gt_in_attr"],
)
def test_svg_oversized_bypass_vectors_rejected_400(client, target_format, payload):
    r = client.post(
        "/api/image/convert",
        files={"file": ("bypass.svg", payload, "image/svg+xml")},
        data={"target_format": target_format},
    )
    assert r.status_code == 400


def test_svg_leading_comment_valid_dimensions_still_converts(client):
    svg = (
        b"<!-- generated by vector tool -->\n"
        b'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32">'
        b'<rect width="64" height="32" fill="blue"/></svg>'
    )
    r = client.post(
        "/api/image/convert",
        files={"file": ("commented.svg", svg, "image/svg+xml")},
        data={"target_format": "png"},
    )
    assert r.status_code == 200, r.text
    assert Image.open(io.BytesIO(r.content)).size == (64, 32)


def test_convert_image_task_defense_in_depth_rejects_comment_prefixed_oversized_svg():
    """Direct task calls must also reject comment-prefixed oversized SVGs."""
    work_dir = Path(ensure_tmp_dir())
    svg_path = work_dir / "oversized_comment.svg"
    svg_path.write_bytes(
        b'<!-- <svg width="10" height="10"> -->\n'
        b'<svg xmlns="http://www.w3.org/2000/svg" width="50000" height="50000">'
        b'<rect width="10" height="10" fill="red"/></svg>'
    )
    with pytest.raises(InvalidRequest):
        convert_image_task(str(svg_path), "png")


# --- Alpha matte compositing, quality control, GIF, and ICO output ---------------------


def _transparent_png_bytes(mode: str = "RGBA", size: tuple[int, int] = (64, 64)) -> bytes:
    """Create a PNG with transparent top-left and opaque blue bottom-right."""
    buf = io.BytesIO()
    if mode == "RGBA":
        img = Image.new("RGBA", size, (0, 0, 0, 0))
        for x in range(size[0] // 2, size[0]):
            for y in range(size[1] // 2, size[1]):
                img.putpixel((x, y), (0, 0, 255, 255))
        img.save(buf, "PNG")
    elif mode == "LA":
        img = Image.new("LA", size, (0, 0))
        for x in range(size[0] // 2, size[0]):
            for y in range(size[1] // 2, size[1]):
                img.putpixel((x, y), (128, 255))
        img.save(buf, "PNG")
    elif mode == "P":
        # Palette index 0 is transparent, index 1 is opaque blue
        img = Image.new("P", size, 0)
        palette = [0, 0, 0, 0, 0, 255] + [0] * (768 - 6)
        img.putpalette(palette)
        for x in range(size[0] // 2, size[0]):
            for y in range(size[1] // 2, size[1]):
                img.putpixel((x, y), 1)
        img.save(buf, "PNG", transparency=0)
    else:
        raise ValueError(f"Unsupported test mode: {mode}")
    return buf.getvalue()


def _transparent_svg_bytes(width: int = 40, height: int = 40) -> bytes:
    # Transparent background with an opaque blue square in the bottom-right quadrant.
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}">'
        f'<rect x="{width // 2}" y="{height // 2}" width="{width // 2}" height="{height // 2}" fill="#0000ff"/>'
        "</svg>"
    ).encode("utf-8")


@pytest.mark.parametrize("target_format", ["jpg", "bmp"])
@pytest.mark.parametrize("mode", ["RGBA", "LA", "P"])
def test_transparent_raster_to_opaque_formats_defaults_to_white_matte(client, target_format, mode):
    png_bytes = _transparent_png_bytes(mode=mode)
    r = client.post(
        "/api/v1/image/convert",
        files={"file": (f"alpha_{mode.lower()}.png", png_bytes, "image/png")},
        data={"target_format": target_format},
    )
    assert r.status_code == 200, r.text
    out = Image.open(io.BytesIO(r.content)).convert("RGB")
    r_px, g_px, b_px = out.getpixel((2, 2))
    # Default matte is white (allow small JPEG compression tolerance).
    assert r_px >= 245 and g_px >= 245 and b_px >= 245, (target_format, mode, (r_px, g_px, b_px))


@pytest.mark.parametrize("target_format", ["jpg", "bmp"])
@pytest.mark.parametrize("bg_hex", ["#00ff00", "#0f0"])
def test_transparent_raster_custom_matte_color(client, target_format, bg_hex):
    png_bytes = _transparent_png_bytes(mode="RGBA")
    r = client.post(
        "/api/v1/image/convert",
        files={"file": ("logo.png", png_bytes, "image/png")},
        data={"target_format": target_format, "background_color": bg_hex},
    )
    assert r.status_code == 200, r.text
    out = Image.open(io.BytesIO(r.content)).convert("RGB")
    r_px, g_px, b_px = out.getpixel((2, 2))
    assert r_px <= 20 and g_px >= 235 and b_px <= 20, (target_format, bg_hex, (r_px, g_px, b_px))


@pytest.mark.parametrize("target_format", ["jpg", "bmp"])
def test_transparent_svg_matte_default_and_custom(client, target_format):
    svg = _transparent_svg_bytes()
    r_default = client.post(
        "/api/v1/image/convert",
        files={"file": ("icon.svg", svg, "image/svg+xml")},
        data={"target_format": target_format},
    )
    assert r_default.status_code == 200, r_default.text
    px_default = Image.open(io.BytesIO(r_default.content)).convert("RGB").getpixel((4, 4))
    assert all(c >= 245 for c in px_default), (target_format, px_default)

    r_custom = client.post(
        "/api/v1/image/convert",
        files={"file": ("icon.svg", svg, "image/svg+xml")},
        data={"target_format": target_format, "background_color": "#ff0000"},
    )
    assert r_custom.status_code == 200, r_custom.text
    r_px, g_px, b_px = Image.open(io.BytesIO(r_custom.content)).convert("RGB").getpixel((4, 4))
    assert r_px >= 235 and g_px <= 20 and b_px <= 20, (target_format, (r_px, g_px, b_px))


def test_invalid_background_color_returns_400(client):
    r = client.post(
        "/api/v1/image/convert",
        files=_png_file(),
        data={"target_format": "jpg", "background_color": "not-a-hex"},
    )
    assert r.status_code == 400


@pytest.mark.parametrize("bad_quality", ["0", "101", "-5"])
def test_quality_out_of_bounds_returns_400(client, bad_quality):
    r = client.post(
        "/api/v1/image/convert",
        files=_png_file(),
        data={"target_format": "jpg", "quality": bad_quality},
    )
    assert r.status_code == 400


@pytest.mark.parametrize("target_format", ["jpg", "webp", "avif"])
def test_quality_parameter_accepted_for_lossy_formats(client, target_format):
    # Gradient image so quality difference actually affects encoded byte size.
    img = Image.new("RGB", (128, 128))
    for x in range(128):
        for y in range(128):
            img.putpixel((x, y), ((x * 2) % 256, (y * 2) % 256, (x + y) % 256))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    raw_png = buf.getvalue()

    r_low = client.post(
        "/api/v1/image/convert",
        files={"file": ("grad.png", raw_png, "image/png")},
        data={"target_format": target_format, "quality": "20"},
    )
    r_high = client.post(
        "/api/v1/image/convert",
        files={"file": ("grad.png", raw_png, "image/png")},
        data={"target_format": target_format, "quality": "95"},
    )
    assert r_low.status_code == 200, r_low.text
    assert r_high.status_code == 200, r_high.text
    assert len(r_low.content) < len(r_high.content)


def test_gif_output_static_and_animated(client):
    r_static = client.post(
        "/api/v1/image/convert",
        files=_png_file("photo.png", 32, 32),
        data={"target_format": "gif"},
    )
    assert r_static.status_code == 200, r_static.text
    assert r_static.headers["content-type"] == "image/gif"
    out_static = Image.open(io.BytesIO(r_static.content))
    assert out_static.format == "GIF"
    assert out_static.size == (32, 32)

    # Animated GIF input preserves multiple frames.
    f1 = Image.new("RGB", (20, 20), (255, 0, 0))
    f2 = Image.new("RGB", (20, 20), (0, 255, 0))
    gif_buf = io.BytesIO()
    f1.save(gif_buf, format="GIF", save_all=True, append_images=[f2], duration=100, loop=0)
    r_anim = client.post(
        "/api/v1/image/convert",
        files={"file": ("anim.gif", gif_buf.getvalue(), "image/gif")},
        data={"target_format": "gif"},
    )
    assert r_anim.status_code == 200, r_anim.text
    assert r_anim.headers["content-type"] == "image/gif"
    out_anim = Image.open(io.BytesIO(r_anim.content))
    assert getattr(out_anim, "n_frames", 1) == 2


def _ico_entry_count(data: bytes) -> int:
    import struct

    _reserved, _type, count = struct.unpack("<HHH", data[:6])
    return count


def test_ico_output_small_and_oversized_clamped(client):
    r_small = client.post(
        "/api/v1/image/convert",
        files={"file": ("icon.png", _transparent_png_bytes(size=(64, 48)), "image/png")},
        data={"target_format": "ico"},
    )
    assert r_small.status_code == 200, r_small.text
    assert r_small.headers["content-type"] == "image/x-icon"
    out_small = Image.open(io.BytesIO(r_small.content))
    assert out_small.format == "ICO"
    assert out_small.size == (64, 48)
    # Multi-size set without upscaling: 64/48/32/16 max-side proportional entries.
    assert _ico_entry_count(r_small.content) == 4

    # Oversized input (>256 px) must be clamped to <=256 px without Pillow error.
    big = Image.new("RGBA", (512, 256), (10, 20, 30, 255))
    big_buf = io.BytesIO()
    big.save(big_buf, "PNG")
    r_big = client.post(
        "/api/v1/image/convert",
        files={"file": ("big.png", big_buf.getvalue(), "image/png")},
        data={"target_format": "ico"},
    )
    assert r_big.status_code == 200, r_big.text
    assert r_big.headers["content-type"] == "image/x-icon"
    out_big = Image.open(io.BytesIO(r_big.content))
    assert out_big.format == "ICO"
    assert max(out_big.size) <= 256
    assert out_big.size == (256, 128)
    # Full standard ladder for a 256px-max source: 256/128/64/48/32/16 entries.
    assert _ico_entry_count(r_big.content) == 6


@pytest.mark.parametrize("target_format", ["svg", "png"])
def test_convert_image_task_error_cleans_input_before_output(tmp_path, monkeypatch, target_format):
    from app.tasks import image_tasks

    src = tmp_path / "broken.png"
    src.write_bytes(b"not a valid image")

    cleaned: list[tuple[str, ...]] = []
    real_cleanup = image_tasks.cleanup_paths

    def spy_cleanup(*paths):
        cleaned.append(tuple(paths))
        return real_cleanup(*paths)

    monkeypatch.setattr(image_tasks, "cleanup_paths", spy_cleanup)

    with pytest.raises(InvalidRequest):
        convert_image_task(str(src), target_format, original_filename="broken.png")

    assert len(cleaned) == 2
    assert cleaned[0] == (str(src.resolve()),)
    assert len(cleaned[1]) == 1
    out_path = Path(cleaned[1][0])
    assert out_path.parent == src.resolve().parent
    assert out_path.suffix == f".{target_format}"
    assert not src.exists()
    assert not out_path.exists()


@pytest.mark.parametrize("target_format", ["svg", "png"])
def test_convert_image_task_cleans_partial_output_on_post_write_failure(
    tmp_path, monkeypatch, target_format
):
    from app.tasks import image_tasks

    src = tmp_path / "valid.png"
    Image.new("RGB", (16, 16), (10, 20, 30)).save(src, "PNG")

    cleaned: list[tuple[str, ...]] = []
    real_cleanup = image_tasks.cleanup_paths

    def spy_cleanup(*paths):
        cleaned.append(tuple(paths))
        return real_cleanup(*paths)

    def fail_output_name(*args, **kwargs):
        raise RuntimeError("boom after output write")

    monkeypatch.setattr(image_tasks, "cleanup_paths", spy_cleanup)
    monkeypatch.setattr(image_tasks, "output_name", fail_output_name)

    with pytest.raises(RuntimeError, match="boom after output write"):
        convert_image_task(str(src), target_format, original_filename="valid.png")

    assert len(cleaned) == 2
    assert cleaned[0] == (str(src.resolve()),)
    out_path = Path(cleaned[1][0])
    assert out_path.suffix == f".{target_format}"
    assert not src.exists()
    assert not out_path.exists()
