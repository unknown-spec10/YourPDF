from __future__ import annotations

import io
import zipfile

import pymupdf
import pytest
from PIL import Image as PILImage
from pypdf import PdfReader, PdfWriter
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas
from reportlab.platypus import Table, TableStyle

from app.errors import InvalidRequest
from app.tasks.pdf.markdown import pdf_to_markdown_task, warnings


def _write(path, draw) -> str:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    draw(c)
    c.save()
    path.write_bytes(buffer.getvalue())
    return str(path)


def _image_bytes() -> io.BytesIO:
    image = PILImage.new("RGB", (48, 48), (200, 30, 30))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    buffer.seek(0)
    return buffer


def _text_pdf(path) -> str:
    def draw(c):
        c.setFont("Helvetica-Bold", 22)
        c.drawString(72, 720, "Big Heading")
        c.setFont("Helvetica", 12)
        c.drawString(72, 690, "Body text at twelve point.")
        c.drawString(72, 650, "- first bullet")
        c.drawString(72, 630, "- second bullet")
        c.drawString(72, 610, "1. first numbered")

    return _write(path, draw)


def _inline_pdf(path) -> str:
    def draw(c):
        c.setFont("Helvetica", 12)
        c.drawString(72, 720, "This is ")
        c.setFont("Helvetica-Bold", 12)
        c.drawString(112, 720, "bold")
        c.setFont("Helvetica", 12)
        c.drawString(140, 720, " and ")
        c.setFont("Helvetica-Oblique", 12)
        c.drawString(174, 720, "italic")
        c.drawString(205, 720, ".")

    return _write(path, draw)


def _table_image_pdf(path) -> str:
    def draw(c):
        c.drawImage(ImageReader(_image_bytes()), 72, 700, 48, 48)
        table = Table([["Name", "Value"], ["A|B", "Line1\nLine2"]], colWidths=[100, 100])
        table.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 1, colors.black)]))
        table.wrapOn(c, 200, 100)
        table.drawOn(c, 72, 500)

    return _write(path, draw)


def _scanned_pdf(path) -> str:
    def draw(c):
        c.drawImage(ImageReader(_image_bytes()), 72, 400, 300, 300)

    return _write(path, draw)


def _pages_pdf(path, pages: tuple[str, ...]) -> str:
    def draw(c):
        c.setFont("Helvetica", 12)
        for index, text in enumerate(pages):
            if index:
                c.showPage()
            c.drawString(72, 720, text)

    return _write(path, draw)


def _vector_bullet_pdf(path) -> str:
    def draw(c):
        c.setFillColor(colors.black)
        c.setFont("Helvetica", 11)
        for y, text in (
            (700, "Vector bullet one"),
            (670, "Vector bullet two"),
        ):
            c.circle(72, y, 2.5, stroke=0, fill=1)
            c.drawString(90, y - 4, text)

    return _write(path, draw)


def _mixed_pdf(path) -> str:
    def draw(c):
        c.setFont("Helvetica", 12)
        c.drawString(72, 720, "digital page")
        c.showPage()
        c.drawImage(ImageReader(_image_bytes()), 72, 400, 300, 300)

    return _write(path, draw)


def _encrypted(path) -> str:
    source = _text_pdf(path)
    reader = PdfReader(source)
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt("secret")
    buffer = io.BytesIO()
    writer.write(buffer)
    path.write_bytes(buffer.getvalue())
    return str(path)


def test_task_emits_headings_paragraphs_and_lists(tmp_path):
    source = _text_pdf(tmp_path / "text.pdf")

    result = pdf_to_markdown_task(
        source,
        pages="all",
        include_images=False,
        page_separators=True,
        original_filename="text.pdf",
    )

    assert result.content_type == "application/json"
    assert result.page_count == 1
    assert result.scanned_pages == []
    assert "# Big Heading" in result.markdown
    assert "Body text at twelve point." in result.markdown
    assert "- first bullet" in result.markdown
    assert "1. first numbered" in result.markdown
    assert "\\r" not in result.markdown


def test_task_preserves_inline_bold_and_italic(tmp_path):
    source = _inline_pdf(tmp_path / "inline.pdf")

    result = pdf_to_markdown_task(
        source,
        pages="all",
        include_images=False,
        page_separators=True,
        original_filename="inline.pdf",
    )

    assert "**bold**" in result.markdown
    assert "*italic" in result.markdown


def test_task_bundles_table_and_images(tmp_path):
    source = _table_image_pdf(tmp_path / "table.pdf")

    result = pdf_to_markdown_task(
        source,
        pages="all",
        include_images=True,
        page_separators=True,
        original_filename="table.pdf",
    )

    assert result.content_type == "application/zip"
    assert isinstance(result.data, bytes)
    archive = zipfile.ZipFile(io.BytesIO(result.data))
    names = archive.namelist()
    assert "output.md" in names
    assert any(name.startswith("images/") for name in names)
    markdown = archive.read("output.md").decode("utf-8")
    assert "| Name | Value |" in markdown
    assert "A\\|B" in markdown
    assert "Line1<br>Line2" in markdown
    assert "./images/" in markdown


