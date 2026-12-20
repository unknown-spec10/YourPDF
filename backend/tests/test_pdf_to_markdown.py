from __future__ import annotations

import io
import os
import zipfile
import zlib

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
from app.tasks.pdf.encrypted import CORRUPT_PDF_MESSAGE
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
    assert archive.getinfo("output.md").compress_type == zipfile.ZIP_DEFLATED
    for info in archive.infolist():
        if info.filename.startswith("images/"):
            assert info.compress_type == zipfile.ZIP_STORED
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


def test_corrupt_pdf_is_422(tmp_path):
    corrupt = tmp_path / "broken.pdf"
    corrupt.write_bytes(b"%PDF-1.4\ntruncated-stream")

    with pytest.raises(InvalidRequest) as excinfo:
        pdf_to_markdown_task(
            str(corrupt),
            pages="all",
            include_images=False,
            page_separators=True,
            original_filename="broken.pdf",
        )

    assert excinfo.value.http_status == 422
    assert excinfo.value.code == "CORRUPT_PDF"
    assert excinfo.value.detail == CORRUPT_PDF_MESSAGE


def test_endpoint_corrupt_pdf_is_422(client):
    response = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("broken.pdf", b"%PDF-1.4\ntruncated-stream", "application/pdf")},
        data={"pages": "all"},
    )

    assert response.status_code == 422
    assert response.json()["code"] == "CORRUPT_PDF"
    assert response.json()["detail"] == CORRUPT_PDF_MESSAGE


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
    assert archive.getinfo("output.md").compress_type == zipfile.ZIP_DEFLATED
    for info in archive.infolist():
        if info.filename.startswith("images/"):
            assert info.compress_type == zipfile.ZIP_STORED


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
    assert body["warnings"] == ["SCANNED_PAGES"]
    assert body["warning_details"] == [
        {
            "code": "SCANNED_PAGES",
            "message": "Some pages have no text layer. Run OCR PDF first for those pages.",
        }
    ]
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


def _oversized_flatedecode_pdf(path, *, width: int = 9000, height: int = 9000):
    compressed = zlib.compress(bytes(width * height), level=9)
    doc = pymupdf.open()
    page = doc.new_page(width=400, height=400)
    page.insert_text((50, 100), "Hello world")

    img_xref = doc.get_new_xref()
    doc.update_object(
        img_xref,
        f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} "
        "/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode >>",
    )
    doc.update_stream(img_xref, compressed, compress=False)
    res_type, res_val = doc.xref_get_key(page.xref, "Resources")
    if res_type == "xref":
        res_xref = int(res_val.split()[0])
        doc.xref_set_key(res_xref, "XObject/Im0", f"{img_xref} 0 R")
    else:
        doc.xref_set_key(page.xref, "Resources/XObject/Im0", f"{img_xref} 0 R")
    content_xref = doc.get_new_xref()
    doc.update_object(content_xref, "<< >>")
    doc.update_stream(content_xref, b"q 100 0 0 100 50 150 cm /Im0 Do Q\n")
    refs = " ".join(f"{xref} 0 R" for xref in [*page.get_contents(), content_xref])
    doc.xref_set_key(page.xref, "Contents", f"[{refs}]")

    doc.save(path)
    doc.close()
    return path


def test_markdown_skips_oversized_image_before_extract_image(client, tmp_path, monkeypatch):
    from app.tasks.pdf.markdown.engine import convert as convert_markdown

    pdf_path = _oversized_flatedecode_pdf(tmp_path / "bomb.pdf")
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    extract_calls = 0

    def fail_if_called(self, xref):
        nonlocal extract_calls
        extract_calls += 1
        raise AssertionError("doc.extract_image must not run for oversized XObjects")

    with monkeypatch.context() as mp:
        mp.setattr(pymupdf.Document, "extract_image", fail_if_called)
        conversion = convert_markdown(
            {
                "input_path": str(pdf_path),
                "output_dir": str(out_dir),
                "include_images": True,
                "page_separators": True,
                "pages": "all",
                "max_pages": 300,
                "max_images": 200,
            }
        )

    assert extract_calls == 0
    assert "Hello world" in conversion.markdown
    assert conversion.image_files == []
    assert warnings.IMAGE_PARSE_FAILED in conversion.warnings

    response = client.post(
        "/api/v1/pdf-to-markdown",
        files={"file": ("bomb.pdf", pdf_path.read_bytes(), "application/pdf")},
        data={"pages": "all", "include_images": "true", "page_separators": "true"},
    )
    assert response.status_code == 200, response.text
    assert "application/zip" in response.headers["content-type"]
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert archive.namelist() == ["output.md"]
    assert archive.getinfo("output.md").compress_type == zipfile.ZIP_DEFLATED
    assert "Hello world" in archive.read("output.md").decode("utf-8")
    assert "Some images could not be extracted." in response.headers.get("x-job-notice", "")


