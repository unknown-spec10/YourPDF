"""Geometry regression tests for writer-attached overlay merges (pypdf 7+).

Covers the edge cases sensitive to attaching pages to PdfWriter before merging:
- Watermark centering across /Rotate 0, 90, 180, and 270 pages.
- Inherited /CropBox and /Rotate defined on the parent /Pages node (not the leaf /Page).
- Page-number placement across all six supported positions.
"""

import io

import fitz
import pytest
from PIL import Image
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, NameObject, NumberObject
from reportlab.pdfgen import canvas


def _make_blank_pdf(
    w: float = 400,
    h: float = 600,
    rotate: int = 0,
    inherited_crop: list[int] | None = None,
    inherited_rotate: int | None = None,
) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(w, h))
    c.showPage()
    c.save()

    reader = PdfReader(io.BytesIO(buf.getvalue()))
    writer = PdfWriter()
    page = writer.add_page(reader.pages[0])
    if rotate and inherited_rotate is None:
        page.rotate(rotate)

    pages_node = writer._pages.get_object()
    if inherited_rotate is not None:
        pages_node[NameObject("/Rotate")] = NumberObject(inherited_rotate)
        if "/Rotate" in page:
            del page["/Rotate"]
    if inherited_crop is not None:
        pages_node[NameObject("/CropBox")] = ArrayObject([NumberObject(v) for v in inherited_crop])
        if "/CropBox" in page:
            del page["/CropBox"]

    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _red_pixel_centroid(pdf_bytes: bytes) -> tuple[int, int, float, float]:
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        pix = doc[0].get_pixmap(dpi=72)
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    finally:
        doc.close()

    xs: list[int] = []
    ys: list[int] = []
    for y in range(img.height):
        for x in range(img.width):
            r, g, b = img.getpixel((x, y))
            if r > 180 and g < 100 and b < 100:
                xs.append(x)
                ys.append(y)
    assert xs, "Expected red overlay pixels in rendered page"
    return img.width, img.height, sum(xs) / len(xs), sum(ys) / len(ys)