def test_page_selection_and_separator_toggle(tmp_path):
    source = _pages_pdf(tmp_path / "pages.pdf", ("page one", "page two", "page three"))

    selected = pdf_to_markdown_task(
        source,
        pages="1,3",
        include_images=False,
        page_separators=True,
        original_filename="pages.pdf",
    )
    assert selected.page_count == 2
    assert "page one" in selected.markdown
    assert "page three" in selected.markdown
    assert "page two" not in selected.markdown
    assert "\n\n---\n\n" in selected.markdown

    source = _pages_pdf(tmp_path / "pages2.pdf", ("one", "two"))
    plain = pdf_to_markdown_task(
        source,
        pages="all",
        include_images=False,
        page_separators=False,
        original_filename="pages2.pdf",
    )
    assert "---" not in plain.markdown


def test_vector_bullets_become_list_items(tmp_path):
    source = _vector_bullet_pdf(tmp_path / "vector-bullets.pdf")

    result = pdf_to_markdown_task(
        source,
        pages="all",
        include_images=False,
        page_separators=True,
        original_filename="vector-bullets.pdf",
    )

    assert "- Vector bullet one" in result.markdown
    assert "- Vector bullet two" in result.markdown


def test_scanned_pdf_returns_warning(tmp_path):
    source = _scanned_pdf(tmp_path / "scan.pdf")

    result = pdf_to_markdown_task(
        source,
        pages="all",
        include_images=False,
        page_separators=True,
        original_filename="scan.pdf",
    )

    assert result.content_type == "application/json"
    assert result.markdown == ""
    assert result.scanned_pages == [0]
    assert "SCANNED_PAGES" in result.warnings


def test_encrypted_pdf_is_422(tmp_path):
    source = _encrypted(tmp_path / "locked.pdf")

    with pytest.raises(InvalidRequest) as excinfo:
        pdf_to_markdown_task(
            source,
            pages="all",
            include_images=False,
            page_separators=True,
            original_filename="locked.pdf",
        )

    assert excinfo.value.http_status == 422
    assert excinfo.value.code == "ENCRYPTED_PDF"


def test_source_page_cap(tmp_path, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "max_source_pages", 1)
    source = _pages_pdf(tmp_path / "two.pdf", ("one", "two"))

    with pytest.raises(InvalidRequest) as excinfo:
        pdf_to_markdown_task(
            source,
            pages="all",
            include_images=False,
            page_separators=True,
            original_filename="two.pdf",
        )

    assert excinfo.value.http_status == 400
    assert "limit is 1" in str(excinfo.value)


def test_endpoint_json_and_magic_bytes(client):
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setFont("Helvetica", 12)
    c.drawString(72, 720, "endpoint text")
    c.showPage()
    c.save()

    response = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("endpoint.pdf", buffer.getvalue(), "application/pdf")},
        data={"pages": "all", "include_images": "false", "page_separators": "true"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert "endpoint text" in body["markdown"]
    assert body["page_count"] == 1
    assert body["word_count"] >= 2

    bad = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("bad.pdf", b"not a pdf", "application/pdf")},
        data={"pages": "all"},
    )
    assert bad.status_code == 400
    assert "valid PDF" in bad.json()["detail"]


def test_endpoint_zip_for_images(client, tmp_path):
    _table_image_pdf(tmp_path / "zip.pdf")
    raw = (tmp_path / "zip.pdf").read_bytes()

    response = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("zip.pdf", raw, "application/pdf")},
        data={"pages": "all", "include_images": "true", "page_separators": "true"},
    )

    assert response.status_code == 200, response.text
    assert "application/zip" in response.headers["content-type"]
    assert 'filename="markdown_zip.zip"' in response.headers["content-disposition"]
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert "output.md" in archive.namelist()
    assert any(name.startswith("images/") for name in archive.namelist())


def test_endpoint_partial_scan_notice(client, tmp_path):
    _mixed_pdf(tmp_path / "mixed.pdf")
    raw = (tmp_path / "mixed.pdf").read_bytes()

    response = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("mixed.pdf", raw, "application/pdf")},
        data={"pages": "all", "include_images": "false", "page_separators": "true"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert "digital page" in body["markdown"]
    assert body["scanned_pages"] == [1]
    assert "Some pages have no text layer" in response.headers["x-job-notice"]


def _legacy_font_pdf(path) -> str:
    source = _text_pdf(path)
    doc = pymupdf.open(source)
    try:
        for font in doc[0].get_fonts(full=True):
            if font and font[0]:
                doc.xref_set_key(font[0], "BaseFont", "/KrutiDev010")
        doc.saveIncr()
    finally:
        doc.close()
    return source


def test_legacy_indic_font_adds_ascii_notice(tmp_path):
    source = _legacy_font_pdf(tmp_path / "legacy.pdf")

    result = pdf_to_markdown_task(source)

    assert warnings.LEGACY_INDIC_FONT in result.warnings
    notice = warnings.notice_for(result.warnings)
    assert notice and notice.isascii()
    assert "OCR" in notice


def test_legacy_indic_font_endpoint_notice_is_ascii(client, tmp_path):
    _legacy_font_pdf(tmp_path / "legacy-endpoint.pdf")
    raw = (tmp_path / "legacy-endpoint.pdf").read_bytes()

    response = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("legacy.pdf", raw, "application/pdf")},
        data={"pages": "all", "include_images": "false", "page_separators": "true"},
    )

    assert response.status_code == 200, response.text
    notice = response.headers["x-job-notice"]
    assert "Legacy non-Unicode Indic font" in notice
    assert notice.isascii()