def _noise_png_bytes(size: tuple[int, int] = (40, 30)) -> bytes:
    img = PILImage.frombytes("RGB", size, os.urandom(size[0] * size[1] * 3))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    img.close()
    return buf.getvalue()


def test_markdown_enforces_cumulative_max_bytes_budget(tmp_path):
    from app.tasks.pdf.markdown.engine import convert as convert_markdown

    doc = pymupdf.open()
    page = doc.new_page(width=400, height=400)
    page.insert_text((50, 50), "Budget check text")
    for idx in range(3):
        rect = pymupdf.Rect(50 + idx * 100, 100, 130 + idx * 100, 180)
        page.insert_image(rect, stream=_noise_png_bytes())
    pdf_path = tmp_path / "three_images.pdf"
    doc.save(pdf_path)
    doc.close()

    measure_dir = tmp_path / "measure"
    measure_dir.mkdir()
    measured = convert_markdown(
        {
            "input_path": str(pdf_path),
            "output_dir": str(measure_dir),
            "include_images": True,
            "page_separators": True,
            "pages": "all",
            "max_pages": 300,
            "max_images": 200,
        }
    )
    assert len(measured.image_files) == 3
    first_size = measured.image_files[0][1].stat().st_size

    budgeted_dir = tmp_path / "budgeted"
    budgeted_dir.mkdir()
    result = convert_markdown(
        {
            "input_path": str(pdf_path),
            "output_dir": str(budgeted_dir),
            "include_images": True,
            "page_separators": True,
            "pages": "all",
            "max_pages": 300,
            "max_images": 200,
            "max_bytes": first_size,
        }
    )
    assert len(result.image_files) == 1
    assert result.images_truncated is True
    assert warnings.IMAGE_SIZE_LIMIT in result.warnings
    assert "Budget check text" in result.markdown

    # Also verify through the subprocess worker path via pdf_to_markdown_task.
    copy_path = tmp_path / "three_images_task.pdf"
    copy_path.write_bytes(pdf_path.read_bytes())
    task_result = pdf_to_markdown_task(
        str(copy_path),
        include_images=True,
        original_filename="three_images.pdf",
        max_bytes=first_size,
    )
    try:
        assert task_result.content_type == "application/zip"
        assert task_result.images_truncated is True
        assert warnings.IMAGE_SIZE_LIMIT in task_result.warnings
        with zipfile.ZipFile(io.BytesIO(task_result.data)) as zf:
            img_entries = [n for n in zf.namelist() if n.startswith("images/")]
            assert len(img_entries) == 1
    finally:
        task_result.cleanup()


def test_markdown_skips_page_is_scanned_for_text_and_table_pages(tmp_path, monkeypatch):
    from app.tasks.pdf.markdown import engine as md_engine

    text_source = _text_pdf(tmp_path / "digital_text.pdf")
    table_source = _table_image_pdf(tmp_path / "digital_table.pdf")
    calls: list[int] = []

    def fail_if_called(page):
        calls.append(page.number)
        raise AssertionError("page_is_scanned must not be called when text or tables exist")

    monkeypatch.setattr(md_engine, "page_is_scanned", fail_if_called)

    for idx, source in enumerate((text_source, table_source)):
        out_dir = tmp_path / f"out_{idx}"
        out_dir.mkdir()
        conversion = md_engine.convert(
            {
                "input_path": source,
                "output_dir": str(out_dir),
                "include_images": False,
                "page_separators": True,
                "pages": "all",
                "max_pages": 300,
            }
        )
        assert conversion.scanned_pages == []
        assert conversion.markdown.strip() != ""

    assert calls == []


