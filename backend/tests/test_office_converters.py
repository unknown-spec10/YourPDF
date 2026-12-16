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
    )
    assert response.status_code == 200
    assert response.headers["x-tables-found"] == "0"
    assert response.headers[notices.CODE_HEADER.lower()] == notices.SCANNED_NO_TABLES
    assert "OCR PDF" in response.headers[notices.NOTICE_HEADER.lower()]

    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    assert len(wb.sheetnames) == 1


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
        data={"pages": "2", "sheet_mode": "per_page"},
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
        data={"pages": "1-2", "sheet_mode": "per_page"},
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
