"""Synchronous endpoint tests: status codes, content types, roundtrips."""

import io
import zipfile

import pytest
from PIL import Image
from pypdf import PdfReader, PdfWriter


def _make_pdf_bytes(pages: int = 1) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_text_pdf_bytes(text: str = "hello world") -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(200, 200))
    c.drawString(50, 100, text)
    c.save()
    return buf.getvalue()


def _make_image_bytes(fmt: str = "JPEG", size=(100, 80)) -> bytes:
    img = Image.new("RGB", size, color=(200, 30, 30))
    buf = io.BytesIO()
    img.save(buf, fmt)
    return buf.getvalue()


def _make_docx_bytes(text: str = "hello") -> bytes:
    from docx import Document

    doc = Document()
    doc.add_paragraph(text)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _make_pptx_bytes(text: str = "hello") -> bytes:
    from pptx import Presentation

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    tx_box = slide.shapes.add_textbox(left=0, top=0, width=1000000, height=500000)
    tx_box.text_frame.text = text
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


def _pdf_file(name: str = "doc.pdf", pages: int = 1):
    return {"file": (name, _make_pdf_bytes(pages), "application/pdf")}


def test_health_check(client):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "service": "yourpdf-backend"}


def test_file_size_exceeded(client):
    large_data = b"0" * (31 * 1024 * 1024)
    files = {"file": ("large.pdf", large_data, "application/pdf")}
    response = client.post("/api/compress", files=files, data={"quality": "low"})
    # 413 now that every size failure goes through the shared limit (it used to be a 400 from
    # the per-endpoint check). The UI renders `detail` either way.
    assert response.status_code == 413
    assert "exceeds the maximum limit" in response.json()["detail"]
    assert "30MB" in response.json()["detail"]


def test_compress_invalid_extension(client):
    files = {"file": ("test.txt", b"plain text data", "text/plain")}
    response = client.post("/api/compress", files=files, data={"quality": "low"})
    assert response.status_code == 400
    assert response.json()["detail"] == "Only PDF files are supported."


def test_merge_pdfs_roundtrip(client):
    files = [
        ("files", ("doc1.pdf", _make_pdf_bytes(1), "application/pdf")),
        ("files", ("doc2.pdf", _make_pdf_bytes(2), "application/pdf")),
    ]
    response = client.post("/api/merge", files=files)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "merged_doc1" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 3


def test_merge_pdfs_single_file_rejected(client):
    files = [("files", ("doc1.pdf", _make_pdf_bytes(1), "application/pdf"))]
    response = client.post("/api/merge", files=files)
    assert response.status_code == 400
    assert response.json()["detail"] == "At least 2 PDF files are required to merge."


