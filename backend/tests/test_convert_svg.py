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
