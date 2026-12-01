"""Regressions for the 2026-11-29 adversarial QA findings.

One rule throughout: malformed, corrupt, encrypted or out-of-range input answers 400/422 with
an actionable detail instead of escaping as a generic 500 or silently producing output.
"""

import io

import pytest
from pypdf import PdfWriter


def _pdf_bytes() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _encrypted_pdf_bytes() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("secret")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _png_bytes() -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (40, 20), "red").save(buf, "PNG")
    return buf.getvalue()


def _docx_bytes() -> bytes:
    from docx import Document

    doc = Document()
    doc.add_paragraph("hello")
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _pptx_bytes() -> bytes:
    from pptx import Presentation

    prs = Presentation()
    prs.slides.add_slide(prs.slide_layouts[6])
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


def _pdf_file(name="doc.pdf", data=None):
    return {"file": (name, data or _pdf_bytes(), "application/pdf")}


def _bad_image_file(name="fake.png"):
    return {"file": (name, b"NOT AN IMAGE", "image/png")}


@pytest.mark.parametrize(
    "path,data",
    [
        ("/api/v1/image/compress", {"quality": "75"}),
        ("/api/v1/image/resize", {"width": "20"}),
        ("/api/v1/image/crop", {"x": "0", "y": "0", "width": "10", "height": "10"}),
        ("/api/v1/image/convert", {"target_format": "png"}),
        ("/api/v1/image/rotate", {"angle": "90"}),
        ("/api/v1/image/watermark", {"text": "QA"}),
    ],
)
def test_invalid_image_bytes_are_refused(client, path, data):
    response = client.post(path, files=_bad_image_file(), data=data)
    assert response.status_code == 400
    assert "could not be read" in response.json()["detail"]


def test_invalid_image_bytes_in_images_to_pdf(client):
    response = client.post(
        "/api/v1/images-to-pdf",
        files=[("files", ("fake.png", b"NOT AN IMAGE", "image/png"))],
    )
    assert response.status_code == 400
    assert "could not be read" in response.json()["detail"]


@pytest.mark.parametrize(
    "path,file",
    [
        ("/api/v1/docx-to-pdf", ("bad.docx", b"plain text", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
        ("/api/v1/office/docx-to-images", ("bad.docx", b"plain text", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
        ("/api/v1/office/pptx-to-pdf", ("bad.pptx", b"plain text", "application/vnd.openxmlformats-officedocument.presentationml.presentation")),
    ],
)
def test_invalid_office_package_is_refused(client, path, file):
    response = client.post(path, files={"file": file})
    assert response.status_code == 400
    assert "not a valid" in response.json()["detail"]


def test_invalid_docx_in_merge_is_refused(client):
    good = ("sample.docx", _docx_bytes(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    bad = ("bad.docx", b"plain text", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    response = client.post("/api/v1/office/merge-docx", files=[("files", good), ("files", bad)])
    assert response.status_code == 400


@pytest.mark.parametrize(
    "path,data",
    [
        ("/api/v1/split", {"mode": "custom", "pages_spec": "1"}),
        ("/api/v1/pdf-to-images", {"format": "png", "dpi": "72"}),
        ("/api/v1/pdf-to-docx", {}),
    ],
)
def test_encrypted_pdf_gets_actionable_422(client, path, data):
    response = client.post(path, files=_pdf_file(data=_encrypted_pdf_bytes()), data=data)
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "ENCRYPTED_PDF"
    assert "Unlock this PDF" in body["detail"]


@pytest.mark.parametrize(
    "path,data",
    [
        ("/api/v1/image/resize", {"width": "-10"}),
        ("/api/v1/image/resize", {"percentage": "100000"}),
        ("/api/v1/image/crop", {"x": "30", "y": "0", "width": "20", "height": "10"}),
        ("/api/v1/image/watermark", {"text": "QA", "opacity": "-1"}),
        ("/api/v1/image/watermark", {"text": "QA", "color": "chartreuse"}),
    ],
)
def test_bad_image_options_are_refused(client, path, data):
    response = client.post(
        path,
        files={"file": ("sample.png", _png_bytes(), "image/png")},
        data=data,
    )
    assert response.status_code == 400


@pytest.mark.parametrize(
    "path,data",
    [
        ("/api/v1/compress", {"quality": "ultra"}),
        ("/api/v1/add-page-numbers", {"position": "nowhere"}),
        ("/api/v1/watermark", {"text": "QA", "opacity": "2"}),
        ("/api/v1/watermark", {"text": "QA", "color": "chartreuse"}),
        ("/api/v1/watermark", {"text": "   "}),
    ],
)
def test_bad_pdf_options_are_refused(client, path, data):
    response = client.post(path, files=_pdf_file(), data=data)
    assert response.status_code == 400


@pytest.mark.parametrize("spec", ["١", "１", "+1", "1_0"])
def test_page_parser_rejects_non_ascii_integer_syntax(client, spec):
    response = client.post(
        "/api/v1/split",
        files=_pdf_file(),
        data={"mode": "custom", "pages_spec": spec},
    )
    assert response.status_code == 400


def test_single_very_long_markdown_line_is_refused(client):
    response = client.post(
        "/api/v1/markdown-to-pdf",
        data={"content": "# QA\n" + ("A" * 100_001), "page_size": "A4"},
    )
    assert response.status_code == 400
    assert "single line" in response.json()["detail"]


def test_non_ascii_download_name_uses_rfc5987(client):
    response = client.post(
        "/api/v1/split",
        files=_pdf_file(name="spécial.pdf"),
        data={"mode": "all"},
    )
    assert response.status_code == 200
    disposition = response.headers["content-disposition"]
    assert "filename*=UTF-8''" in disposition
    assert "filename=" in disposition