def test_markdown_still_detects_raw_scans_and_all_scanned_documents(tmp_path, monkeypatch):
    from app.tasks.pdf.markdown import engine as md_engine

    real_page_is_scanned = md_engine.page_is_scanned
    called_pages: list[int] = []

    def tracking_page_is_scanned(page):
        called_pages.append(page.number)
        return real_page_is_scanned(page)

    monkeypatch.setattr(md_engine, "page_is_scanned", tracking_page_is_scanned)

    mixed_dir = tmp_path / "mixed_out"
    mixed_dir.mkdir()
    mixed_result = md_engine.convert(
        {
            "input_path": _mixed_pdf(tmp_path / "mixed.pdf"),
            "output_dir": str(mixed_dir),
            "include_images": False,
            "page_separators": True,
            "pages": "all",
            "max_pages": 300,
        }
    )
    assert mixed_result.scanned_pages == [1]
    assert called_pages == [1]

    called_pages.clear()
    scan_dir = tmp_path / "scan_out"
    scan_dir.mkdir()
    scan_result = md_engine.convert(
        {
            "input_path": _scanned_pdf(tmp_path / "all_scan.pdf"),
            "output_dir": str(scan_dir),
            "include_images": False,
            "page_separators": True,
            "pages": "all",
            "max_pages": 300,
        }
    )
    assert scan_result.scanned_pages == [0]
    assert scan_result.markdown == ""
    assert warnings.SCANNED_PAGES in scan_result.warnings
    assert called_pages == [0]


def test_markdown_worker_write_zip_deflates_markdown_and_stores_images(tmp_path):
    from app.workers.pdf_markdown_worker import _write_zip

    (tmp_path / "output.md").write_text("# Title\n\n" + ("repeated text " * 200), encoding="utf-8")
    img_path = tmp_path / "p1_1.png"
    img_path.write_bytes(_image_bytes().getvalue())
    missing_path = tmp_path / "missing.png"

    _write_zip(
        tmp_path,
        [("images/p1_1.png", img_path), ("images/missing.png", missing_path)],
    )

    with zipfile.ZipFile(tmp_path / "result.zip") as archive:
        assert archive.namelist() == ["output.md", "images/p1_1.png"]
        md_info = archive.getinfo("output.md")
        img_info = archive.getinfo("images/p1_1.png")
        assert md_info.compress_type == zipfile.ZIP_DEFLATED
        assert md_info.compress_size < md_info.file_size
        assert img_info.compress_type == zipfile.ZIP_STORED
        assert img_info.compress_size == img_info.file_size


def test_markdown_get_text_clears_text_preserve_images(tmp_path, monkeypatch):
    from app.tasks.pdf.markdown import engine as md_engine

    def _colored_image(rgb: tuple[int, int, int]) -> io.BytesIO:
        image = PILImage.new("RGB", (48, 48), rgb)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        buffer.seek(0)
        return buffer

    def draw(c):
        for page_num, rgb in ((1, (200, 30, 30)), (2, (30, 180, 30))):
            if page_num > 1:
                c.showPage()
            c.drawImage(ImageReader(_colored_image(rgb)), 72, 620, 48, 48)
            c.setFont("Helvetica-Bold", 18)
            c.drawString(72, 580, f"Section {page_num}")
            c.setFont("Helvetica", 12)
            c.drawString(72, 550, f"Body text on page {page_num}.")

    pdf_path = _write(tmp_path / "with_images.pdf", draw)

    orig_get_text = pymupdf.Page.get_text
    calls: list[tuple[int, str, int | None]] = []

    def spy_get_text(self, option="text", *args, **kwargs):
        calls.append((self.number, option, kwargs.get("flags")))
        return orig_get_text(self, option, *args, **kwargs)

    expected_flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    monkeypatch.setattr(pymupdf.Page, "get_text", spy_get_text)

    no_img_dir = tmp_path / "out_no_images"
    no_img_dir.mkdir()
    no_img_result = md_engine.convert(
        {
            "input_path": pdf_path,
            "output_dir": str(no_img_dir),
            "include_images": False,
            "page_separators": True,
            "pages": "all",
            "max_pages": 300,
        }
    )

    assert calls == [
        (0, "dict", expected_flags),
        (1, "dict", expected_flags),
    ]
    assert no_img_result.scanned_pages == []
    assert no_img_result.image_files == []
    assert "Section 1" in no_img_result.markdown
    assert "Body text on page 1." in no_img_result.markdown
    assert "Section 2" in no_img_result.markdown
    assert "Body text on page 2." in no_img_result.markdown

    calls.clear()
    with_img_dir = tmp_path / "out_with_images"
    with_img_dir.mkdir()
    with_img_result = md_engine.convert(
        {
            "input_path": pdf_path,
            "output_dir": str(with_img_dir),
            "include_images": True,
            "page_separators": True,
            "pages": "all",
            "max_pages": 300,
        }
    )

    assert calls == [
        (0, "dict", expected_flags),
        (1, "dict", expected_flags),
    ]
    assert with_img_result.scanned_pages == []
    assert "Section 1" in with_img_result.markdown
    assert "Section 2" in with_img_result.markdown
    assert len(with_img_result.image_files) == 2
    for arcname, file_path in with_img_result.image_files:
        assert arcname in with_img_result.markdown
        assert file_path.is_file()