def _make_red_sig_png(size: tuple[int, int] = (100, 40)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGBA", size, (255, 0, 0, 255)).save(buf, format="PNG")
    return buf.getvalue()


@pytest.mark.parametrize("rotate", [0, 90, 180, 270])
def test_watermark_rotated_page_stays_centred(client, rotate: int):
    pdf = _make_blank_pdf(400, 600, rotate=rotate)
    response = client.post(
        "/api/watermark",
        files={"file": ("rot.pdf", pdf, "application/pdf")},
        data={
            "text": "XXXX",
            "color": "red",
            "opacity": "1.0",
            "rotation": "0",
            "font_size": "36",
        },
    )
    assert response.status_code == 200

    img_w, img_h, cx, cy = _red_pixel_centroid(response.content)
    expected_w, expected_h = (600, 400) if rotate % 180 == 90 else (400, 600)
    assert (img_w, img_h) == (expected_w, expected_h)
    # drawCentredString places the baseline at y = height / 2, so uppercase glyphs
    # sit ~13 pt above the midpoint at 36 pt font size.
    assert abs(cx - expected_w / 2.0) < 3.0
    assert abs(cy - (expected_h / 2.0 - 13.0)) < 4.0


def test_watermark_honors_inherited_cropbox_and_rotate(client):
    # MediaBox is 600x800, inherited CropBox is 500x600 ([50, 100, 550, 700]),
    # inherited Rotate=90 => displayed page is 600x500.
    pdf = _make_blank_pdf(
        600,
        800,
        inherited_crop=[50, 100, 550, 700],
        inherited_rotate=90,
    )
    response = client.post(
        "/api/watermark",
        files={"file": ("inherited.pdf", pdf, "application/pdf")},
        data={
            "text": "XXXX",
            "color": "red",
            "opacity": "1.0",
            "rotation": "0",
            "font_size": "36",
        },
    )
    assert response.status_code == 200

    img_w, img_h, cx, cy = _red_pixel_centroid(response.content)
    assert (img_w, img_h) == (600, 500)
    assert abs(cx - 300.0) < 3.0
    assert abs(cy - (250.0 - 13.0)) < 4.0


def test_sign_honors_inherited_cropbox_and_rotate(client):
    # Displayed page is 600x500; cx=25%, cy=25% => (150, 125).
    pdf = _make_blank_pdf(
        600,
        800,
        inherited_crop=[50, 100, 550, 700],
        inherited_rotate=90,
    )
    response = client.post(
        "/api/sign",
        files={
            "file": ("inherited.pdf", pdf, "application/pdf"),
            "signature": ("sig.png", _make_red_sig_png(), "image/png"),
        },
        data={"pages": "1", "cx": "25", "cy": "25", "width": "20"},
    )
    assert response.status_code == 200

    img_w, img_h, cx, cy = _red_pixel_centroid(response.content)
    assert (img_w, img_h) == (600, 500)
    assert abs(cx - 150.0) < 3.0
    assert abs(cy - 125.0) < 3.0


@pytest.mark.parametrize(
    ("position", "expected_x", "expected_y"),
    [
        ("bottom-center", 200.0, 560.0),
        ("bottom-left", 61.5, 560.0),
        ("bottom-right", 338.5, 560.0),
        ("top-center", 200.0, 32.0),
        ("top-left", 61.5, 32.0),
        ("top-right", 338.5, 32.0),
    ],
)
def test_add_page_numbers_positions(client, position: str, expected_x: float, expected_y: float):
    pdf = _make_blank_pdf(400, 600)
    response = client.post(
        "/api/add-page-numbers",
        files={"file": ("doc.pdf", pdf, "application/pdf")},
        data={"position": position},
    )
    assert response.status_code == 200

    doc = fitz.open(stream=response.content, filetype="pdf")
    try:
        rects = doc[0].search_for("Page 1 of 1")
    finally:
        doc.close()

    assert rects, f"Page number missing for position={position}"
    r = rects[0]
    cx = (r.x0 + r.x1) / 2.0
    cy = (r.y0 + r.y1) / 2.0
    assert abs(cx - expected_x) < 6.0
    assert abs(cy - expected_y) < 6.0


@pytest.mark.parametrize("rotate", [0, 90])
def test_add_page_numbers_facing_pages_mirrors_even_pages(client, rotate: int):
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(400, 600))
    for _ in range(3):
        c.showPage()
    c.save()

    reader = PdfReader(io.BytesIO(buf.getvalue()))
    writer = PdfWriter()
    for src_page in reader.pages:
        out_page = writer.add_page(src_page)
        if rotate:
            out_page.rotate(rotate)
    out = io.BytesIO()
    writer.write(out)

    response = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("facing.pdf", out.getvalue(), "application/pdf")},
        data={"position": "bottom-right", "page_mode": "facing"},
    )
    assert response.status_code == 200

    disp_w, disp_h = (600.0, 400.0) if rotate % 180 == 90 else (400.0, 600.0)
    doc = fitz.open(stream=response.content, filetype="pdf")
    try:
        # Page 1 (odd): bottom-right in displayed coordinates
        r1 = doc[0].search_for("Page 1 of 3")[0] * doc[0].rotation_matrix
        assert (r1.x0 + r1.x1) / 2.0 > disp_w * 0.7
        assert (r1.y0 + r1.y1) / 2.0 > disp_h * 0.85

        # Page 2 (even): mirrored to bottom-left in displayed coordinates
        r2 = doc[1].search_for("Page 2 of 3")[0] * doc[1].rotation_matrix
        assert (r2.x0 + r2.x1) / 2.0 < disp_w * 0.3
        assert (r2.y0 + r2.y1) / 2.0 > disp_h * 0.85

        # Page 3 (odd): bottom-right in displayed coordinates
        r3 = doc[2].search_for("Page 3 of 3")[0] * doc[2].rotation_matrix
        assert (r3.x0 + r3.x1) / 2.0 > disp_w * 0.7
        assert (r3.y0 + r3.y1) / 2.0 > disp_h * 0.85
    finally:
        doc.close()