def test_split_custom_roundtrip(client):
    response = client.post(
        "/api/split", files=_pdf_file(pages=3), data={"mode": "custom", "pages_spec": "1-2"}
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "split_doc" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 2


def test_split_missing_spec_rejected(client):
    response = client.post(
        "/api/split", files=_pdf_file(), data={"mode": "custom", "pages_spec": ""}
    )
    assert response.status_code == 400


def test_split_all_multi_page_returns_zip(client):
    response = client.post(
        "/api/split", files=_pdf_file(pages=2), data={"mode": "all", "pages_spec": ""}
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert response.headers.get("content-disposition", "").endswith('.zip"')
    names = zipfile.ZipFile(io.BytesIO(response.content)).namelist()
    assert names == ["page_1.pdf", "page_2.pdf"]


def test_images_to_pdf_roundtrip(client):
    files = [
        ("files", ("img1.png", _make_image_bytes("PNG"), "image/png")),
        ("files", ("img2.jpg", _make_image_bytes("JPEG"), "image/jpeg")),
    ]
    response = client.post("/api/images-to-pdf", files=files)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "compiled" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 2


def test_images_to_pdf_rejects_non_image(client):
    files = [("files", ("doc.pdf", _make_pdf_bytes(), "application/pdf"))]
    response = client.post("/api/images-to-pdf", files=files)
    assert response.status_code == 400


def test_extract_text_inline_json(client):
    response = client.post(
        "/api/extract-text",
        files={"file": ("doc.pdf", _make_text_pdf_bytes("hello world"), "application/pdf")},
        data={"export_txt": "false"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    assert "hello world" in response.json()["text"]


def test_extract_text_export_txt(client):
    response = client.post(
        "/api/extract-text",
        files={"file": ("doc.pdf", _make_text_pdf_bytes("hello world"), "application/pdf")},
        data={"export_txt": "true"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    assert "extracted_doc" in response.headers.get("content-disposition", "")
    assert b"hello world" in response.content


def test_protect_pdf_success(client):
    pdf_bytes = _make_pdf_bytes()
    files = {"file": ("doc.pdf", pdf_bytes, "application/pdf")}
    response = client.post("/api/protect", files=files, data={"password": "secret"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "protected_doc" in response.headers.get("content-disposition", "")
    reader = PdfReader(io.BytesIO(response.content))
    assert reader.is_encrypted


def test_unlock_pdf_wrong_password(client):
    from app.pdf_security import protect_pdf_bytes

    protected = protect_pdf_bytes(_make_pdf_bytes(), "secret")
    files = {"file": ("protected_doc.pdf", protected, "application/pdf")}
    response = client.post("/api/unlock", files=files, data={"password": "wrong"})
    assert response.status_code == 400


def test_rotate_pdf_roundtrip(client):
    response = client.post("/api/rotate", files=_pdf_file(), data={"rotation": "90"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "rotated_doc" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 1


def test_organize_pdf_roundtrip(client):
    response = client.post("/api/organize", files=_pdf_file(pages=2), data={"page_order": "2,1"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "organized_doc" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 2


def test_organize_pdf_missing_order(client):
    # Empty required Form fields are rejected by the framework with 422
    # (unchanged pre-existing behavior).
    response = client.post("/api/organize", files=_pdf_file(), data={"page_order": ""})
    assert response.status_code == 422


def test_watermark_pdf_roundtrip(client):
    response = client.post(
        "/api/watermark",
        files=_pdf_file(),
        data={"text": "COPY", "color": "red", "opacity": "0.5", "rotation": "45"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "watermarked_doc" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 1


def test_watermark_overlay_matches_the_page_size():
    """The overlay used to be a hard-coded Letter page regardless of the document."""
    from app.tasks.pdf.annotate import create_watermark_pdf

    buf = io.BytesIO()
    create_watermark_pdf(buf, "CONFIDENTIAL", (595.28, 841.89))
    buf.seek(0)

    page = PdfReader(buf).pages[0]
    assert abs(float(page.mediabox.width) - 595.28) < 0.01
    assert abs(float(page.mediabox.height) - 841.89) < 0.01


def test_watermark_is_centred_on_a4(client):
    """A Letter overlay merged unscaled put the mark 25 pt below centre on A4."""
    writer = PdfWriter()
    writer.add_blank_page(width=595.28, height=841.89)
    source = io.BytesIO()
    writer.write(source)

    response = client.post(
        "/api/watermark",
        files={"file": ("a4.pdf", source.getvalue(), "application/pdf")},
        data={"text": "CONFIDENTIAL", "rotation": "0", "font_size": "48", "opacity": "1"},
    )
    assert response.status_code == 200

    positions = []

    def visit(text, cm, tm, font_dict, size):
        if text.strip():
            # pypdf hands back the text matrix and the CTM separately.
            positions.append(
                (
                    tm[4] * cm[0] + tm[5] * cm[2] + cm[4],
                    tm[4] * cm[1] + tm[5] * cm[3] + cm[5],
                    size,
                )
            )

    page = PdfReader(io.BytesIO(response.content)).pages[0]
    page.extract_text(visitor_text=visit)

    assert positions, "the watermark text is missing from the output"
    _, y, size = positions[0]
    assert abs(y - 841.89 / 2) < 1.0
    assert abs(size - 48) < 0.5


def test_watermark_shrinks_long_text_to_fit_the_page():
    """Long marks used to run past the page edge and get clipped by the viewer."""
    from app.tasks.pdf.annotate import _watermark_font_size

    size = _watermark_font_size("X" * 60, 200, 595.28, 841.89, 45)
    assert 6.0 <= size < 200


def test_watermark_color_palette_matches_frontend():
    from app.tasks.pdf.annotate import WATERMARK_COLORS

    assert WATERMARK_COLORS == {
        "red": "#DC2626",
        "green": "#16A34A",
        "blue": "#2563EB",
        "gray": "#808080",
        "black": "#111111",
    }


def _make_rgba_png_bytes(width: int = 40, height: int = 20) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    img = Image.new("RGBA", (width, height), (217, 107, 67, 180))
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_watermark_image_png_roundtrip_and_rotated_page(client):
    writer = PdfWriter()
    page = writer.add_blank_page(width=595.28, height=841.89)
    page.rotate(90)
    source = io.BytesIO()
    writer.write(source)

    response = client.post(
        "/api/watermark",
        files={
            "file": ("rotated.pdf", source.getvalue(), "application/pdf"),
            "image": ("logo.png", _make_rgba_png_bytes(), "image/png"),
        },
        data={
            "opacity": "0.35",
            "rotation": "45",
            "position": "bottom-right",
            "tile": "false",
            "layer": "over",
            "image_scale": "0.25",
        },
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    out_page = PdfReader(io.BytesIO(response.content)).pages[0]
    resources = out_page.get("/Resources", {})
    xobjects = resources.get("/XObject", {}) if hasattr(resources, "get") else {}
    assert len(xobjects) >= 1, "expected embedded watermark image XObject"


def test_watermark_oversized_image_is_downscaled_before_embedding(client):
    # A 4000x3000 upload must be downscaled to <=2000px per side before the RGBA
    # conversion/embed, bounding decode memory and output size. The embedded
    # XObject dimensions are the observable: pymupdf reports the stored raster.
    pytest.importorskip("pymupdf")
    import pymupdf
    from PIL import Image as PILImage

    writer = PdfWriter()
    writer.add_blank_page(width=595.28, height=841.89)
    source = io.BytesIO()
    writer.write(source)

    big = PILImage.new("RGBA", (4000, 3000), (255, 0, 0, 128))
    img_buf = io.BytesIO()
    big.save(img_buf, format="PNG")

    response = client.post(
        "/api/watermark",
        files={
            "file": ("plain.pdf", source.getvalue(), "application/pdf"),
            "image": ("huge-logo.png", img_buf.getvalue(), "image/png"),
        },
        data={"opacity": "0.5", "rotation": "0", "image_scale": "0.25"},
    )
    assert response.status_code == 200, response.text

    doc = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        dims = [(img[2], img[3]) for img in doc[0].get_images(full=True)]
    finally:
        doc.close()
    assert dims, "expected an embedded watermark image"
    assert all(w <= 2000 and h <= 2000 for w, h in dims), dims


def test_watermark_nine_point_placement(client):
    writer = PdfWriter()
    writer.add_blank_page(width=595.28, height=841.89)
    source = io.BytesIO()
    writer.write(source)
    pdf_bytes = source.getvalue()

    def _stamp_pos(position: str) -> tuple[float, float]:
        response = client.post(
            "/api/watermark",
            files={"file": ("a4.pdf", pdf_bytes, "application/pdf")},
            data={
                "text": "MARK",
                "rotation": "0",
                "font_size": "24",
                "opacity": "1",
                "position": position,
            },
        )
        assert response.status_code == 200, response.text
        coords = []

        def visit(text, cm, tm, font_dict, size):
            if text.strip():
                coords.append(
                    (
                        tm[4] * cm[0] + tm[5] * cm[2] + cm[4],
                        tm[4] * cm[1] + tm[5] * cm[3] + cm[5],
                    )
                )

        PdfReader(io.BytesIO(response.content)).pages[0].extract_text(visitor_text=visit)
        assert coords, f"missing text for position={position}"
        return coords[0]

    tl_x, tl_y = _stamp_pos("top-left")
    c_x, c_y = _stamp_pos("center")
    br_x, br_y = _stamp_pos("bottom-right")

    assert tl_x < c_x < br_x
    assert br_y < c_y < tl_y


def test_watermark_mosaic_tiling(client):
    writer = PdfWriter()
    writer.add_blank_page(width=595.28, height=841.89)
    source = io.BytesIO()
    writer.write(source)

    response = client.post(
        "/api/watermark",
        files={"file": ("a4.pdf", source.getvalue(), "application/pdf")},
        data={
            "text": "TILE",
            "rotation": "45",
            "font_size": "24",
            "opacity": "0.3",
            "tile": "true",
        },
    )
    assert response.status_code == 200, response.text
    extracted = PdfReader(io.BytesIO(response.content)).pages[0].extract_text()
    assert extracted.count("TILE") == 9


def test_watermark_layer_below_and_over(client):
    from reportlab.pdfgen import canvas

    source = io.BytesIO()
    c = canvas.Canvas(source, pagesize=(595.28, 841.89))
    c.drawString(100, 400, "ORIGINAL_BODY")
    c.save()
    pdf_bytes = source.getvalue()

    below_resp = client.post(
        "/api/watermark",
        files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
        data={"text": "WATERMARK_BELOW", "rotation": "0", "layer": "below"},
    )
    assert below_resp.status_code == 200, below_resp.text
    below_text = PdfReader(io.BytesIO(below_resp.content)).pages[0].extract_text()
    assert below_text.index("WATERMARK_BELOW") < below_text.index("ORIGINAL_BODY")

    over_resp = client.post(
        "/api/watermark",
        files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
        data={"text": "WATERMARK_OVER", "rotation": "0", "layer": "over"},
    )
    assert over_resp.status_code == 200, over_resp.text
    over_text = PdfReader(io.BytesIO(over_resp.content)).pages[0].extract_text()
    assert over_text.index("ORIGINAL_BODY") < over_text.index("WATERMARK_OVER")


def test_watermark_rotated_page_layer_below(client):
    from reportlab.pdfgen import canvas

    source = io.BytesIO()
    c = canvas.Canvas(source, pagesize=(595.28, 841.89))
    c.drawString(100, 400, "ORIGINAL_BODY")
    c.save()

    reader = PdfReader(io.BytesIO(source.getvalue()))
    writer = PdfWriter()
    page = reader.pages[0]
    page.rotate(90)
    writer.add_page(page)
    rotated_buf = io.BytesIO()
    writer.write(rotated_buf)
    rotated_bytes = rotated_buf.getvalue()

    below_resp = client.post(
        "/api/watermark",
        files={"file": ("rotated.pdf", rotated_bytes, "application/pdf")},
        data={"text": "WATERMARK_BELOW", "rotation": "0", "layer": "below"},
    )
    assert below_resp.status_code == 200, below_resp.text
    below_text = PdfReader(io.BytesIO(below_resp.content)).pages[0].extract_text()
    assert below_text.index("WATERMARK_BELOW") < below_text.index("ORIGINAL_BODY")

    over_resp = client.post(
        "/api/watermark",
        files={"file": ("rotated.pdf", rotated_bytes, "application/pdf")},
        data={"text": "WATERMARK_OVER", "rotation": "0", "layer": "over"},
    )
    assert over_resp.status_code == 200, over_resp.text
    over_text = PdfReader(io.BytesIO(over_resp.content)).pages[0].extract_text()
    assert over_text.index("ORIGINAL_BODY") < over_text.index("WATERMARK_OVER")


def test_watermark_image_exif_transpose(client):
    pytest.importorskip("pymupdf")
    import pymupdf
    from PIL import Image as PILImage

    writer = PdfWriter()
    writer.add_blank_page(width=595.28, height=841.89)
    source = io.BytesIO()
    writer.write(source)

    # 120x60 JPEG with EXIF Orientation=6 (90° CW) must embed as 60x120.
    raw = PILImage.new("RGB", (120, 60), (40, 120, 200))
    exif = raw.getexif()
    exif[274] = 6
    jpg_buf = io.BytesIO()
    raw.save(jpg_buf, format="JPEG", exif=exif.tobytes())

    response = client.post(
        "/api/watermark",
        files={
            "file": ("plain.pdf", source.getvalue(), "application/pdf"),
            "image": ("phone-logo.jpg", jpg_buf.getvalue(), "image/jpeg"),
        },
        data={"opacity": "0.5", "rotation": "0", "image_scale": "0.25"},
    )
    assert response.status_code == 200, response.text

    doc = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        dims = [(img[2], img[3]) for img in doc[0].get_images(full=True)]
    finally:
        doc.close()
    assert dims, "expected an embedded watermark image"
    assert (60, 120) in dims, f"expected EXIF-transposed (60, 120), got {dims}"


@pytest.mark.parametrize(
    "data",
    [
        {},
        {"text": "   "},
        {"text": "MARK", "position": "diagonal-weird"},
        {"text": "MARK", "layer": "middle"},
        {"text": "MARK", "color": "neon"},
        {"text": "MARK", "font_size": "8"},
    ],
)
def test_watermark_invalid_parameters_return_400(client, data):
    response = client.post("/api/watermark", files=_pdf_file(), data=data)
    assert response.status_code == 400, response.text


@pytest.mark.parametrize("bad_scale", ["0.01", "1.5"])
def test_watermark_invalid_image_scale_returns_400(client, bad_scale):
    response = client.post(
        "/api/watermark",
        files={
            **_pdf_file(),
            "image": ("logo.png", _make_rgba_png_bytes(), "image/png"),
        },
        data={"image_scale": bad_scale},
    )
    assert response.status_code == 400, response.text


def test_watermark_mode_scoped_validation_and_image_precedence(client):
    # Image mode ignores irrelevant text-only fields (color, font_size) and
    # takes precedence over text when both are provided.
    img_resp = client.post(
        "/api/watermark",
        files={
            **_pdf_file(),
            "image": ("logo.png", _make_rgba_png_bytes(), "image/png"),
        },
        data={"text": "IGNORED_TEXT", "color": "not-a-color", "font_size": "1"},
    )
    assert img_resp.status_code == 200, img_resp.text
    out_page = PdfReader(io.BytesIO(img_resp.content)).pages[0]
    assert "IGNORED_TEXT" not in (out_page.extract_text() or "")
    resources = out_page.get("/Resources", {})
    xobjects = resources.get("/XObject", {}) if hasattr(resources, "get") else {}
    assert len(xobjects) >= 1

    # Text mode ignores irrelevant image-only fields (image_scale).
    txt_resp = client.post(
        "/api/watermark",
        files=_pdf_file(),
        data={"text": "ONLY_TEXT", "image_scale": "99"},
    )
    assert txt_resp.status_code == 200, txt_resp.text
    assert "ONLY_TEXT" in (PdfReader(io.BytesIO(txt_resp.content)).pages[0].extract_text() or "")


def test_watermark_invalid_image_extension_returns_400(client):
    response = client.post(
        "/api/watermark",
        files={
            **_pdf_file(),
            "image": ("logo.txt", b"not an image", "text/plain"),
        },
        data={"layer": "over"},
    )
    assert response.status_code == 400, response.text


def test_add_page_numbers_roundtrip(client):
    response = client.post(
        "/api/add-page-numbers", files=_pdf_file(), data={"position": "bottom-right"}
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert "numbered_doc" in response.headers.get("content-disposition", "")
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 1


def test_add_page_numbers_default_backward_compatibility(client):
    response = client.post(
        "/api/add-page-numbers", files=_pdf_file(pages=3), data={"position": "bottom-center"}
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 3
    assert "Page 1 of 3" in (reader.pages[0].extract_text() or "")
    assert "Page 2 of 3" in (reader.pages[1].extract_text() or "")
    assert "Page 3 of 3" in (reader.pages[2].extract_text() or "")


def test_add_page_numbers_skip_first(client):
    response = client.post(
        "/api/add-page-numbers",
        files=_pdf_file(pages=3),
        data={"position": "bottom-center", "skip_first": "1"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert (reader.pages[0].extract_text() or "").strip() == ""
    assert "Page 1 of 2" in (reader.pages[1].extract_text() or "")
    assert "Page 2 of 2" in (reader.pages[2].extract_text() or "")


def test_add_page_numbers_custom_pages_start_and_template(client):
    response = client.post(
        "/api/add-page-numbers",
        files=_pdf_file(pages=5),
        data={
            "position": "bottom-right",
            "pages": "1-4",
            "skip_first": "1",
            "start_number": "5",
            "format_template": "{n} / {total}",
        },
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert (reader.pages[0].extract_text() or "").strip() == ""
    assert "5 / 7" in (reader.pages[1].extract_text() or "")
    assert "6 / 7" in (reader.pages[2].extract_text() or "")
    assert "7 / 7" in (reader.pages[3].extract_text() or "")
    assert (reader.pages[4].extract_text() or "").strip() == ""


def test_add_page_numbers_template_ignores_unknown_braces(client):
    response = client.post(
        "/api/add-page-numbers",
        files=_pdf_file(pages=2),
        data={"format_template": "Sec {unknown} { {n} of {total}"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert "Sec {unknown} { 1 of 2" in (reader.pages[0].extract_text() or "")
    assert "Sec {unknown} { 2 of 2" in (reader.pages[1].extract_text() or "")


def test_add_page_numbers_custom_style_and_position(client):
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)

    response = client.post(
        "/api/add-page-numbers",
        files={"file": ("letter.pdf", buf.getvalue(), "application/pdf")},
        data={
            "position": "top-left",
            "font_name": "Courier",
            "font_size": "14",
            "color": "dark-blue",
            "margin": "54",
            "format_template": "Page {n}",
        },
    )
    assert response.status_code == 200

    positions = []

    def visit(text, cm, tm, font_dict, size):
        if text.strip():
            positions.append(
                (
                    tm[4] * cm[0] + tm[5] * cm[2] + cm[4],
                    tm[4] * cm[1] + tm[5] * cm[3] + cm[5],
                    size,
                )
            )

    page = PdfReader(io.BytesIO(response.content)).pages[0]
    page.extract_text(visitor_text=visit)
    assert positions
    x, y, size = positions[0]
    assert abs(x - 54.0) < 1.5
    assert abs(y - (792.0 - 54.0)) < 1.5
    assert abs(size - 14.0) < 0.5


def test_add_page_numbers_invalid_params_return_400(client):
    invalid_cases = [
        {"position": "middle-center"},
        {"page_mode": "booklet"},
        {"skip_first": "-1"},
        {"start_number": "0"},
        {"font_name": "ComicSans"},
        {"font_size": "4"},
        {"font_size": "100"},
        {"color": "neon-pink"},
        {"margin": "2"},
        {"margin": "200"},
        {"margin": "nan"},
        {"format_template": "   "},
        {"format_template": "X" * 81},
        {"pages": "99"},
        {"skip_first": "2"},  # skips all pages on a 2-page PDF
        {"pages": "1", "skip_first": "1"},  # skip_first skips the only selected page
    ]
    for data in invalid_cases:
        response = client.post("/api/add-page-numbers", files=_pdf_file(pages=2), data=data)
        assert response.status_code == 400, f"Expected 400 for {data}, got {response.status_code}"


def test_resolve_page_number_position_facing_and_single():
    from app.tasks.pdf.annotate import resolve_page_number_position

    assert resolve_page_number_position("bottom-right", 1, "single") == "bottom-right"
    assert resolve_page_number_position("bottom-right", 2, "single") == "bottom-right"
    assert resolve_page_number_position("bottom-right", 1, "facing") == "bottom-right"
    assert resolve_page_number_position("bottom-right", 2, "facing") == "bottom-left"
    assert resolve_page_number_position("bottom-left", 2, "facing") == "bottom-right"
    assert resolve_page_number_position("top-right", 4, "facing") == "top-left"
    assert resolve_page_number_position("top-left", 4, "facing") == "top-right"
    assert resolve_page_number_position("bottom-center", 2, "facing") == "bottom-center"
    assert resolve_page_number_position("top-center", 2, "facing") == "top-center"


def test_add_page_numbers_facing_with_skip_cover_mirrors_even_document_pages(client):
    writer = PdfWriter()
    for _ in range(3):
        writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)

    response = client.post(
        "/api/add-page-numbers",
        files={"file": ("report.pdf", buf.getvalue(), "application/pdf")},
        data={
            "position": "bottom-right",
            "page_mode": "facing",
            "skip_first": "1",
            "margin": "36",
            "format_template": "Page {n} of {total}",
        },
    )
    assert response.status_code == 200

    reader = PdfReader(io.BytesIO(response.content))
    assert (reader.pages[0].extract_text() or "").strip() == ""

    def _x_positions(page):
        xs = []

        def visit(text, cm, tm, font_dict, size):
            if text.strip():
                xs.append(tm[4] * cm[0] + tm[5] * cm[2] + cm[4])

        page.extract_text(visitor_text=visit)
        return xs

    # Page 2 is an even document page (index 1 -> 1-based page 2): mirrored to bottom-left.
    assert "Page 1 of 2" in (reader.pages[1].extract_text() or "")
    p2_xs = _x_positions(reader.pages[1])
    assert p2_xs and p2_xs[0] < 100.0

    # Page 3 is an odd document page (index 2 -> 1-based page 3): stays on bottom-right.
    assert "Page 2 of 2" in (reader.pages[2].extract_text() or "")
    p3_xs = _x_positions(reader.pages[2])
    assert p3_xs and p3_xs[0] > 450.0


def test_add_page_numbers_encrypted_pdf_rejected(client):
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("secret")
    buf = io.BytesIO()
    writer.write(buf)

    response = client.post(
        "/api/add-page-numbers",
        files={"file": ("locked.pdf", buf.getvalue(), "application/pdf")},
        data={"position": "bottom-center"},
    )
    # Shared encrypted gate: 422 + ENCRYPTED_PDF code (UI branches on the code).
    assert response.status_code == 422
    assert response.json()["code"] == "ENCRYPTED_PDF"


def test_add_page_numbers_rotated_and_cropped_page(client):
    from pypdf.generic import RectangleObject

    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    # Offset /CropBox (400x600) with /Rotate 90 -> displayed size is 600x400.
    page.cropbox = RectangleObject((50, 40, 450, 640))
    page.rotate(90)
    buf = io.BytesIO()
    writer.write(buf)

    response = client.post(
        "/api/add-page-numbers",
        files={"file": ("rotated_cropped.pdf", buf.getvalue(), "application/pdf")},
        data={"position": "bottom-center", "margin": "36", "format_template": "{n}"},
    )
    assert response.status_code == 200

    positions = []

    def visit(text, cm, tm, font_dict, size):
        if text.strip():
            positions.append(
                (
                    tm[4] * cm[0] + tm[5] * cm[2] + cm[4],
                    tm[4] * cm[1] + tm[5] * cm[3] + cm[5],
                )
            )

    out_page = PdfReader(io.BytesIO(response.content)).pages[0]
    out_page.extract_text(visitor_text=visit)
    assert positions, "page number text missing on rotated cropped page"
    x, y = positions[0]
    # Unrotated cropbox is [50..450] x [40..640]. With /Rotate 90 CW, display bottom-center
    # (disp_x=300, disp_y=36) maps to unrotated x = 50 + (400 - 36) = 414, y = 40 + 300 = 340.
    assert abs(x - 414.0) < 5.0
    assert abs(y - 340.0) < 10.0


def test_watermark_caches_overlay_on_uniform_multipage_pdf(client, monkeypatch):
    from app.tasks.pdf import annotate

    calls = []
    orig = annotate.create_watermark_pdf

    def spy(*args, **kwargs):
        calls.append(args[2] if len(args) > 2 else kwargs.get("page_size"))
        return orig(*args, **kwargs)

    monkeypatch.setattr(annotate, "create_watermark_pdf", spy)

    response = client.post(
        "/api/watermark",
        files=_pdf_file(pages=5),
        data={"text": "DRAFT", "color": "gray", "opacity": "0.5", "rotation": "0"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 5
    for page in reader.pages:
        assert "DRAFT" in (page.extract_text() or "")
    assert len(calls) == 1


def test_watermark_caches_overlay_per_unique_size_and_rotation(client, monkeypatch):
    from app.tasks.pdf import annotate

    writer = PdfWriter()
    writer.add_blank_page(width=595.28, height=841.89)  # disp (595.28, 841.89)
    writer.add_blank_page(width=612.0, height=792.0)  # disp (612.0, 792.0)
    writer.add_blank_page(width=595.28, height=841.89)  # cache hit
    p_rot1 = writer.add_blank_page(width=595.28, height=841.89)
    p_rot1.rotate(90)  # disp (841.89, 595.28)
    p_rot2 = writer.add_blank_page(width=595.28, height=841.89)
    p_rot2.rotate(90)  # cache hit
    source = io.BytesIO()
    writer.write(source)

    calls = []
    orig = annotate.create_watermark_pdf

    def spy(*args, **kwargs):
        calls.append(args[2] if len(args) > 2 else kwargs.get("page_size"))
        return orig(*args, **kwargs)

    monkeypatch.setattr(annotate, "create_watermark_pdf", spy)

    response = client.post(
        "/api/watermark",
        files={"file": ("mixed.pdf", source.getvalue(), "application/pdf")},
        data={"text": "CONFIDENTIAL", "rotation": "0", "opacity": "1"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 5
    for page in reader.pages:
        assert "CONFIDENTIAL" in (page.extract_text() or "")
    assert len(calls) == 3


def test_add_page_numbers_batches_in_memory_without_temp_files(client, monkeypatch):
    from reportlab.pdfgen import canvas as rl_canvas

    from app.tasks.pdf import annotate

    canvas_targets = []
    orig_canvas = rl_canvas.Canvas

    def spy_canvas(filename, *args, **kwargs):
        canvas_targets.append(filename)
        return orig_canvas(filename, *args, **kwargs)

    helper_calls = 0

    def spy_helper(*args, **kwargs):
        nonlocal helper_calls
        helper_calls += 1
        raise AssertionError(
            "add_page_numbers_task should not call create_page_number_pdf per page"
        )

    monkeypatch.setattr(rl_canvas, "Canvas", spy_canvas)
    monkeypatch.setattr(annotate, "create_page_number_pdf", spy_helper)

    response = client.post(
        "/api/add-page-numbers",
        files=_pdf_file(pages=5),
        data={"position": "bottom-center"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 5
    for idx, page in enumerate(reader.pages):
        assert f"Page {idx + 1} of 5" in (page.extract_text() or "")
    assert helper_calls == 0
    assert len(canvas_targets) == 1
    assert isinstance(canvas_targets[0], io.BytesIO)


def test_add_page_numbers_mixed_page_sizes(client, monkeypatch):
    from reportlab.pdfgen import canvas as rl_canvas

    sizes = [(595.28, 841.89), (612.0, 792.0), (841.89, 595.28)]
    writer = PdfWriter()
    for w, h in sizes:
        writer.add_blank_page(width=w, height=h)
    source = io.BytesIO()
    writer.write(source)

    canvas_targets = []
    orig_canvas = rl_canvas.Canvas

    def spy_canvas(filename, *args, **kwargs):
        canvas_targets.append(filename)
        return orig_canvas(filename, *args, **kwargs)

    monkeypatch.setattr(rl_canvas, "Canvas", spy_canvas)

    response = client.post(
        "/api/add-page-numbers",
        files={"file": ("mixed.pdf", source.getvalue(), "application/pdf")},
        data={"position": "top-left"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == len(sizes)
    for idx, (page, (w, h)) in enumerate(zip(reader.pages, sizes)):
        assert abs(float(page.mediabox.width) - w) < 0.01
        assert abs(float(page.mediabox.height) - h) < 0.01
        assert f"Page {idx + 1} of {len(sizes)}" in (page.extract_text() or "")
    assert len(canvas_targets) == 1
    assert isinstance(canvas_targets[0], io.BytesIO)


def test_image_invalid_extension(client):
    files = {"file": ("test.pdf", b"%PDF-1.4 dummy", "application/pdf")}
    response = client.post("/api/image/compress", files=files, data={"quality": "75"})
    assert response.status_code == 400
    assert (
        response.json()["detail"]
        == "Only JPG, JPEG, PNG, WEBP, HEIC, HEIF, AVIF, and GIF image files are supported."
    )


def _image_file(name: str = "photo.jpg"):
    return {"file": (name, _make_image_bytes("JPEG"), "image/jpeg")}


def test_compress_image_roundtrip(client):
    response = client.post("/api/image/compress", files=_image_file(), data={"quality": "80"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    assert "compressed_photo" in response.headers.get("content-disposition", "")
    Image.open(io.BytesIO(response.content)).verify()


def test_compress_image_bad_quality(client):
    response = client.post("/api/image/compress", files=_image_file(), data={"quality": "150"})
    assert response.status_code == 400


def _palette_png_bytes() -> bytes:
    """A palette PNG like an optimised screenshot: the case that used to grow on compress."""
    img = Image.new("RGB", (240, 160), "white")
    for i in range(40):
        x = (i * 37) % 200
        y = (i * 23) % 120
        img.paste((31, 41, 55), (x, y, x + 30, y + 20))
    buf = io.BytesIO()
    img.convert("P", palette=Image.Palette.ADAPTIVE, colors=16).save(buf, "PNG", optimize=True)
    return buf.getvalue()


def test_compress_image_never_returns_a_larger_png(client):
    original = _palette_png_bytes()
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("shot.png", original, "image/png")},
        data={"quality": "40"},
    )
    assert response.status_code == 200
    assert len(response.content) <= len(original)
    # Nothing left to gain: the original comes back and the UI is told so, instead of a file
    # that is bigger than the upload.
    assert response.headers["x-job-code"] == "IMAGE_ALREADY_OPTIMIZED"
    assert response.headers["x-compressed-bytes"] == str(len(original))


def test_compress_image_png_keeps_palette_mode(client):
    img = Image.new("RGB", (600, 400))
    px = img.load()
    for y in range(400):
        for x in range(600):
            px[x, y] = ((x * 255) // 600, (y * 255) // 400, (x * y * 255) // 240000)
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    original = buf.getvalue()

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("photo.png", original, "image/png")},
        data={"quality": "40"},
    )
    assert response.status_code == 200
    assert len(response.content) < len(original)
    with Image.open(io.BytesIO(response.content)) as result:
        # Quantising to a palette and then expanding back to RGBA is what made the old output
        # several times larger than the upload.
        assert result.mode == "P"


def test_compress_image_jpeg_above_source_quality_returns_original(client):
    noise = Image.effect_noise((96, 96), 80).convert("RGB")
    buf = io.BytesIO()
    noise.save(buf, "JPEG", quality=10)
    original = buf.getvalue()

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("small.jpg", original, "image/jpeg")},
        data={"quality": "100"},
    )
    assert response.status_code == 200
    assert response.content == original
    assert response.headers["x-job-code"] == "IMAGE_ALREADY_OPTIMIZED"


def test_compress_image_grayscale_alpha_png(client):
    # LA has no direct palette path: quantize() raises "image has wrong mode" unless the task
    # widens it first. This used to be an unhandled 500.
    img = Image.new("LA", (64, 64), (128, 200))
    buf = io.BytesIO()
    img.save(buf, "PNG")

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("alpha.png", buf.getvalue(), "image/png")},
        data={"quality": "40"},
    )
    assert response.status_code == 200
    Image.open(io.BytesIO(response.content)).verify()


def test_compress_image_downscales_oversized_photo(client):
    # A 48 MP phone photo is wider than the normal working size; compression should still work
    # and clamp the output instead of refusing the upload.
    img = Image.new("RGB", (8500, 100), "white")
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=60)

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("48mp.jpg", buf.getvalue(), "image/jpeg")},
        data={"quality": "40"},
    )
    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as result:
        assert max(result.size) <= 8000


def test_compress_image_rejects_beyond_the_compress_cap(client):
    img = Image.new("RGB", (12500, 100), "white")
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=60)

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("huge.jpg", buf.getvalue(), "image/jpeg")},
        data={"quality": "40"},
    )
    assert response.status_code == 400
    assert "12000" in response.json()["detail"]


def test_resize_image_roundtrip(client):
    response = client.post(
        "/api/image/resize",
        files=_image_file(),
        data={"width": "50", "height": "40", "maintain_aspect": "false"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    img = Image.open(io.BytesIO(response.content))
    assert img.size == (50, 40)


def test_resize_image_missing_dims(client):
    response = client.post("/api/image/resize", files=_image_file(), data={})
    assert response.status_code == 400


def test_resize_image_do_not_enlarge_returns_original_with_notice(client):
    img = Image.new("RGB", (100, 80), "blue")
    buf = io.BytesIO()
    img.save(buf, "PNG")
    original = buf.getvalue()

    response = client.post(
        "/api/v1/image/resize",
        files={"file": ("small.png", original, "image/png")},
        data={
            "width": "400",
            "height": "320",
            "maintain_aspect": "true",
            "do_not_enlarge": "true",
        },
    )
    assert response.status_code == 200
    assert response.headers["x-job-code"] == "IMAGE_ALREADY_SMALLER"
    assert "already smaller" in response.headers["x-job-notice"].lower()
    assert response.content == original
    assert Image.open(io.BytesIO(response.content)).size == (100, 80)


def test_resize_image_do_not_enlarge_unlocked_clamps_and_skips_when_neither_shrinks(client):
    img = Image.new("RGB", (100, 80), "green")
    buf = io.BytesIO()
    img.save(buf, "PNG")
    original = buf.getvalue()

    # Width exceeds original, height shrinks -> clamp width to 100, shrink height to 40, no notice.
    clamped = client.post(
        "/api/v1/image/resize",
        files={"file": ("small.png", original, "image/png")},
        data={
            "width": "200",
            "height": "40",
            "maintain_aspect": "false",
            "do_not_enlarge": "true",
        },
    )
    assert clamped.status_code == 200
    assert "x-job-code" not in clamped.headers
    assert Image.open(io.BytesIO(clamped.content)).size == (100, 40)

    # Both axes >= original -> neither axis shrinks -> return original with notice.
    passthrough = client.post(
        "/api/v1/image/resize",
        files={"file": ("small.png", original, "image/png")},
        data={
            "width": "200",
            "height": "160",
            "maintain_aspect": "false",
            "do_not_enlarge": "true",
        },
    )
    assert passthrough.status_code == 200
    assert passthrough.headers["x-job-code"] == "IMAGE_ALREADY_SMALLER"
    assert passthrough.content == original


def test_resize_image_do_not_enlarge_respects_exif_orientation(client):
    # Stored as 120x60 landscape with EXIF orientation 6 (90° CW -> oriented 60x120 portrait).
    img = Image.new("RGB", (120, 60), "red")
    exif = img.getexif()
    exif[274] = 6  # Orientation = Rotate 90 CW
    buf = io.BytesIO()
    img.save(buf, "JPEG", exif=exif)
    original = buf.getvalue()

    # Target width 80 exceeds oriented width (60), so single-axis resize would enlarge -> passthrough.
    response = client.post(
        "/api/v1/image/resize",
        files={"file": ("portrait.jpg", original, "image/jpeg")},
        data={"width": "80", "maintain_aspect": "true", "do_not_enlarge": "true"},
    )
    assert response.status_code == 200
    assert response.headers["x-job-code"] == "IMAGE_ALREADY_SMALLER"
    assert response.content == original


def test_resize_image_percentage_upscaling(client):
    img = Image.new("RGB", (100, 50), "purple")
    buf = io.BytesIO()
    img.save(buf, "PNG")
    original = buf.getvalue()

    # Without the guard, percentage mode upscales freely.
    response = client.post(
        "/api/v1/image/resize",
        files={"file": ("small.png", original, "image/png")},
        data={"percentage": "200"},
    )
    assert response.status_code == 200
    assert "x-job-code" not in response.headers
    assert Image.open(io.BytesIO(response.content)).size == (200, 100)

    # With do_not_enlarge, percentage > 100 returns the original with the notice instead of
    # silently ignoring the guard (the pre-fix behavior enshrined here).
    guarded = client.post(
        "/api/v1/image/resize",
        files={"file": ("small.png", original, "image/png")},
        data={"percentage": "200", "do_not_enlarge": "true"},
    )
    assert guarded.status_code == 200
    assert guarded.headers["x-job-code"] == "IMAGE_ALREADY_SMALLER"
    assert guarded.content == original

    # The guard does not block shrinking percentages.
    shrunk = client.post(
        "/api/v1/image/resize",
        files={"file": ("small.png", original, "image/png")},
        data={"percentage": "50", "do_not_enlarge": "true"},
    )
    assert shrunk.status_code == 200
    assert "x-job-code" not in shrunk.headers
    assert Image.open(io.BytesIO(shrunk.content)).size == (50, 25)


def test_crop_image_roundtrip(client):
    response = client.post(
        "/api/image/crop",
        files=_image_file(),
        data={"x": "10", "y": "10", "width": "40", "height": "30"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    assert Image.open(io.BytesIO(response.content)).size == (40, 30)


def test_crop_image_bad_dims(client):
    response = client.post(
        "/api/image/crop",
        files=_image_file(),
        data={"x": "0", "y": "0", "width": "0", "height": "10"},
    )
    assert response.status_code == 400


def test_convert_image_roundtrip(client):
    response = client.post("/api/image/convert", files=_image_file(), data={"target_format": "png"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert response.headers.get("content-disposition", "").endswith('.png"')


def test_convert_image_bad_format(client):
    response = client.post("/api/image/convert", files=_image_file(), data={"target_format": "xyz"})
    assert response.status_code == 400


def test_rotate_image_roundtrip(client):
    response = client.post("/api/image/rotate", files=_image_file(), data={"angle": "90"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    assert "rotated_photo" in response.headers.get("content-disposition", "")


def test_rotate_image_bad_angle(client):
    response = client.post("/api/image/rotate", files=_image_file(), data={"angle": "200"})
    assert response.status_code == 400
    response_zero = client.post("/api/image/rotate", files=_image_file(), data={"angle": "0"})
    assert response_zero.status_code == 400


def test_watermark_image_roundtrip(client):
    response = client.post(
        "/api/image/watermark",
        files=_image_file(),
        data={"text": "CONFIDENTIAL", "color": "red", "opacity": "0.5", "position": "center"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    Image.open(io.BytesIO(response.content)).verify()


def test_watermark_image_tile_position(client):
    src_buf = io.BytesIO()
    Image.new("RGB", (320, 240), (255, 255, 255)).save(src_buf, format="PNG")
    response = client.post(
        "/api/image/watermark",
        files={"file": ("canvas.png", src_buf.getvalue(), "image/png")},
        data={"text": "DRAFT", "color": "black", "opacity": "0.8", "position": "tile"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    with Image.open(io.BytesIO(response.content)) as out_img:
        assert out_img.size == (320, 240)
        rgb = out_img.convert("RGB")
        # Tile placement starts at (0, 0) and steps across x and y, so both
        # the top-left and lower-right halves should contain non-white watermark pixels.
        pure_white = ((255, 255), (255, 255), (255, 255))
        assert rgb.crop((0, 0, 160, 120)).getextrema() != pure_white
        assert rgb.crop((160, 120, 320, 240)).getextrema() != pure_white


def test_watermark_image_empty_text(client):
    # `text` is optional since the logo-upload mode landed (either source may be sent), so an
    # empty text field reaches the handler and answers with its actionable 400, not FastAPI's 422.
    response = client.post("/api/image/watermark", files=_image_file(), data={"text": ""})
    assert response.status_code == 400


def test_merge_docx_roundtrip(client):
    files = [
        (
            "files",
            (
                "doc1.docx",
                _make_docx_bytes("one"),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ),
        ),
        (
            "files",
            (
                "doc2.docx",
                _make_docx_bytes("two"),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ),
        ),
    ]
    response = client.post("/api/office/merge-docx", files=files)
    assert response.status_code == 200
    assert response.headers["content-type"] == (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
    assert "merged_doc1" in response.headers.get("content-disposition", "")


def test_merge_docx_single_file_rejected(client):
    files = [
        (
            "files",
            (
                "doc1.docx",
                _make_docx_bytes("one"),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ),
        ),
    ]
    response = client.post("/api/office/merge-docx", files=files)
    assert response.status_code == 400


def test_merge_pptx_roundtrip(client):
    files = [
        (
            "files",
            (
                "slides1.pptx",
                _make_pptx_bytes("one"),
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ),
        ),
        (
            "files",
            (
                "slides2.pptx",
                _make_pptx_bytes("two"),
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ),
        ),
    ]
    response = client.post("/api/office/merge-pptx", files=files)
    assert response.status_code == 200
    assert response.headers["content-type"] == (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    )
    assert "merged_slides1" in response.headers.get("content-disposition", "")


def test_merge_pptx_single_file_rejected(client):
    files = [
        (
            "files",
            (
                "slides1.pptx",
                _make_pptx_bytes("one"),
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ),
        ),
    ]
    response = client.post("/api/office/merge-pptx", files=files)
    assert response.status_code == 400


def test_images_to_pdf_task_direct():
    """Direct unit check of the sync images-to-pdf function (no HTTP)."""
    import os
    import tempfile

    from app.tasks import images_to_pdf_task

    with tempfile.TemporaryDirectory() as tmp:
        p1 = os.path.join(tmp, "a.png")
        p2 = os.path.join(tmp, "b.jpg")
        with open(p1, "wb") as f:
            f.write(_make_image_bytes("PNG"))
        with open(p2, "wb") as f:
            f.write(_make_image_bytes("JPEG"))
        data, name = images_to_pdf_task([p1, p2], "original.png")
        assert data.startswith(b"%PDF")
        assert name == "compiled_original.pdf"
        assert not os.path.exists(p1) and not os.path.exists(p2)


@pytest.mark.parametrize(
    ("rotation", "use_cropbox", "expected"),
    [
        (0, False, (0.0, 0.0, 0.0, 600.0, 800.0)),
        (90, False, (90.0, 0.0, 0.0, 800.0, 600.0)),
        (180, False, (180.0, 0.0, 0.0, 600.0, 800.0)),
        (270, False, (270.0, 0.0, 0.0, 800.0, 600.0)),
        (0, True, (0.0, 50.0, 40.0, 400.0, 600.0)),
        (90, True, (90.0, 50.0, 40.0, 600.0, 400.0)),
        (180, True, (180.0, 50.0, 40.0, 400.0, 600.0)),
        (270, True, (270.0, 50.0, 40.0, 600.0, 400.0)),
    ],
)
def test_page_display_geometry(rotation, use_cropbox, expected):
    from pypdf.generic import RectangleObject

    from app.tasks.pdf.annotate import _page_display_geometry

    writer = PdfWriter()
    page = writer.add_blank_page(width=600, height=800)
    if use_cropbox:
        page.cropbox = RectangleObject((50, 40, 450, 640))
    if rotation:
        page.rotate(rotation)

    assert _page_display_geometry(page) == expected


@pytest.mark.parametrize(
    ("rotation", "translate_unrotated_origin", "expected_xy"),
    [
        (0, False, (100.0, 120.0)),
        (0, True, (150.0, 160.0)),
        (90, False, (330.0, 140.0)),
        (90, True, (330.0, 140.0)),
        (180, False, (350.0, 520.0)),
        (180, True, (350.0, 520.0)),
        (270, False, (170.0, 540.0)),
        (270, True, (170.0, 540.0)),
    ],
)
def test_merge_display_overlay_rotations_and_crop_origin(
    rotation, translate_unrotated_origin, expected_xy
):
    from pypdf.generic import RectangleObject
    from reportlab.pdfgen import canvas

    from app.tasks.pdf.annotate import _merge_display_overlay, _page_display_geometry

    writer = PdfWriter()
    page = writer.add_blank_page(width=600, height=800)
    page.cropbox = RectangleObject((50, 40, 450, 640))
    if rotation:
        page.rotate(rotation)

    rot_norm, x0, y0, disp_w, disp_h = _page_display_geometry(page)

    overlay_buf = io.BytesIO()
    c = canvas.Canvas(overlay_buf, pagesize=(disp_w, disp_h))
    c.drawString(100.0, 120.0, "MARK")
    c.save()
    overlay_buf.seek(0)
    overlay_page = PdfReader(overlay_buf).pages[0]

    _merge_display_overlay(
        page,
        overlay_page,
        rot_norm,
        x0,
        y0,
        disp_w,
        disp_h,
        translate_unrotated_origin=translate_unrotated_origin,
    )

    out_buf = io.BytesIO()
    writer.write(out_buf)
    out_buf.seek(0)

    positions = []

    def visit(text, cm, tm, font_dict, size):
        if "MARK" in text:
            positions.append(
                (
                    tm[4] * cm[0] + tm[5] * cm[2] + cm[4],
                    tm[4] * cm[1] + tm[5] * cm[3] + cm[5],
                )
            )

    PdfReader(out_buf).pages[0].extract_text(visitor_text=visit)
    assert positions, "merged overlay text missing"
    x, y = positions[0]
    assert abs(x - expected_xy[0]) < 1.0
    assert abs(y - expected_xy[1]) < 1.0


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
@pytest.mark.parametrize("over", [False, True])
def test_merge_display_overlay_layer_order(rotation, over):
    from reportlab.pdfgen import canvas

    from app.tasks.pdf.annotate import _merge_display_overlay, _page_display_geometry

    base_buf = io.BytesIO()
    base_canvas = canvas.Canvas(base_buf, pagesize=(500, 700))
    base_canvas.drawString(100, 350, "BASE_LAYER")
    base_canvas.save()
    base_buf.seek(0)

    writer = PdfWriter()
    out_page = writer.add_page(PdfReader(base_buf).pages[0])
    if rotation:
        out_page.rotate(rotation)

    rot_norm, x0, y0, disp_w, disp_h = _page_display_geometry(out_page)

    overlay_buf = io.BytesIO()
    overlay_canvas = canvas.Canvas(overlay_buf, pagesize=(disp_w, disp_h))
    overlay_canvas.drawString(100, 120, "OVERLAY_LAYER")
    overlay_canvas.save()
    overlay_buf.seek(0)
    overlay_page = PdfReader(overlay_buf).pages[0]

    _merge_display_overlay(
        out_page,
        overlay_page,
        rot_norm,
        x0,
        y0,
        disp_w,
        disp_h,
        over=over,
    )

    out_buf = io.BytesIO()
    writer.write(out_buf)
    out_buf.seek(0)
    text = PdfReader(out_buf).pages[0].extract_text()
    if over:
        assert text.index("BASE_LAYER") < text.index("OVERLAY_LAYER")
    else:
        assert text.index("OVERLAY_LAYER") < text.index("BASE_LAYER")
