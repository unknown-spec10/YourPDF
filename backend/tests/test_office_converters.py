"""Tests for Excel to PDF, PDF to Excel, and PDF to PPTX conversion tools."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from unittest.mock import patch

import openpyxl
import pytest
from fastapi import UploadFile
from pptx import Presentation
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas
from reportlab.platypus import SimpleDocTemplate, Table, TableStyle

from app import notices
from app.errors import InvalidRequest
from app.middleware import API_ROUTE_LANES, LANE_HEAVY
from app.tasks.libreoffice import find_soffice
from app.validation import validate_office_content

PDF_CT = "application/pdf"
XLSX_CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PPTX_CT = "application/vnd.openxmlformats-officedocument.presentationml.presentation"


def _make_xlsx_bytes() -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Budget"
    ws.append(["Item", "Quarter", "Amount"])
    ws.append(["Hosting", "Q1", 1200])
    ws.append(["Storage", "Q2", 450])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _make_pdf_with_tables(pages: int = 2) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=letter)
    story = []
    for idx in range(1, pages + 1):
        data = [
            ["Region", "Revenue", "Units"],
            [f"North-{idx}", f"${idx * 1000}", str(idx * 10)],
            [f"South-{idx}", f"${idx * 2000}", str(idx * 20)],
        ]
        table = Table(data)
        table.setStyle(
            TableStyle(
                [
                    ("GRID", (0, 0), (-1, -1), 1, colors.black),
                    ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey),
                ]
            )
        )
        story.append(table)
        if idx < pages:
            from reportlab.platypus import PageBreak

            story.append(PageBreak())
    doc.build(story)
    return buf.getvalue()


def _make_scanned_pdf_bytes() -> bytes:
    from PIL import Image
    from reportlab.lib.utils import ImageReader

    img_buf = io.BytesIO()
    Image.new("RGB", (200, 100), (240, 240, 240)).save(img_buf, format="PNG")
    img_buf.seek(0)

    pdf_buf = io.BytesIO()
    c = canvas.Canvas(pdf_buf, pagesize=letter)
    c.drawImage(ImageReader(img_buf), 72, 500, width=200, height=100)
    c.showPage()
    c.save()
    return pdf_buf.getvalue()


def _make_text_pdf_bytes(pages: int = 3) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    for idx in range(1, pages + 1):
        c.setFont("Helvetica-Bold", 18)
        c.drawString(72, 700, f"Slide {idx} Title")
        c.setFont("Helvetica", 12)
        c.drawString(72, 660, f"Body content for page {idx}.")
        c.showPage()
    c.save()
    return buf.getvalue()


def _make_encrypted_pdf_bytes() -> bytes:
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(io.BytesIO(_make_text_pdf_bytes(1)))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt("locked-test-val")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _patch_zip(raw: bytes, replacements: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(raw), "r") as zin,
        zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zout,
    ):
        written = set()
        for info in zin.infolist():
            if info.filename in replacements:
                zout.writestr(info.filename, replacements[info.filename])
                written.add(info.filename)
            else:
                zout.writestr(info, zin.read(info.filename))
        for name, content in replacements.items():
            if name not in written:
                zout.writestr(name, content)
    return out.getvalue()


# --- Concurrency lane classification ---------------------------------------------------


def test_new_routes_classified_in_heavy_lane():
    assert API_ROUTE_LANES["/office/xlsx-to-pdf"] == LANE_HEAVY
    assert API_ROUTE_LANES["/pdf-to-xlsx"] == LANE_HEAVY
    assert API_ROUTE_LANES["/pdf-to-pptx"] == LANE_HEAVY


# --- XLSX OOXML validation -------------------------------------------------------------


def test_validate_office_content_accepts_valid_xlsx():
    upload = UploadFile(filename="budget.xlsx", file=io.BytesIO(_make_xlsx_bytes()))
    verified_bytes, entry_count = validate_office_content(upload, "xlsx")
    assert verified_bytes > 0
    assert entry_count >= 3


def test_validate_office_content_rejects_xlsx_missing_workbook_xml():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("word/document.xml", "<w:document/>")
    upload = UploadFile(filename="fake.xlsx", file=io.BytesIO(buf.getvalue()))
    with pytest.raises(InvalidRequest, match="not a valid XLSX"):
        validate_office_content(upload, "xlsx")


def test_validate_office_content_rejects_xlsx_external_relationship():
    raw = _make_xlsx_bytes()
    rel_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId99" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath" '
        'Target="http://evil.example/leak.xlsx" TargetMode="External"/>'
        "</Relationships>"
    )
    poisoned = _patch_zip(raw, {"xl/externalLinks/_rels/externalLink1.xml.rels": rel_xml.encode()})
    upload = UploadFile(filename="evil.xlsx", file=io.BytesIO(poisoned))
    with pytest.raises(InvalidRequest, match="external resource links"):
        validate_office_content(upload, "xlsx")


def test_validate_office_content_rejects_xlsx_dde_link_xml():
    raw = _make_xlsx_bytes()
    dde_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<ddeLink ddeService="cmd" ddeTopic="/c calc"/>'
        "</externalLink>"
    )
    poisoned = _patch_zip(raw, {"xl/externalLinks/externalLink1.xml": dde_xml.encode()})
    upload = UploadFile(filename="dde.xlsx", file=io.BytesIO(poisoned))
    with pytest.raises(InvalidRequest, match="external resource links"):
        validate_office_content(upload, "xlsx")


# --- Excel to PDF route ----------------------------------------------------------------


def test_xlsx_to_pdf_rejects_wrong_extension_and_corrupt_bytes(client):
    resp_ext = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("legacy.xls", b"binary", "application/vnd.ms-excel")},
    )
    assert resp_ext.status_code == 400
    assert "XLSX" in resp_ext.json()["detail"]

    resp_bad = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("corrupt.xlsx", b"not a zip", XLSX_CT)},
    )
    assert resp_bad.status_code == 400
    assert "not a valid XLSX" in resp_bad.json()["detail"]


def test_xlsx_to_pdf_route_returns_pdf_with_mocked_libreoffice(client):
    sample_pdf = _make_text_pdf_bytes(1)

    def _fake_convert(file_path: str, output_dir: str, **_kwargs) -> str:
        out_path = Path(output_dir) / f"{Path(file_path).stem}.pdf"
        out_path.write_bytes(sample_pdf)
        return str(out_path)

    with patch("app.tasks.office_tasks.convert_office_to_pdf", side_effect=_fake_convert):
        response = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("quarterly.xlsx", _make_xlsx_bytes(), XLSX_CT)},
        )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/pdf")
    assert "converted_quarterly.pdf" in response.headers["content-disposition"]
    assert response.content.startswith(b"%PDF-")


@pytest.mark.skipif(not find_soffice(), reason="LibreOffice not installed")
def test_xlsx_to_pdf_real_libreoffice_smoke(client):
    response = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("budget.xlsx", _make_xlsx_bytes(), XLSX_CT)},
    )
    if response.status_code == 400 and "could not be converted" in response.json().get(
        "detail", ""
    ):
        pytest.skip("libreoffice-calc-nogui not installed on host")
    assert response.status_code == 200
    assert response.content.startswith(b"%PDF-")


# --- PDF to Excel route ----------------------------------------------------------------


def test_pdf_to_xlsx_extracts_tables_per_page_and_single_sheet(client):
    pdf_bytes = _make_pdf_with_tables(pages=2)

    resp_per = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"sheet_mode": "per_page"},
    )
    assert resp_per.status_code == 200
    assert resp_per.headers["content-type"].startswith(XLSX_CT)
    assert "converted_sales.xlsx" in resp_per.headers["content-disposition"]
    assert int(resp_per.headers["x-tables-found"]) >= 2
    assert notices.CODE_HEADER.lower() not in resp_per.headers

    wb_per = openpyxl.load_workbook(io.BytesIO(resp_per.content))
    assert wb_per.sheetnames == ["Page 1", "Page 2"]
    assert wb_per["Page 1"]["A1"].value == "Region"
    assert wb_per["Page 1"]["A2"].value == "North-1"
    assert wb_per["Page 2"]["A2"].value == "North-2"

    resp_single = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"sheet_mode": "single_sheet"},
    )
    assert resp_single.status_code == 200
    wb_single = openpyxl.load_workbook(io.BytesIO(resp_single.content))
    assert wb_single.sheetnames == ["Combined"]
    values = [
        cell
        for row in wb_single["Combined"].iter_rows(values_only=True)
        for cell in row
        if cell is not None
    ]
    assert "North-1" in values
    assert "North-2" in values


def test_pdf_to_xlsx_scanned_pdf_returns_actionable_notice(client):
    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"ocr_mode": "off"},
    )
    assert response.status_code == 200
    assert response.headers["x-tables-found"] == "0"
    assert response.headers["x-ocr-applied"] == "0"
    assert response.headers[notices.CODE_HEADER.lower()] == notices.SCANNED_NO_TABLES
    assert "OCR PDF" in response.headers[notices.NOTICE_HEADER.lower()]

    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    assert len(wb.sheetnames) == 1


def _make_borderless_aligned_table_pdf() -> bytes:
    """Create a PDF with aligned text columns and no ruled lines (exercises text table fallback)."""
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    c.setFont("Helvetica", 12)
    rows = [
        ("Description", "Qty", "Amount"),
        ("Freight", "4", "$1,680.00"),
        ("Customs", "1", "$185.00"),
        ("Storage", "12", "$342.00"),
    ]
    y = 700
    for col1, col2, col3 in rows:
        c.drawString(72, y, col1)
        c.drawString(260, y, col2)
        c.drawString(360, y, col3)
        y -= 24
    c.showPage()
    c.save()
    return buf.getvalue()


def test_pdf_to_xlsx_digital_pdf_skips_ocr_in_auto_mode(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    def _fail_if_called(*args, **kwargs):
        raise AssertionError("OCR should not run on a digital PDF in auto mode")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_called)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", _make_pdf_with_tables(1), PDF_CT)},
    )
    assert response.status_code == 200
    assert response.headers["x-ocr-applied"] == "0"
    assert int(response.headers["x-tables-found"]) >= 1
    assert notices.CODE_HEADER.lower() not in response.headers


def test_pdf_to_xlsx_auto_ocr_runs_cleanup_and_text_table_fallback(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan import task as enhance_task_mod
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    seen: dict[str, object] = {}
    ocr_output_bytes = _make_borderless_aligned_table_pdf()

    def _fake_enhance(file_path, *, options, keep_input=False):
        seen["enhance_called"] = True
        seen["enhance_keep_input"] = keep_input
        return EnhanceScanResult(
            data=Path(file_path).read_bytes(),
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=0,
            max_deskew_deg=1.25,
            signatures_invalidated=False,
        )

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["ocr_language"] = language
        seen["ocr_lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(ocr_output_bytes)

    monkeypatch.setattr(enhance_task_mod, "enhance_scan_task", _fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("invoice_scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
    )
    assert response.status_code == 200, response.text
    assert seen["enhance_called"] is True
    assert seen["enhance_keep_input"] is True
    assert seen["ocr_mode"] == "skip"
    assert seen["ocr_language"] == "eng"
    assert seen["ocr_lossless"] is True

    assert response.headers["x-ocr-applied"] == "1"
    assert int(response.headers["x-tables-found"]) >= 1
    assert response.headers["x-enhance-mode"] == "ocr_clean"
    assert response.headers["x-pages-processed"] == "1"
    assert response.headers["x-pages-skipped-digital"] == "0"
    assert response.headers["x-max-deskew-deg"] == "1.25"
    assert response.headers[notices.CODE_HEADER.lower()] == notices.OCR_APPLIED

    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    assert wb.sheetnames == ["Page 1"]
    rows = [
        [cell for cell in row if cell is not None]
        for row in wb["Page 1"].iter_rows(values_only=True)
    ]
    assert any(len(row) >= 3 and "Freight" in row[0] for row in rows)


def test_pdf_to_xlsx_always_ocr_forces_mode_and_language_without_preprocess(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks, spreadsheet as spreadsheet_tasks

    seen: dict[str, object] = {}

    def _fail_layout(*args, **kwargs):
        raise AssertionError("_pdf_text_layout should be skipped when ocr_mode=always")

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["language"] = language
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_pdf_with_tables(1))

    monkeypatch.setattr(spreadsheet_tasks, "_pdf_text_layout", _fail_layout)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("garbled.pdf", _make_pdf_with_tables(1), PDF_CT)},
        data={"ocr_mode": "always", "language": "eng+deu", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert seen == {"language": "eng+deu", "lossless": False, "ocr_mode": "force"}
    assert response.headers["x-ocr-applied"] == "1"
    assert "x-enhance-mode" not in response.headers
    assert response.headers[notices.CODE_HEADER.lower()] == notices.OCR_APPLIED


def test_pdf_to_xlsx_cleanup_failure_is_best_effort(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan import task as enhance_task_mod

    def _fail_enhance(*args, **kwargs):
        raise RuntimeError("cleanup worker crashed")

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        assert lossless is False
        Path(output_path).write_bytes(_make_pdf_with_tables(1))

    monkeypatch.setattr(enhance_task_mod, "enhance_scan_task", _fail_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"
    assert "x-enhance-mode" not in response.headers
    assert response.headers[notices.CODE_HEADER.lower()] == notices.CLEANUP_SKIPPED


def test_pdf_to_xlsx_missing_ocr_tool_500_and_timeout_504(client, monkeypatch):
    import subprocess

    from app.tasks.pdf import ocr as ocr_tasks

    def _raise_missing(*args, **kwargs):
        raise FileNotFoundError(2, "ocrmypdf not found")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _raise_missing)
    resp_missing = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"preprocess": "false"},
    )
    assert resp_missing.status_code == 500
    assert "OCR tool could not be started" in resp_missing.json()["detail"]

    def _raise_timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(cmd="ocrmypdf", timeout=60)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _raise_timeout)
    resp_timeout = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"preprocess": "false"},
    )
    assert resp_timeout.status_code == 504
    assert "timed out" in resp_timeout.json()["detail"]


def test_pdf_to_xlsx_rejects_preprocess_with_always_ocr(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    def _fail_if_called(*args, **kwargs):
        raise AssertionError("OCR must not run for rejected preprocess + Always OCR")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_called)
    for data in (
        {"ocr_mode": "always", "preprocess": "true"},
        {"ocr_mode": "always"},
    ):
        response = client.post(
            "/api/v1/pdf-to-xlsx",
            files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
            data=data,
        )
        assert response.status_code == 400
        assert "Always OCR" in response.json()["detail"]


def test_pdf_to_xlsx_ocrs_only_selected_pages_and_preserves_page_numbers(client, monkeypatch):
    """A page selection OCRs just those pages (subset PDF), keeping original sheet titles."""
    from pypdf import PdfReader, PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan import task as enhance_task_mod
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    combined = io.BytesIO()
    writer = PdfWriter()
    for _ in range(3):
        writer.add_page(PdfReader(io.BytesIO(_make_scanned_pdf_bytes())).pages[0])
    writer.write(combined)
    three_page_scan = combined.getvalue()

    seen: dict[str, object] = {}

    def _fake_enhance(file_path, *, options, keep_input=False):
        with open(file_path, "rb") as fh:
            data = fh.read()
        seen["enhance_pages"] = len(PdfReader(io.BytesIO(data)).pages)
        return EnhanceScanResult(
            data=data,
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=0,
            max_deskew_deg=0.0,
            signatures_invalidated=False,
        )

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["ocr_pages"] = len(PdfReader(input_path).pages)
        Path(output_path).write_bytes(_make_borderless_aligned_table_pdf())

    monkeypatch.setattr(enhance_task_mod, "enhance_scan_task", _fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("three_page_scan.pdf", three_page_scan, PDF_CT)},
        data={"pages": "2", "sheet_mode": "per_page"},
    )
    assert response.status_code == 200, response.text
    assert seen["enhance_pages"] == 1
    assert seen["ocr_pages"] == 1
    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    assert wb.sheetnames == ["Page 2"]
    assert int(response.headers["x-tables-found"]) >= 1


def test_pdf_to_xlsx_mixed_pdf_text_table_fallback_stays_off_digital_pages(client, monkeypatch):
    """Auto OCR on a mixed PDF only applies text-table fallback to pages that needed OCR."""
    from pypdf import PdfReader, PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan import task as enhance_task_mod
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    # Mixed input: page 1 has digital selectable text; page 2 is a scanned image.
    mixed_reader = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf()))
    scan_page = PdfReader(io.BytesIO(_make_scanned_pdf_bytes())).pages[0]
    input_buf = io.BytesIO()
    writer = PdfWriter()
    writer.add_page(mixed_reader.pages[0])
    writer.add_page(scan_page)
    writer.write(input_buf)

    def _fake_enhance(file_path, *, options, keep_input=False):
        with open(file_path, "rb") as fh:
            data = fh.read()
        return EnhanceScanResult(
            data=data,
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=1,
            max_deskew_deg=0.0,
            signatures_invalidated=False,
        )

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        # OCR output: both pages now carry aligned text columns; only page 2 was scanned.
        aligned = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf())).pages[0]
        out_writer = PdfWriter()
        out_writer.add_page(aligned)
        out_writer.add_page(aligned)
        with open(output_path, "wb") as fh:
            out_writer.write(fh)

    monkeypatch.setattr(enhance_task_mod, "enhance_scan_task", _fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed_digital_scan.pdf", input_buf.getvalue(), PDF_CT)},
        data={"sheet_mode": "per_page", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    # Page 2 (needed OCR) became a text-table sheet; Page 1 (digital) kept its text sheet.
    assert "Page 2" in wb.sheetnames
    assert "Page 1 (text)" in wb.sheetnames
    assert int(response.headers["x-tables-found"]) >= 1


def test_pdf_to_xlsx_validates_ocr_mode_and_language(client):
    resp_ocr_mode = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", _make_pdf_with_tables(1), PDF_CT)},
        data={"ocr_mode": "bogus"},
    )
    assert resp_ocr_mode.status_code == 400
    assert "Invalid OCR mode" in resp_ocr_mode.json()["detail"]

    resp_lang = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", _make_pdf_with_tables(1), PDF_CT)},
        data={"language": "zzz_not_installed"},
    )
    assert resp_lang.status_code == 400

    # Invalid language must be ignored when ocr_mode=off.
    resp_off = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", _make_pdf_with_tables(1), PDF_CT)},
        data={"ocr_mode": "off", "language": "zzz_not_installed"},
    )
    assert resp_off.status_code == 200
    assert response_header_zero(resp_off, "x-ocr-applied")


def response_header_zero(response, name: str) -> bool:
    return response.headers.get(name) == "0"


def test_pdf_to_xlsx_rejects_invalid_mode_and_encrypted_pdf(client):
    resp_mode = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", _make_pdf_with_tables(1), PDF_CT)},
        data={"sheet_mode": "bogus"},
    )
    assert resp_mode.status_code == 400
    assert "Invalid sheet mode" in resp_mode.json()["detail"]

    resp_enc = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("locked.pdf", _make_encrypted_pdf_bytes(), PDF_CT)},
    )
    assert resp_enc.status_code == 422
    assert resp_enc.json().get("code") == "ENCRYPTED_PDF"


def test_pdf_to_xlsx_page_range_selection_per_page_and_single_sheet(client):
    pdf_bytes = _make_pdf_with_tables(pages=4)

    # Explicit "all" keeps all 4 pages.
    resp_all = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "all", "sheet_mode": "per_page"},
    )
    assert resp_all.status_code == 200
    assert openpyxl.load_workbook(io.BytesIO(resp_all.content)).sheetnames == [
        "Page 1",
        "Page 2",
        "Page 3",
        "Page 4",
    ]

    # Single page keeps original 1-based page number.
    resp_single_page = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "2", "sheet_mode": "per_page"},
    )
    assert resp_single_page.status_code == 200
    assert resp_single_page.headers["x-tables-found"] == "1"
    wb_single_page = openpyxl.load_workbook(io.BytesIO(resp_single_page.content))
    assert wb_single_page.sheetnames == ["Page 2"]
    assert wb_single_page["Page 2"]["A2"].value == "North-2"

    # Closed range in per_page mode.
    resp_closed = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "2-3", "sheet_mode": "per_page"},
    )
    assert resp_closed.status_code == 200
    assert resp_closed.headers["x-tables-found"] == "2"
    wb_closed = openpyxl.load_workbook(io.BytesIO(resp_closed.content))
    assert wb_closed.sheetnames == ["Page 2", "Page 3"]
    assert wb_closed["Page 2"]["A2"].value == "North-2"
    assert wb_closed["Page 3"]["A2"].value == "North-3"

    # Open-ended range in single_sheet mode.
    resp_open = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "3-", "sheet_mode": "single_sheet"},
    )
    assert resp_open.status_code == 200
    assert resp_open.headers["x-tables-found"] == "2"
    wb_open = openpyxl.load_workbook(io.BytesIO(resp_open.content))
    assert wb_open.sheetnames == ["Combined"]
    values_open = [
        cell
        for row in wb_open["Combined"].iter_rows(values_only=True)
        for cell in row
        if cell is not None
    ]
    assert "North-1" not in values_open
    assert "North-2" not in values_open
    assert "North-3" in values_open
    assert "North-4" in values_open

    # Duplicate and out-of-order pages are deduplicated in ascending order.
    resp_dup = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "4, 2, 2", "sheet_mode": "per_page"},
    )
    assert resp_dup.status_code == 200
    assert resp_dup.headers["x-tables-found"] == "2"
    wb_dup = openpyxl.load_workbook(io.BytesIO(resp_dup.content))
    assert wb_dup.sheetnames == ["Page 2", "Page 4"]


@pytest.mark.parametrize(
    ("bad_pages", "expected_fragment"),
    [
        ("   ", "Invalid pages specification"),
        ("1--3", "Invalid pages specification"),
        ("abc", "Invalid pages specification"),
        ("-2", "Invalid pages specification"),
        ("99", "out of range"),
        ("3-2", "Invalid pages specification"),
    ],
)
def test_pdf_to_xlsx_rejects_invalid_page_specs(client, bad_pages, expected_fragment):
    pdf_bytes = _make_pdf_with_tables(pages=3)
    resp = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sales.pdf", pdf_bytes, PDF_CT)},
        data={"pages": bad_pages, "sheet_mode": "per_page"},
    )
    assert resp.status_code == 400
    assert expected_fragment in resp.json()["detail"]


def test_pdf_to_xlsx_notices_scoped_to_selected_pages(client):
    # Page 1 has a table, page 2 has text only: selecting page 2 triggers NO_TABLES_FOUND.
    resp_text = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed.pdf", _make_mixed_table_and_text_pdf(), PDF_CT)},
        data={"pages": "2", "sheet_mode": "per_page"},
    )
    assert resp_text.status_code == 200
    assert resp_text.headers["x-tables-found"] == "0"
    assert resp_text.headers[notices.CODE_HEADER.lower()] == notices.NO_TABLES_FOUND
    wb_text = openpyxl.load_workbook(io.BytesIO(resp_text.content))
    assert wb_text.sheetnames == ["Page 2"]

    # Page 1 has a table, page 2 is scanned: selecting page 2 triggers SCANNED_NO_TABLES.
    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter()
    writer.add_page(PdfReader(io.BytesIO(_make_pdf_with_tables(1))).pages[0])
    writer.add_page(PdfReader(io.BytesIO(_make_scanned_pdf_bytes())).pages[0])
    combined_buf = io.BytesIO()
    writer.write(combined_buf)

    resp_scan = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed_scan.pdf", combined_buf.getvalue(), PDF_CT)},
        data={"pages": "2", "sheet_mode": "per_page", "ocr_mode": "off"},
    )
    assert resp_scan.status_code == 200
    assert resp_scan.headers["x-tables-found"] == "0"
    assert resp_scan.headers[notices.CODE_HEADER.lower()] == notices.SCANNED_NO_TABLES


def test_pdf_to_xlsx_rejects_over_budget_source_but_allows_selected_subset(client):
    from pypdf import PdfWriter

    writer = PdfWriter()
    for _ in range(350):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    resp_all = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("huge.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "all", "sheet_mode": "per_page"},
    )
    assert resp_all.status_code == 400
    assert "300" in resp_all.json()["detail"]

    resp_subset = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("huge.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "1-2", "sheet_mode": "per_page", "ocr_mode": "off"},
    )
    assert resp_subset.status_code == 200, resp_subset.text


# --- PDF to PPTX route -----------------------------------------------------------------


@pytest.mark.parametrize("mode", ["editable", "images"])
def test_pdf_to_pptx_converts_multipage_pdf_in_both_modes(client, mode):
    pdf_bytes = _make_text_pdf_bytes(pages=3)
    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", pdf_bytes, PDF_CT)},
        data={"mode": mode},
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith(PPTX_CT)
    assert "converted_deck.pptx" in response.headers["content-disposition"]

    prs = Presentation(io.BytesIO(response.content))
    assert len(prs.slides) == 3

    if mode == "editable":
        slide_texts = [
            " ".join(shape.text for shape in slide.shapes if shape.has_text_frame)
            for slide in prs.slides
        ]
        assert "Slide 1 Title" in slide_texts[0]
        assert "Slide 2 Title" in slide_texts[1]
        assert "Slide 3 Title" in slide_texts[2]
    else:
        for slide in prs.slides:
            assert len(slide.shapes) == 1


def test_pdf_to_pptx_rejects_invalid_mode_and_encrypted_pdf(client):
    resp_mode = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", _make_text_pdf_bytes(1), PDF_CT)},
        data={"mode": "invalid"},
    )
    assert resp_mode.status_code == 400
    assert "Invalid conversion mode" in resp_mode.json()["detail"]

    resp_enc = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("locked.pdf", _make_encrypted_pdf_bytes(), PDF_CT)},
    )
    assert resp_enc.status_code == 422
    assert resp_enc.json().get("code") == "ENCRYPTED_PDF"


def _make_mixed_table_and_text_pdf() -> bytes:
    from reportlab.platypus import PageBreak, Paragraph

    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=letter)
    data = [
        ["Region", "Revenue"],
        ["North", "$1000"],
    ]
    table = Table(data)
    table.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 1, colors.black),
                ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey),
            ]
        )
    )
    doc.build(
        [
            table,
            PageBreak(),
            Paragraph(
                "Quarterly narrative text without any table structure.",
                __import__(
                    "reportlab.lib.styles", fromlist=["getSampleStyleSheet"]
                ).getSampleStyleSheet()["Normal"],
            ),
        ]
    )
    return buf.getvalue()


def test_pdf_to_xlsx_mixed_table_and_text_pages_keep_text(client):
    resp = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed.pdf", _make_mixed_table_and_text_pdf(), PDF_CT)},
        data={"sheet_mode": "per_page"},
    )
    assert resp.status_code == 200, resp.text
    wb = openpyxl.load_workbook(io.BytesIO(resp.content))
    assert wb.sheetnames == ["Page 1", "Page 2 (text)"]
    values = [
        cell
        for row in wb["Page 2 (text)"].iter_rows(values_only=True)
        for cell in row
        if cell is not None
    ]
    assert any("Quarterly narrative text" in str(v) for v in values)


def test_pdf_to_pptx_editable_fallback_rasters_count_against_render_budget(tmp_path, monkeypatch):
    from app.config import settings
    from app.limits import RenderBudgetExceeded
    from app.tasks.pdf.presentation import pdf_to_pptx_task

    # Three vector-only pages (no text, no images): editable mode would rasterize
    # all three as full-page fallbacks, which must count against the render budget.
    pdf_buf = io.BytesIO()
    c = canvas.Canvas(pdf_buf, pagesize=letter)
    for _ in range(3):
        c.rect(72, 500, 200, 100, stroke=1, fill=0)
        c.showPage()
    c.save()

    src = tmp_path / "scans.pdf"
    src.write_bytes(pdf_buf.getvalue())
    monkeypatch.setattr(settings, "max_render_pages", 2)
    with pytest.raises(RenderBudgetExceeded):
        pdf_to_pptx_task(str(src), original_filename="scans.pdf", mode="editable")


def test_clean_cell_truncates_and_prefixes_formula_leads():
    from app.limits import MAX_EXCEL_CELL_CHARS
    from app.tasks.pdf.spreadsheet import _clean_cell

    assert len(_clean_cell("x" * (MAX_EXCEL_CELL_CHARS + 100))) == MAX_EXCEL_CELL_CHARS
    assert _clean_cell("+1+1").startswith("'")
    assert _clean_cell("@SUM(A1)").startswith("'")
    assert _clean_cell("=1+1").startswith("'")
    assert _clean_cell("-5") == "-5"


def test_pdf_to_xlsx_classifies_post_open_pdf_parser_errors_as_corrupt_pdf(tmp_path, monkeypatch):
    import pdfplumber
    from pdfminer.pdfparser import PDFSyntaxError

    from app.errors import InvalidRequest
    from app.tasks.pdf.spreadsheet import pdf_to_xlsx_task

    src = tmp_path / "valid.pdf"
    src.write_bytes(_make_mixed_table_and_text_pdf())

    def _raise_pdf_syntax(*_args, **_kwargs):
        raise PDFSyntaxError("Unexpected EOF in content stream")

    monkeypatch.setattr(pdfplumber, "open", _raise_pdf_syntax)
    with pytest.raises(InvalidRequest) as exc_info:
        pdf_to_xlsx_task(str(src), original_filename="valid.pdf")
    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "CORRUPT_PDF"


def test_pdf_to_xlsx_keeps_non_pdf_internal_errors_distinct(tmp_path, monkeypatch):
    import openpyxl

    from app.errors import InvalidRequest
    from app.tasks.pdf.spreadsheet import pdf_to_xlsx_task

    src = tmp_path / "valid.pdf"
    src.write_bytes(_make_mixed_table_and_text_pdf())

    def _raise_internal(*_args, **_kwargs):
        raise RuntimeError("openpyxl serialization bug")

    monkeypatch.setattr(openpyxl.Workbook, "save", _raise_internal)
    with pytest.raises(InvalidRequest) as exc_info:
        pdf_to_xlsx_task(str(src), original_filename="valid.pdf")
    assert exc_info.value.http_status == 400
    assert exc_info.value.code is None


def test_corrupt_pdf_classifier_excludes_password_permission_and_dependency_errors():
    from pdfminer.pdfdocument import PDFEncryptionError, PDFPasswordIncorrect, PDFSyntaxError
    from pdfplumber.utils.exceptions import MalformedPDFException, PdfminerException
    from pypdf.errors import (
        DependencyError,
        LimitReachedError,
        ParseError,
        PdfReadError,
        PdfStreamError,
        WrongPasswordError,
    )

    from app.tasks.pdf.encrypted import is_corrupt_pdf_error

    for corrupt in (
        PDFSyntaxError("bad syntax"),
        PdfReadError("bad read"),
        PdfStreamError("bad stream"),
        ParseError("bad parse"),
        MalformedPDFException("malformed"),
    ):
        assert is_corrupt_pdf_error(corrupt), type(corrupt).__name__
    for not_corrupt in (
        WrongPasswordError("wrong password"),
        PDFPasswordIncorrect("password"),
        PDFEncryptionError("encryption"),
        DependencyError("missing crypto"),
        LimitReachedError("limit"),
        PdfminerException("wrapped"),
        RuntimeError("internal"),
    ):
        assert not is_corrupt_pdf_error(not_corrupt), type(not_corrupt).__name__

    wrapped = RuntimeError("wrapper")
    wrapped.__cause__ = PDFSyntaxError("bad syntax")
    assert is_corrupt_pdf_error(wrapped)


def test_pdf_to_pptx_classifies_post_open_pdf_parser_errors_as_corrupt_pdf(tmp_path, monkeypatch):
    import pymupdf

    from app.errors import InvalidRequest
    from app.tasks.pdf.presentation import pdf_to_pptx_task

    src = tmp_path / "valid.pdf"
    src.write_bytes(_make_mixed_table_and_text_pdf())

    def _raise_file_data(*_args, **_kwargs):
        raise pymupdf.FileDataError("cannot parse page stream")

    monkeypatch.setattr(pymupdf.Page, "get_text", _raise_file_data)
    with pytest.raises(InvalidRequest) as exc_info:
        pdf_to_pptx_task(str(src), original_filename="valid.pdf", mode="editable")
    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "CORRUPT_PDF"


def test_pdf_to_pptx_keeps_non_pdf_internal_errors_distinct(tmp_path, monkeypatch):
    from pptx.presentation import Presentation as PresentationClass

    from app.errors import InvalidRequest
    from app.tasks.pdf.presentation import pdf_to_pptx_task

    src = tmp_path / "valid.pdf"
    src.write_bytes(_make_mixed_table_and_text_pdf())

    def _raise_internal(*_args, **_kwargs):
        raise RuntimeError("pptx packaging failure")

    monkeypatch.setattr(PresentationClass, "save", _raise_internal)
    with pytest.raises(InvalidRequest) as exc_info:
        pdf_to_pptx_task(str(src), original_filename="valid.pdf", mode="editable")
    assert exc_info.value.http_status == 400
    assert exc_info.value.code is None