def test_add_page_numbers_facing_pages_keeps_center_unchanged(client):
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(400, 600))
    for _ in range(2):
        c.showPage()
    c.save()

    response = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("center.pdf", buf.getvalue(), "application/pdf")},
        data={"position": "bottom-center", "page_mode": "facing"},
    )
    assert response.status_code == 200

    doc = fitz.open(stream=response.content, filetype="pdf")
    try:
        for idx, label in enumerate(("Page 1 of 2", "Page 2 of 2")):
            r = doc[idx].search_for(label)[0]
            assert abs((r.x0 + r.x1) / 2.0 - 200.0) < 6.0
            assert abs((r.y0 + r.y1) / 2.0 - 560.0) < 6.0
    finally:
        doc.close()


@pytest.mark.parametrize(
    ("color", "expected_channel"),
    [
        ("#1E3A8A", "blue"),
        ("#0f0", "green"),
        ("red", "red"),
    ],
)
def test_watermark_pdf_custom_hex_and_preset_colors(client, color: str, expected_channel: str):
    pdf = _make_blank_pdf(400, 600)
    response = client.post(
        "/api/v1/watermark",
        files={"file": ("color.pdf", pdf, "application/pdf")},
        data={
            "text": "BRAND",
            "color": color,
            "opacity": "1.0",
            "rotation": "0",
            "font_size": "60",
        },
    )
    assert response.status_code == 200, response.text

    doc = fitz.open(stream=response.content, filetype="pdf")
    try:
        pix = doc[0].get_pixmap(dpi=72)
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    finally:
        doc.close()

    colored_pixels = [
        (r, g, b)
        for y in range(img.height)
        for x in range(img.width)
        for r, g, b in [img.getpixel((x, y))]
        if (r, g, b) != (255, 255, 255)
    ]
    assert colored_pixels, f"Expected watermark pixels for color={color}"
    if expected_channel == "blue":
        assert any(b > 100 and r < 80 for r, g, b in colored_pixels)
    elif expected_channel == "green":
        assert any(g > 200 and r < 80 and b < 80 for r, g, b in colored_pixels)
    elif expected_channel == "red":
        assert any(r > 180 and g < 100 and b < 100 for r, g, b in colored_pixels)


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
def test_watermark_pdf_font_selection_embeds_requested_font(client, font_name: str):
    pdf = _make_blank_pdf(400, 600)
    response = client.post(
        "/api/v1/watermark",
        files={"file": ("font.pdf", pdf, "application/pdf")},
        data={
            "text": "CONFIDENTIAL",
            "color": "#1E3A8A",
            "font_name": font_name,
            "opacity": "0.8",
            "rotation": "0",
            "font_size": "36",
        },
    )
    assert response.status_code == 200, response.text

    doc = fitz.open(stream=response.content, filetype="pdf")
    try:
        font_names = {entry[3] for entry in doc[0].get_fonts()}
    finally:
        doc.close()

    assert font_name in font_names, f"Expected {font_name} in {font_names}"


@pytest.mark.parametrize(
    "bad_data",
    [
        {"text": "OK", "color": "#12345"},
        {"text": "OK", "color": "#GGGGGG"},
        {"text": "OK", "color": "purple"},
        {"text": "OK", "font_name": "ComicSans"},
        {"text": "OK", "font_name": "Times"},
    ],
)
def test_watermark_pdf_rejects_invalid_color_or_font(client, bad_data: dict[str, str]):
    pdf = _make_blank_pdf(400, 600)
    response = client.post(
        "/api/v1/watermark",
        files={"file": ("bad.pdf", pdf, "application/pdf")},
        data=bad_data,
    )
    assert response.status_code == 400, f"Expected 400 for {bad_data}, got {response.status_code}"
