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


def test_xlsx_to_pdf_skips_openpyxl_when_using_default_layout(client):
    sample_pdf = _make_text_pdf_bytes(1)

    def _fake_convert(file_path: str, output_dir: str, **_kwargs) -> str:
        out_path = Path(output_dir) / f"{Path(file_path).stem}.pdf"
        out_path.write_bytes(sample_pdf)
        return str(out_path)

    with (
        patch("app.tasks.office_tasks.convert_office_to_pdf", side_effect=_fake_convert),
        patch("openpyxl.load_workbook", side_effect=AssertionError("should not rewrite default")),
    ):
        response = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("quarterly.xlsx", _make_xlsx_bytes(), XLSX_CT)},
        )

    assert response.status_code == 200
    assert response.content.startswith(b"%PDF-")


@pytest.mark.parametrize(
    "orientation, fit_to_page, expected_orientation, expected_fit_enabled, expected_width, expected_height",
    [
        ("landscape", "none", "landscape", None, None, None),
        ("portrait", "fit_columns", "portrait", True, 1, 0),
        ("auto", "fit_sheet", "default", True, 1, 1),
    ],
)
def test_xlsx_to_pdf_applies_openpyxl_page_setup_and_cleans_up_temp_copy(
    client,
    orientation,
    fit_to_page,
    expected_orientation,
    expected_fit_enabled,
    expected_width,
    expected_height,
):
    sample_pdf = _make_text_pdf_bytes(1)

    wb = openpyxl.Workbook()
    ws1 = wb.active
    ws1.title = "Visible"
    ws1.append(["A", "B", "C"])
    ws2 = wb.create_sheet("Hidden")
    ws2.sheet_state = "hidden"
    ws2.append(["X", "Y"])
    buf = io.BytesIO()
    wb.save(buf)
    wb.close()

    seen: dict[str, object] = {}

    def _fake_convert(file_path: str, output_dir: str, **_kwargs) -> str:
        seen["prepared_path"] = Path(file_path)
        loaded = openpyxl.load_workbook(file_path)
        try:
            seen["sheets"] = [
                {
                    "title": ws.title,
                    "state": ws.sheet_state,
                    "orientation": ws.page_setup.orientation,
                    "fit_to_page": ws.sheet_properties.pageSetUpPr.fitToPage,
                    "fit_to_width": ws.page_setup.fitToWidth,
                    "fit_to_height": ws.page_setup.fitToHeight,
                }
                for ws in loaded.worksheets
            ]
        finally:
            loaded.close()
        out_path = Path(output_dir) / f"{Path(file_path).stem}.pdf"
        out_path.write_bytes(sample_pdf)
        return str(out_path)

    with patch("app.tasks.office_tasks.convert_office_to_pdf", side_effect=_fake_convert):
        response = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("quarterly.xlsx", buf.getvalue(), XLSX_CT)},
            data={"orientation": orientation, "fit_to_page": fit_to_page},
        )

    assert response.status_code == 200
    assert response.content.startswith(b"%PDF-")
    assert not seen["prepared_path"].exists()

    sheets = seen["sheets"]
    assert len(sheets) == 2
    assert sheets[0]["state"] == "visible"
    assert sheets[1]["state"] == "hidden"
    for sheet in sheets:
        if expected_orientation == "default":
            assert sheet["orientation"] in (None, "default")
        else:
            assert sheet["orientation"] == expected_orientation
        if expected_fit_enabled is True:
            assert sheet["fit_to_page"] is True
            assert sheet["fit_to_width"] == expected_width
            assert sheet["fit_to_height"] == expected_height
        else:
            assert not sheet["fit_to_page"]


def test_xlsx_to_pdf_maps_corrupt_layout_to_http_400(client):
    # A worksheet missing the required <sheetData> element is rejected as 400.
    missing_sheet_data = _patch_zip(
        _make_xlsx_bytes(),
        {
            "xl/worksheets/sheet1.xml": (
                b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                b'<dimension ref="A1"/>'
                b"</worksheet>"
            )
        },
    )
    response_corrupt = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("missing-data.xlsx", missing_sheet_data, XLSX_CT)},
        data={"orientation": "landscape"},
    )
    assert response_corrupt.status_code == 400
    assert "could not be opened" in response_corrupt.json()["detail"].lower()


def test_xlsx_layout_preserves_charts_images_cdata_and_ecma376_order(client):
    from lxml import etree

    sample_pdf = _make_text_pdf_bytes(1)
    chart_bytes = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>'
    )
    drawing_bytes = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>'
    )
    png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
    sheet_xml = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        b'<dimension ref="A1:A1"/>'
        b'<sheetViews><sheetView workbookViewId="0"/></sheetViews>'
        b"<sheetData>"
        b'<row r="1"><c r="A1" t="inlineStr"><is><t><![CDATA[literal </sheetData> text]]></t></is></c></row>'
        b"</sheetData>"
        b'<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
        b"<headerFooter><oddHeader>Header</oddHeader></headerFooter>"
        b'<drawing r:id="rId1"/>'
        b"<extLst/>"
        b"</worksheet>"
    )
    enriched_xlsx = _patch_zip(
        _make_xlsx_bytes(),
        {
            "xl/worksheets/sheet1.xml": sheet_xml,
            "xl/charts/chart1.xml": chart_bytes,
            "xl/drawings/drawing1.xml": drawing_bytes,
            "xl/media/image1.png": png_bytes,
        },
    )

    captured: dict[str, bytes] = {}

    def _fake_convert(file_path: str, output_dir: str, **_kwargs) -> str:
        with zipfile.ZipFile(file_path, "r") as zf:
            captured["sheet1"] = zf.read("xl/worksheets/sheet1.xml")
            captured["chart1"] = zf.read("xl/charts/chart1.xml")
            captured["drawing1"] = zf.read("xl/drawings/drawing1.xml")
            captured["image1"] = zf.read("xl/media/image1.png")
        out_path = Path(output_dir) / f"{Path(file_path).stem}.pdf"
        out_path.write_bytes(sample_pdf)
        return str(out_path)

    with (
        patch("app.tasks.office_tasks.convert_office_to_pdf", side_effect=_fake_convert),
        patch("openpyxl.load_workbook", side_effect=AssertionError("must not call openpyxl")),
    ):
        response = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("charts.xlsx", enriched_xlsx, XLSX_CT)},
            data={"orientation": "landscape", "fit_to_page": "fit_columns"},
        )

    assert response.status_code == 200, response.text
    assert captured["chart1"] == chart_bytes
    assert captured["drawing1"] == drawing_bytes
    assert captured["image1"] == png_bytes

    root = etree.fromstring(captured["sheet1"])
    children = [etree.QName(child).localname for child in root]
    assert children.index("sheetPr") == 0
    assert children.index("sheetPr") < children.index("dimension") < children.index("sheetData")
    assert children.index("pageMargins") < children.index("pageSetup")
    assert children.index("pageSetup") < children.index("headerFooter")
    assert children.index("pageSetup") < children.index("drawing")
    assert children.index("pageSetup") < children.index("extLst")

    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    page_setup_pr = root.find("s:sheetPr/s:pageSetUpPr", ns)
    assert page_setup_pr is not None
    assert page_setup_pr.get("fitToPage") == "1"

    page_setup = root.find("s:pageSetup", ns)
    assert page_setup is not None
    assert page_setup.get("orientation") == "landscape"
    assert page_setup.get("fitToWidth") == "1"
    assert page_setup.get("fitToHeight") == "0"

    cell_text = root.find("s:sheetData/s:row/s:c/s:is/s:t", ns)
    assert cell_text is not None
    assert cell_text.text == "literal </sheetData> text"


def test_xlsx_layout_patcher_handles_prefixed_ns_and_self_closing_sheet_data(tmp_path):
    from lxml import etree

    from app.tasks.xlsx_layout import patch_xlsx_print_settings

    prefixed_sheet = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        b'<x:sheetPr><x:tabColor rgb="FF00FF00"/></x:sheetPr>'
        b"<x:sheetData/>"
        b'<x:pageSetup paperSize="9" orientation="portrait"/>'
        b"</x:worksheet>"
    )
    src_path = tmp_path / "prefixed.xlsx"
    out_path = tmp_path / "patched.xlsx"
    src_path.write_bytes(
        _patch_zip(_make_xlsx_bytes(), {"xl/worksheets/sheet1.xml": prefixed_sheet})
    )

    patch_xlsx_print_settings(
        str(src_path),
        str(out_path),
        orientation="landscape",
        fit_to_page="fit_sheet",
    )

    with zipfile.ZipFile(out_path, "r") as zf:
        root = etree.fromstring(zf.read("xl/worksheets/sheet1.xml"))

    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    sheet_pr = root.find("s:sheetPr", ns)
    assert sheet_pr is not None
    assert [etree.QName(c).localname for c in sheet_pr] == ["tabColor", "pageSetUpPr"]
    assert sheet_pr.find("s:pageSetUpPr", ns).get("fitToPage") == "1"

    page_setup = root.find("s:pageSetup", ns)
    assert page_setup is not None
    assert page_setup.get("paperSize") == "9"
    assert page_setup.get("orientation") == "landscape"
    assert page_setup.get("fitToWidth") == "1"
    assert page_setup.get("fitToHeight") == "1"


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

    layout_response = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("budget.xlsx", _make_xlsx_bytes(), XLSX_CT)},
        data={"orientation": "landscape", "fit_to_page": "fit_columns"},
    )
    if (
        layout_response.status_code == 400
        and "could not be converted" in layout_response.json().get("detail", "")
    ):
        pytest.skip("libreoffice-calc-nogui not installed on host")
    assert layout_response.status_code == 200, layout_response.text
    assert layout_response.content.startswith(b"%PDF-")

    import pymupdf

    doc = pymupdf.open(stream=layout_response.content, filetype="pdf")
    try:
        assert doc.page_count >= 1
        page = doc[0]
        assert page.rect.width > page.rect.height
    finally:
        doc.close()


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
    from app.tasks.pdf import (
        ocr as ocr_tasks,
        spreadsheet as spreadsheet_tasks,
        text as text_tasks,
    )

    seen: dict[str, object] = {}

    def _fail_layout(*args, **kwargs):
        raise AssertionError("layout inspection should be skipped when ocr_mode=always")

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["language"] = language
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_pdf_with_tables(1))

    monkeypatch.setattr(text_tasks, "_pdf_text_layout_with_status", _fail_layout)
    monkeypatch.setattr(spreadsheet_tasks, "_pdf_text_layout_with_scanned_pages", _fail_layout)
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


def test_pdf_to_xlsx_auto_layout_uses_scan_only_classification(client, monkeypatch):
    from app.tasks.pdf import spreadsheet as spreadsheet_tasks

    seen_kwargs: list[dict[str, object]] = []
    real_layout = spreadsheet_tasks._pdf_text_layout_with_scanned_pages

    def _spy_layout(file_path: str, **kwargs):
        seen_kwargs.append(kwargs)
        return real_layout(file_path, **kwargs)

    monkeypatch.setattr(spreadsheet_tasks, "_pdf_text_layout_with_scanned_pages", _spy_layout)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("tables.pdf", _make_pdf_with_tables(1), PDF_CT)},
        data={"ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert seen_kwargs == [{"validate_images": True, "distinguish_ocr": False}]


def test_pdf_to_pptx_auto_layout_uses_scan_only_classification(client, monkeypatch):
    from app.tasks.pdf.presentation import task as pptx_tasks

    seen_kwargs: list[dict[str, object]] = []
    real_layout = pptx_tasks._pdf_text_layout_with_scanned_pages

    def _spy_layout(file_path: str, **kwargs):
        seen_kwargs.append(kwargs)
        return real_layout(file_path, **kwargs)

    monkeypatch.setattr(pptx_tasks, "_pdf_text_layout_with_scanned_pages", _spy_layout)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", _make_text_pdf_bytes(1), PDF_CT)},
        data={"mode": "editable", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert seen_kwargs == [{"validate_images": True, "distinguish_ocr": False}]


def test_pdf_to_xlsx_ocr_mode_off_validates_images_and_skips_layout_classification(
    tmp_path, monkeypatch
):
    from app.tasks.pdf import spreadsheet as spreadsheet_tasks, text as text_tasks

    pdf_path = tmp_path / "tables.pdf"
    pdf_path.write_bytes(_make_pdf_with_tables(1))

    validated_paths: list[str] = []
    real_validate = spreadsheet_tasks.validate_pdf_embedded_images

    def _track_validate(path: str) -> None:
        validated_paths.append(path)
        real_validate(path)

    def _forbid_layout(*args, **kwargs):
        raise AssertionError("layout classification must not run when ocr_mode='off'")

    monkeypatch.setattr(spreadsheet_tasks, "validate_pdf_embedded_images", _track_validate)
    monkeypatch.setattr(text_tasks, "_pdf_text_layout", _forbid_layout)
    monkeypatch.setattr(text_tasks, "_pdf_text_layout_with_status", _forbid_layout)
    monkeypatch.setattr(spreadsheet_tasks, "_pdf_text_layout_with_scanned_pages", _forbid_layout)

    result = spreadsheet_tasks.pdf_to_xlsx_task(str(pdf_path), ocr_mode="off", preprocess=False)
    try:
        assert len(validated_paths) == 1
        assert result.tables_found >= 1
        assert result.ocr_applied is False
    finally:
        assert result.artifact is not None
        result.artifact.cleanup()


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


def test_pdf_to_xlsx_auto_mode_does_not_call_pypdf_extract_text(client, monkeypatch):
    """Auto OCR uses scanned page indices from PyMuPDF and never calls pypdf extract_text()."""
    from pypdf import PageObject, PdfReader, PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    mixed_reader = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf()))
    scan_page = PdfReader(io.BytesIO(_make_scanned_pdf_bytes())).pages[0]
    input_buf = io.BytesIO()
    writer = PdfWriter()
    writer.add_page(mixed_reader.pages[0])
    writer.add_page(scan_page)
    writer.write(input_buf)

    def _fail_extract_text(self, *args, **kwargs):
        raise AssertionError("pypdf PageObject.extract_text() must not be called in auto mode")

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        aligned = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf())).pages[0]
        out_writer = PdfWriter()
        out_writer.add_page(aligned)
        out_writer.add_page(aligned)
        with open(output_path, "wb") as fh:
            out_writer.write(fh)

    monkeypatch.setattr(PageObject, "extract_text", _fail_extract_text)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed_no_pypdf.pdf", input_buf.getvalue(), PDF_CT)},
        data={"sheet_mode": "per_page", "preprocess": "false", "ocr_mode": "auto"},
    )
    assert response.status_code == 200, response.text
    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    assert "Page 2" in wb.sheetnames
    assert "Page 1 (text)" in wb.sheetnames


def test_pdf_to_xlsx_subset_selection_maps_scanned_indices_on_mixed_pdf(client, monkeypatch):
    """Subset page selection maps 0-based scanned indices from selected_path to original pages."""
    from pypdf import PdfReader, PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    digital_page = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf())).pages[0]
    scan_page = PdfReader(io.BytesIO(_make_scanned_pdf_bytes())).pages[0]
    # 4-page PDF: Page 1 digital, Page 2 scan, Page 3 digital, Page 4 scan.
    input_buf = io.BytesIO()
    writer = PdfWriter()
    writer.add_page(digital_page)
    writer.add_page(scan_page)
    writer.add_page(digital_page)
    writer.add_page(scan_page)
    writer.write(input_buf)

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        aligned = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf())).pages[0]
        out_writer = PdfWriter()
        for _ in range(3):
            out_writer.add_page(aligned)
        with open(output_path, "wb") as fh:
            out_writer.write(fh)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed_subset.pdf", input_buf.getvalue(), PDF_CT)},
        data={"pages": "2,3,4", "sheet_mode": "per_page", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    # Pages 2 and 4 were scanned (text-table fallback); Page 3 was digital (kept text sheet).
    assert "Page 2" in wb.sheetnames
    assert "Page 4" in wb.sheetnames
    assert "Page 3 (text)" in wb.sheetnames


def test_pdf_to_xlsx_excludes_hidden_ocr_pages_from_text_table_fallback(client, monkeypatch):
    """Already-OCR'd pages with hidden text are excluded from scanned_pages in auto mode."""
    import pymupdf
    from pypdf import PdfReader, PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    # Page 1: hidden OCR text (render_mode=3), Page 2: scanned (no text), Page 3: digital text.
    doc = pymupdf.open()
    try:
        p0 = doc.new_page(width=400, height=400)
        p0.insert_text((72, 72), "Already OCRd hidden text", fontsize=14, render_mode=3)
        doc.new_page(width=400, height=400)
        p2 = doc.new_page(width=400, height=400)
        p2.insert_text((72, 72), "Digital page text", fontsize=14)
        mixed_ocr_bytes = doc.tobytes()
    finally:
        doc.close()

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        aligned = PdfReader(io.BytesIO(_make_borderless_aligned_table_pdf())).pages[0]
        out_writer = PdfWriter()
        for _ in range(3):
            out_writer.add_page(aligned)
        with open(output_path, "wb") as fh:
            out_writer.write(fh)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("mixed_hidden_ocr.pdf", mixed_ocr_bytes, PDF_CT)},
        data={"sheet_mode": "per_page", "preprocess": "false", "ocr_mode": "auto"},
    )
    assert response.status_code == 200, response.text
    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    # Only Page 2 was truly scanned; Page 1 (hidden OCR) and Page 3 (digital) stay text sheets.
    assert "Page 2" in wb.sheetnames
    assert "Page 1 (text)" in wb.sheetnames
    assert "Page 3 (text)" in wb.sheetnames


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
    body_all = resp_all.json()
    assert body_all.get("code") == "SOURCE_BUDGET_EXCEEDED"
    assert "300" in body_all["detail"]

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
    assert _clean_cell("+1+1") == "'+1+1"
    assert _clean_cell("@SUM(A1)") == "'@SUM(A1)"
    assert _clean_cell("=1+1") == "'=1+1"

    # Non-numeric leading-minus expressions and text must be escaped.
    for expr in (
        "-1+2+SUM(1,1)",
        '-HYPERLINK("https://example.com","click")',
        "-1+1",
        "- item",
        "--",
        "-",
    ):
        assert _clean_cell(expr) == f"'{expr}"

    # Plain negative numeric literals remain unescaped, including standard Excel forms.
    for number in (
        "-5",
        "-42.5",
        "-5.",
        "-.5",
        "-1,234.56",
        "-12.5%",
        "-1000",
        "-1e3",
        "-1.2E-4",
    ):
        assert _clean_cell(number) == number

    # ASCII digits only: non-ASCII digits must not bypass formula escaping.
    for expr in ("-\u0661\u0662", "-\uff11\uff12"):
        assert _clean_cell(expr) == f"'{expr}"

    # Prefixing happens before truncation so cell length limits still hold.
    long_expr = _clean_cell("-" + "a" * MAX_EXCEL_CELL_CHARS)
    assert len(long_expr) == MAX_EXCEL_CELL_CHARS
    assert long_expr.startswith("'")


def test_pdf_to_xlsx_escapes_non_numeric_leading_minus_cells(client):
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=letter)
    table = Table(
        [
            ["Label", "Value"],
            ["Formula", "-1+2+SUM(1,1)"],
            ["Number", "-42.5"],
            ["PlusFormula", "+1+1"],
        ]
    )
    table.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 1, colors.black)]))
    doc.build([table])

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("sample.pdf", buf.getvalue(), PDF_CT)},
        data={"sheet_mode": "per_page"},
    )
    assert response.status_code == 200, response.text

    wb = openpyxl.load_workbook(io.BytesIO(response.content), data_only=False)
    ws = wb.active
    rows = list(ws.iter_rows(values_only=True))
    values_by_label = {row[0]: row[1] for row in rows if row and len(row) >= 2}
    assert values_by_label["Formula"] == "'-1+2+SUM(1,1)"
    assert values_by_label["Number"] == "-42.5"
    assert values_by_label["PlusFormula"] == "'+1+1"


def test_pdf_to_xlsx_text_fallback_escapes_leading_minus_formulas(client):
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    c.setFont("Helvetica", 12)
    c.drawString(72, 720, "-1+1")
    c.drawString(72, 700, "-42.5")
    c.drawString(72, 680, "- item")
    c.showPage()
    c.save()

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("notes.pdf", buf.getvalue(), PDF_CT)},
        data={"sheet_mode": "per_page"},
    )
    assert response.status_code == 200, response.text

    wb = openpyxl.load_workbook(io.BytesIO(response.content), data_only=False)
    values = [
        cell
        for ws in wb.worksheets
        for row in ws.iter_rows(values_only=True)
        for cell in row
        if cell is not None
    ]
    assert "'-1+1" in values
    assert "-42.5" in values
    assert "'- item" in values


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
    from app.tasks.pdf.presentation.engine import convert

    src = tmp_path / "valid.pdf"
    src.write_bytes(_make_mixed_table_and_text_pdf())

    def _raise_file_data(*_args, **_kwargs):
        raise pymupdf.FileDataError("cannot parse page stream")

    monkeypatch.setattr(pymupdf.Page, "get_text", _raise_file_data)
    with pytest.raises(InvalidRequest) as exc_info:
        convert({"input_path": str(src), "mode": "editable"}, tmp_path / "out.pptx")
    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "CORRUPT_PDF"


def test_pdf_to_pptx_keeps_non_pdf_internal_errors_distinct(tmp_path, monkeypatch):
    from pptx.presentation import Presentation as PresentationClass

    from app.errors import InvalidRequest
    from app.tasks.pdf.presentation.engine import convert

    src = tmp_path / "valid.pdf"
    src.write_bytes(_make_mixed_table_and_text_pdf())

    def _raise_internal(*_args, **_kwargs):
        raise RuntimeError("pptx packaging failure")

    monkeypatch.setattr(PresentationClass, "save", _raise_internal)
    with pytest.raises(InvalidRequest) as exc_info:
        convert({"input_path": str(src), "mode": "editable"}, tmp_path / "out.pptx")
    assert exc_info.value.http_status == 400
    assert exc_info.value.code is None


# --- PDF to PPTX image limits and worker isolation -------------------------------------


def _make_pdf_with_flate_rgb_xobject(width: int, height: int) -> bytes:
    """Build a small 1-page PDF containing a FlateDecode RGB Image XObject of ``width x height``."""
    import zlib

    import pymupdf
    from PIL import Image

    # Solid black RGB stream compresses tightly (~20 KB for 8001x1000).
    raw_rgb = b"\x00" * (width * height * 3)
    compressed = zlib.compress(raw_rgb, level=9)

    placeholder = io.BytesIO()
    Image.new("RGB", (2, 2), (0, 0, 0)).save(placeholder, format="PNG")

    doc = pymupdf.open()
    try:
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 72), "Embedded image slide")
        page.insert_image(pymupdf.Rect(72, 500, 272, 600), stream=placeholder.getvalue())
        images = page.get_images(full=True)
        assert len(images) == 1
        img_xref = int(images[0][0])
        doc.update_object(
            img_xref,
            f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} "
            f"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode "
            f"/Length {len(compressed)} >>",
        )
        doc.update_stream(img_xref, compressed, compress=False)
        return doc.tobytes()
    finally:
        doc.close()


def _make_pdf_with_oversized_smask() -> bytes:
    """Build a 1-page PDF whose RGBA image has a /SMask wider than MAX_IMAGE_DIMENSION."""
    import pymupdf
    from PIL import Image

    from app.limits import MAX_IMAGE_DIMENSION

    rgba_buf = io.BytesIO()
    Image.new("RGBA", (32, 32), (255, 0, 0, 128)).save(rgba_buf, format="PNG")

    doc = pymupdf.open()
    try:
        page = doc.new_page(width=612, height=792)
        page.insert_image(pymupdf.Rect(72, 72, 200, 200), stream=rgba_buf.getvalue())
        smask_xref = 0
        for img_info in page.get_images(full=True):
            data = doc.extract_image(int(img_info[0]))
            smask_xref = int(data.get("smask") or 0)
            if smask_xref:
                break
        assert smask_xref, "expected RGBA image insertion to create an /SMask"
        doc.xref_set_key(smask_xref, "Width", str(MAX_IMAGE_DIMENSION + 1))
        return doc.tobytes()
    finally:
        doc.close()


def _make_multipage_pdf_with_distinct_images(pages: int = 3) -> bytes:
    """Build a multi-page PDF with text and one distinct PNG image per page."""
    import pymupdf
    from PIL import Image

    doc = pymupdf.open()
    try:
        for idx in range(pages):
            page = doc.new_page(width=612, height=792)
            page.insert_text((72, 72), f"Image Slide {idx + 1}")
            # Noise-like pixel pattern so each PNG has a non-trivial compressed size.
            img = Image.new("RGB", (120, 120))
            pixels = [
                ((x * 17 + idx * 53) % 256, (y * 31 + idx * 29) % 256, ((x ^ y) + idx * 71) % 256)
                for y in range(120)
                for x in range(120)
            ]
            img.putdata(pixels)
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            page.insert_image(pymupdf.Rect(72, 120, 272, 320), stream=buf.getvalue())
        return doc.tobytes()
    finally:
        doc.close()


@pytest.mark.parametrize("mode", ["editable", "images"])
def test_pdf_to_pptx_rejects_oversized_image_xobject(client, mode):
    """An 8001x1000 FlateDecode RGB Image XObject must fail with HTTP 400."""
    from app.limits import MAX_IMAGE_DIMENSION

    pdf_bytes = _make_pdf_with_flate_rgb_xobject(MAX_IMAGE_DIMENSION + 1, 1000)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("oversized.pdf", pdf_bytes, PDF_CT)},
        data={"mode": mode},
    )

    assert response.status_code == 400, response.text
    assert str(MAX_IMAGE_DIMENSION) in response.json()["detail"]


def test_pdf_to_pptx_rejects_oversized_smask(client):
    """An embedded image with an oversized /SMask must fail with HTTP 400."""
    from app.limits import MAX_IMAGE_DIMENSION

    pdf_bytes = _make_pdf_with_oversized_smask()

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("oversized_smask.pdf", pdf_bytes, PDF_CT)},
        data={"mode": "editable"},
    )

    assert response.status_code == 400, response.text
    assert str(MAX_IMAGE_DIMENSION) in response.json()["detail"]


def test_extract_image_stream_propagates_post_decode_dimension_rejection():
    """Post-decode check_dimensions must raise InvalidRequest rather than returning None."""
    from app.limits import MAX_IMAGE_DIMENSION
    from app.tasks.pdf.presentation.engine import _extract_image_stream

    class _FakeDoc:
        def extract_image(self, _xref: int) -> dict:
            return {
                "width": MAX_IMAGE_DIMENSION + 1,
                "height": 100,
                "ext": "png",
                "image": b"\x89PNG\r\n\x1a\n",
            }

    with pytest.raises(InvalidRequest, match=str(MAX_IMAGE_DIMENSION)):
        _extract_image_stream(_FakeDoc(), 1)


def test_pdf_to_pptx_enforces_cumulative_byte_and_count_budgets(tmp_path):
    """Cumulative max_bytes and max_images caps bound embedded media across slides."""
    from app.tasks.pdf.presentation import pdf_to_pptx_task

    pdf_bytes = _make_multipage_pdf_with_distinct_images(pages=3)

    # First confirm baseline embeds all 3 images.
    src_all = tmp_path / "all.pdf"
    src_all.write_bytes(pdf_bytes)
    art_all = pdf_to_pptx_task(str(src_all), original_filename="all.pdf", mode="editable")
    try:
        with zipfile.ZipFile(art_all.path, "r") as zf:
            all_media = [name for name in zf.namelist() if name.startswith("ppt/media/")]
            media_sizes = [zf.getinfo(name).file_size for name in all_media]
    finally:
        art_all.cleanup()
    assert len(all_media) == 3
    assert art_all.metadata.get("notice_code") is None

    # Cap max_bytes to allow only the first image (strictly less than first two combined).
    byte_cap = media_sizes[0] + 50
    assert byte_cap < media_sizes[0] + media_sizes[1]
    src_bytes = tmp_path / "capped_bytes.pdf"
    src_bytes.write_bytes(pdf_bytes)
    art_bytes = pdf_to_pptx_task(
        str(src_bytes),
        original_filename="capped_bytes.pdf",
        mode="editable",
        max_bytes=byte_cap,
    )
    try:
        with zipfile.ZipFile(art_bytes.path, "r") as zf:
            capped_media = [name for name in zf.namelist() if name.startswith("ppt/media/")]
            total_media_bytes = sum(zf.getinfo(name).file_size for name in capped_media)
        prs = Presentation(art_bytes.path)
        assert len(prs.slides) == 3
        slide_texts = [
            " ".join(shape.text for shape in slide.shapes if shape.has_text_frame)
            for slide in prs.slides
        ]
        assert "Image Slide 1" in slide_texts[0]
        assert "Image Slide 3" in slide_texts[2]
    finally:
        art_bytes.cleanup()
    assert len(capped_media) == 1
    assert total_media_bytes <= byte_cap
    assert art_bytes.metadata.get("notice_code") == notices.IMAGES_SIZE_TRUNCATED

    # Cap max_images to 2 across all slides.
    src_count = tmp_path / "capped_count.pdf"
    src_count.write_bytes(pdf_bytes)
    art_count = pdf_to_pptx_task(
        str(src_count),
        original_filename="capped_count.pdf",
        mode="editable",
        max_images=2,
    )
    try:
        with zipfile.ZipFile(art_count.path, "r") as zf:
            count_media = [name for name in zf.namelist() if name.startswith("ppt/media/")]
    finally:
        art_count.cleanup()
    assert len(count_media) == 2
    assert art_count.metadata.get("notice_code") == notices.IMAGES_TRUNCATED


def test_pdf_to_pptx_emits_truncation_notice_header(client, monkeypatch):
    from app.routers import pdf as pdf_router
    from app.tasks.pdf.presentation import pdf_to_pptx_task as real_task

    pdf_bytes = _make_multipage_pdf_with_distinct_images(pages=2)

    def wrapped(*args, **kwargs):
        kwargs["max_images"] = 1
        return real_task(*args, **kwargs)

    monkeypatch.setattr(pdf_router, "pdf_to_pptx_task", wrapped)
    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", pdf_bytes, PDF_CT)},
        data={"mode": "editable"},
    )
    assert response.status_code == 200, response.text
    assert response.headers[notices.CODE_HEADER.lower()] == notices.IMAGES_TRUNCATED
    assert notices.NOTICE_HEADER.lower() in response.headers


def test_pdf_to_pptx_http_render_budget_rejects_scanned_editable(client, monkeypatch):
    from app.config import settings

    # Three vector-only pages: editable fallback rasters exceed max_render_pages=2.
    pdf_buf = io.BytesIO()
    c = canvas.Canvas(pdf_buf, pagesize=letter)
    for _ in range(3):
        c.rect(72, 500, 200, 100, stroke=1, fill=0)
        c.showPage()
    c.save()
    monkeypatch.setattr(settings, "max_render_pages", 2)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("scans.pdf", pdf_buf.getvalue(), PDF_CT)},
        data={"mode": "editable"},
    )
    assert response.status_code == 400, response.text


def test_pdf_to_pptx_worker_timeout_propagates_as_504(client, monkeypatch):
    """A WorkerTimeout from pdf_pptx_worker must propagate as HTTP 504."""
    from app.tasks.pdf.presentation import task as presentation_task
    from app.workers.runner import WorkerTimeout

    def _timeout(*_args, **_kwargs):
        raise WorkerTimeout("Processing timed out.", code="PROCESSING_TIMEOUT")

    monkeypatch.setattr(presentation_task, "run_json_worker", _timeout)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", _make_text_pdf_bytes(1), PDF_CT)},
        data={"mode": "editable"},
    )

    assert response.status_code == 504, response.text
    assert response.json().get("code") == "PROCESSING_TIMEOUT"


def _make_shared_image_pdf_bytes(pages: int = 3) -> bytes:
    import pymupdf
    from PIL import Image

    img_buf = io.BytesIO()
    Image.new("RGB", (120, 80), (40, 120, 200)).save(img_buf, format="PNG")
    img_bytes = img_buf.getvalue()

    doc = pymupdf.open()
    shared_xref = 0
    for idx in range(1, pages + 1):
        page = doc.new_page(width=612, height=792)
        if shared_xref == 0:
            shared_xref = page.insert_image(pymupdf.Rect(72, 72, 272, 172), stream=img_bytes)
        else:
            page.insert_image(pymupdf.Rect(72, 72, 272, 172), xref=shared_xref)
        page.insert_text((72, 240), f"Slide {idx} shared logo", fontsize=14)
    out = doc.tobytes()
    doc.close()
    return out


def test_pdf_to_pptx_caches_shared_image_xrefs_across_slides(tmp_path):
    import pymupdf
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    from app.tasks.pdf.presentation.engine import convert

    src = tmp_path / "shared.pdf"
    src.write_bytes(_make_shared_image_pdf_bytes(pages=4))
    out = tmp_path / "shared.pptx"

    orig_extract = pymupdf.Document.extract_image
    extracted_xrefs: list[int] = []

    def spy_extract(self, xref, *args, **kwargs):
        extracted_xrefs.append(xref)
        return orig_extract(self, xref, *args, **kwargs)

    with patch.object(pymupdf.Document, "extract_image", spy_extract):
        meta = convert({"input_path": str(src), "mode": "editable"}, out)

    assert meta["notice_code"] is None
    assert len(extracted_xrefs) == 1
    prs = Presentation(str(out))
    assert len(prs.slides) == 4
    for idx, slide in enumerate(prs.slides, start=1):
        pictures = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
        assert len(pictures) == 1
        text = " ".join(s.text for s in slide.shapes if s.has_text_frame)
        assert f"Slide {idx} shared logo" in text


def test_pdf_to_pptx_caches_failed_image_extraction_and_skips_unplaced_xrefs(tmp_path):
    import pymupdf

    from app.tasks.pdf.presentation.engine import convert

    # Corrupt/failed extraction is cached as None so retries are skipped across slides.
    src_corrupt = tmp_path / "corrupt_img.pdf"
    src_corrupt.write_bytes(_make_shared_image_pdf_bytes(pages=3))
    failed_calls: list[int] = []

    def failing_extract(self, xref, *args, **kwargs):
        failed_calls.append(xref)
        raise RuntimeError("corrupt image stream")

    with patch.object(pymupdf.Document, "extract_image", failing_extract):
        convert({"input_path": str(src_corrupt), "mode": "editable"}, tmp_path / "corrupt.pptx")
    assert len(failed_calls) == 1
    prs = Presentation(str(tmp_path / "corrupt.pptx"))
    assert len(prs.slides) == 3

    # Images without visible rects on any page are not extracted or cached.
    src_unplaced = tmp_path / "unplaced_img.pdf"
    src_unplaced.write_bytes(_make_shared_image_pdf_bytes(pages=3))
    extract_calls: list[int] = []

    def spy_extract(self, xref, *args, **kwargs):
        extract_calls.append(xref)
        return None

    with (
        patch.object(pymupdf.Page, "get_image_rects", lambda self, *a, **kw: []),
        patch.object(pymupdf.Document, "extract_image", spy_extract),
    ):
        convert(
            {"input_path": str(src_unplaced), "mode": "editable"},
            tmp_path / "unplaced.pptx",
        )
    assert extract_calls == []


def test_pdf_to_pptx_editable_parses_page_text_once_without_image_preservation(tmp_path):
    import pymupdf

    from app.tasks.pdf.presentation.engine import convert

    src = tmp_path / "deck.pdf"
    src.write_bytes(_make_shared_image_pdf_bytes(pages=3))
    out = tmp_path / "deck.pptx"

    orig_get_text = pymupdf.Page.get_text
    calls: list[tuple[int, str, int | None]] = []

    def spy_get_text(self, option="text", *args, **kwargs):
        calls.append((self.number, option, kwargs.get("flags")))
        return orig_get_text(self, option, *args, **kwargs)

    expected_flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    with patch.object(pymupdf.Page, "get_text", spy_get_text):
        convert({"input_path": str(src), "mode": "editable"}, out)

    assert calls == [
        (0, "dict", expected_flags),
        (1, "dict", expected_flags),
        (2, "dict", expected_flags),
    ]
    prs = Presentation(str(out))
    assert len(prs.slides) == 3


def test_pdf_to_pptx_whitespace_only_text_counts_as_fallback_for_render_budget(
    tmp_path, monkeypatch
):
    from app.config import settings
    from app.limits import RenderBudgetExceeded
    from app.tasks.pdf.presentation import pdf_to_pptx_task

    pdf_buf = io.BytesIO()
    c = canvas.Canvas(pdf_buf, pagesize=letter)
    for _ in range(3):
        c.setFont("Helvetica", 12)
        c.drawString(72, 700, "     ")
        c.showPage()
    c.save()

    src = tmp_path / "whitespace.pdf"
    src.write_bytes(pdf_buf.getvalue())
    monkeypatch.setattr(settings, "max_render_pages", 2)
    with pytest.raises(RenderBudgetExceeded):
        pdf_to_pptx_task(str(src), original_filename="whitespace.pdf", mode="editable")


# --- PDF to PPTX page range slicing and inline OCR -------------------------------------


@pytest.mark.parametrize("mode", ["editable", "images"])
def test_pdf_to_pptx_pages_slicing_in_both_modes(client, mode):
    pdf_bytes = _make_text_pdf_bytes(pages=4)
    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", pdf_bytes, PDF_CT)},
        data={"mode": mode, "pages": "4, 2, 2"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "0"

    prs = Presentation(io.BytesIO(response.content))
    assert len(prs.slides) == 2
    if mode == "editable":
        slide_texts = [
            " ".join(shape.text for shape in slide.shapes if shape.has_text_frame)
            for slide in prs.slides
        ]
        assert "Slide 2 Title" in slide_texts[0]
        assert "Slide 4 Title" in slide_texts[1]
        assert "Slide 1 Title" not in " ".join(slide_texts)
        assert "Slide 3 Title" not in " ".join(slide_texts)


@pytest.mark.parametrize("bad_pages", ["1--3", "-2", "99", "abc"])
def test_pdf_to_pptx_rejects_invalid_page_range(client, bad_pages):
    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", _make_text_pdf_bytes(pages=3), PDF_CT)},
        data={"mode": "editable", "pages": bad_pages},
    )
    assert response.status_code == 400, response.text


def test_pdf_to_pptx_images_mode_bypasses_ocr(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    def _fail_if_called(*args, **kwargs):
        raise AssertionError("OCR must not run when mode is images")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_called)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"mode": "images"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "0"
    prs = Presentation(io.BytesIO(response.content))
    assert len(prs.slides) == 1


def test_pdf_to_pptx_images_mode_validates_ocr_options(client):
    bad_language = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"mode": "images", "language": "not-a-valid-lang"},
    )
    assert bad_language.status_code == 400, bad_language.text

    bad_preprocess = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("scan.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"mode": "images", "ocr_mode": "always", "preprocess": "true"},
    )
    assert bad_preprocess.status_code == 400, bad_preprocess.text


def test_pdf_to_pptx_editable_rejects_preprocess_with_always_ocr(client):
    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", _make_text_pdf_bytes(1), PDF_CT)},
        data={"mode": "editable", "ocr_mode": "always", "preprocess": "true"},
    )
    assert response.status_code == 400, response.text
    assert "clean" in response.json()["detail"].lower()


def _make_ocred_scan_pdf_bytes(text: str = "Recognized OCR Slide Heading") -> bytes:
    """Create a 1-page PDF with both a full-page scan image and an OCR text layer."""
    import pymupdf
    from PIL import Image

    img_buf = io.BytesIO()
    Image.new("RGB", (400, 300), (245, 245, 245)).save(img_buf, format="PNG")

    doc = pymupdf.open()
    try:
        page = doc.new_page(width=612, height=792)
        page.insert_image(page.rect, stream=img_buf.getvalue())
        page.insert_text((72, 120), text, fontsize=22, render_mode=3)
        return doc.tobytes()
    finally:
        doc.close()


def test_pdf_to_pptx_editable_ocr_extracts_text_without_duplicating_scan_image(client, monkeypatch):
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan import task as enhance_task_mod
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    seen: dict[str, object] = {}
    ocr_output_bytes = _make_ocred_scan_pdf_bytes("Q3 Board Review OCR Text")

    def _fake_enhance(file_path, *, options, keep_input=False):
        seen["enhance_called"] = True
        return EnhanceScanResult(
            data=Path(file_path).read_bytes(),
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=0,
            max_deskew_deg=0.75,
            signatures_invalidated=False,
        )

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["ocr_mode"] = ocr_mode
        seen["language"] = language
        seen["lossless"] = lossless
        Path(output_path).write_bytes(ocr_output_bytes)

    monkeypatch.setattr(enhance_task_mod, "enhance_scan_task", _fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("scanned_deck.pdf", _make_scanned_pdf_bytes(), PDF_CT)},
        data={"mode": "editable"},
    )
    assert response.status_code == 200, response.text
    assert seen["enhance_called"] is True
    assert seen["ocr_mode"] == "skip"
    assert seen["language"] == "eng"
    assert seen["lossless"] is True

    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-enhance-mode"] == "ocr_clean"
    assert response.headers["x-pages-processed"] == "1"
    assert response.headers["x-max-deskew-deg"] == "0.75"
    assert response.headers[notices.CODE_HEADER.lower()] == notices.OCR_APPLIED
    assert "OCR" in response.headers[notices.NOTICE_HEADER.lower()]

    prs = Presentation(io.BytesIO(response.content))
    assert len(prs.slides) == 1
    slide = prs.slides[0]
    pictures = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
    assert pictures == []
    slide_text = " ".join(s.text for s in slide.shapes if s.has_text_frame)
    assert "Q3 Board Review OCR Text" in slide_text


def test_pdf_to_pptx_mixed_pdf_preserves_digital_images_and_ocrs_scanned_pages(client, monkeypatch):
    import pymupdf
    from PIL import Image
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    from app.tasks.pdf import ocr as ocr_tasks

    img_buf = io.BytesIO()
    Image.new("RGB", (120, 80), (40, 120, 200)).save(img_buf, format="PNG")
    img_bytes = img_buf.getvalue()

    # Build a 2-page mixed PDF: page 1 digital (text + logo image), page 2 scanned (image only).
    mixed = pymupdf.open()
    p1 = mixed.new_page(width=612, height=792)
    p1.insert_image(pymupdf.Rect(72, 72, 220, 150), stream=img_bytes)
    p1.insert_text((72, 220), "Digital Slide 1", fontsize=18)
    p2 = mixed.new_page(width=612, height=792)
    p2.insert_image(p2.rect, stream=img_bytes)
    mixed_bytes = mixed.tobytes()
    mixed.close()

    # Simulated OCR output keeps page 1 intact and adds invisible OCR text to page 2.
    ocred = pymupdf.open(stream=mixed_bytes, filetype="pdf")
    ocred[1].insert_text((72, 200), "Scanned Slide 2 OCR", fontsize=18, render_mode=3)
    ocred_bytes = ocred.tobytes()
    ocred.close()

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        Path(output_path).write_bytes(ocred_bytes)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("mixed_deck.pdf", mixed_bytes, PDF_CT)},
        data={"mode": "editable", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"

    prs = Presentation(io.BytesIO(response.content))
    assert len(prs.slides) == 2

    # Slide 1 (digital) keeps its embedded logo image + text.
    s1_pics = [s for s in prs.slides[0].shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
    assert len(s1_pics) == 1
    assert "Digital Slide 1" in " ".join(s.text for s in prs.slides[0].shapes if s.has_text_frame)

    # Slide 2 (scanned + OCR'd) has editable OCR text without duplicating the full-page scan image.
    s2_pics = [s for s in prs.slides[1].shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
    assert s2_pics == []
    assert "Scanned Slide 2 OCR" in " ".join(
        s.text for s in prs.slides[1].shapes if s.has_text_frame
    )


def test_pdf_to_pptx_editable_always_ocr_preserves_logo_on_scanned_page(client, monkeypatch):
    import pymupdf
    from PIL import Image
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    from app.tasks.pdf import ocr as ocr_tasks

    scan_buf = io.BytesIO()
    Image.new("RGB", (400, 500), (245, 245, 245)).save(scan_buf, format="PNG")
    logo_buf = io.BytesIO()
    Image.new("RGB", (60, 30), (200, 30, 30)).save(logo_buf, format="PNG")

    doc = pymupdf.open()
    try:
        page = doc.new_page(width=612, height=792)
        page.insert_image(page.rect, stream=scan_buf.getvalue())
        page.insert_image(pymupdf.Rect(500, 40, 560, 70), stream=logo_buf.getvalue())
        scanned_bytes = doc.tobytes()
    finally:
        doc.close()

    ocred = pymupdf.open(stream=scanned_bytes, filetype="pdf")
    try:
        ocred[0].insert_text((72, 200), "Forced OCR Slide Heading", fontsize=18, render_mode=3)
        ocred_bytes = ocred.tobytes()
    finally:
        ocred.close()

    seen: dict[str, object] = {}

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(ocred_bytes)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("always_scan.pdf", scanned_bytes, PDF_CT)},
        data={
            "mode": "editable",
            "ocr_mode": "always",
            "preprocess": "false",
            "language": "eng",
        },
    )
    assert response.status_code == 200, response.text
    assert seen["ocr_mode"] == "force"
    assert response.headers["x-ocr-applied"] == "1"
    prs = Presentation(io.BytesIO(response.content))
    slide = prs.slides[0]
    pictures = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
    # The full-page scan image is skipped, but the small logo remains.
    assert len(pictures) == 1
    assert "Forced OCR Slide Heading" in " ".join(s.text for s in slide.shapes if s.has_text_frame)


def test_pdf_to_pptx_subset_selection_passes_render_budget(client, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "max_render_pages", 2)
    pdf_bytes = _make_text_pdf_bytes(pages=4)

    resp_all = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", pdf_bytes, PDF_CT)},
        data={"mode": "images", "pages": "all"},
    )
    assert resp_all.status_code == 400, resp_all.text

    resp_subset = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("deck.pdf", pdf_bytes, PDF_CT)},
        data={"mode": "images", "pages": "1-2"},
    )
    assert resp_subset.status_code == 200, resp_subset.text
    prs = Presentation(io.BytesIO(resp_subset.content))
    assert len(prs.slides) == 2


@pytest.mark.parametrize("ocr_mode", ["auto", "always"])
def test_pdf_to_xlsx_enforces_render_budget_before_inline_ocr(client, monkeypatch, ocr_mode):
    from pypdf import PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    ocr_called = False

    def _fail_if_ocr_called(*args, **kwargs):
        nonlocal ocr_called
        ocr_called = True
        raise AssertionError("ocrmypdf must not be invoked when render budget is exceeded")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_ocr_called)

    writer = PdfWriter()
    for _ in range(101):
        writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("scan_101.pdf", buf.getvalue(), PDF_CT)},
        data={"pages": "all", "ocr_mode": ocr_mode, "preprocess": "false"},
    )
    assert response.status_code == 400, response.text
    assert "limit is 100" in response.json()["detail"].lower()
    assert not ocr_called


@pytest.mark.parametrize("ocr_mode", ["auto", "off"])
def test_pdf_to_xlsx_allows_over_render_budget_digital_pdf_without_ocr(
    client, monkeypatch, ocr_mode
):
    from app.config import settings
    from app.tasks.pdf import ocr as ocr_tasks

    def _fail_if_ocr_called(*args, **kwargs):
        raise AssertionError("ocrmypdf must not run for digital PDFs")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_ocr_called)
    monkeypatch.setattr(settings, "max_render_pages", 2)

    pdf_bytes = _make_text_pdf_bytes(pages=3)
    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("digital_over_budget.pdf", pdf_bytes, PDF_CT)},
        data={"pages": "all", "ocr_mode": ocr_mode, "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "0"


def test_pdf_to_xlsx_allows_selected_subset_within_render_budget_for_ocr(client, monkeypatch):
    from pypdf import PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    writer = PdfWriter()
    for _ in range(101):
        writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)

    ocred_subset = _make_text_pdf_bytes(pages=2)
    called_with_pages: list[int] = []

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        from pypdf import PdfReader

        called_with_pages.append(len(PdfReader(input_path).pages))
        Path(output_path).write_bytes(ocred_subset)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = client.post(
        "/api/v1/pdf-to-xlsx",
        files={"file": ("scan_101.pdf", buf.getvalue(), PDF_CT)},
        data={"pages": "1-2", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"
    assert called_with_pages == [2]


def test_pdf_to_pptx_mixed_pdf_over_render_budget_keeps_slides_unit(client, monkeypatch):
    from app.config import settings
    from app.tasks.pdf import ocr as ocr_tasks

    def _fail_if_ocr_called(*args, **kwargs):
        raise AssertionError("ocrmypdf must not run when subset exceeds render budget")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_ocr_called)
    monkeypatch.setattr(settings, "max_render_pages", 2)

    pdf_buf = io.BytesIO()
    c = canvas.Canvas(pdf_buf, pagesize=letter)
    c.setFont("Helvetica", 12)
    c.drawString(72, 700, "Digital slide 1")
    c.showPage()
    c.setFont("Helvetica", 12)
    c.drawString(72, 700, "Digital slide 2")
    c.showPage()
    c.rect(72, 500, 200, 100, stroke=1, fill=0)
    c.showPage()
    c.save()

    response = client.post(
        "/api/v1/pdf-to-pptx",
        files={"file": ("mixed.pdf", pdf_buf.getvalue(), PDF_CT)},
        data={"mode": "editable", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 400, response.text
    detail = response.json()["detail"].lower()
    assert "slides" in detail
    assert "limit is 2" in detail


def test_run_inline_ocr_defense_in_depth_enforces_render_budget(tmp_path, monkeypatch):
    from pypdf import PdfWriter

    from app.config import settings
    from app.limits import RenderBudgetExceeded
    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.inline_ocr import run_inline_ocr

    def _fail_if_ocr_called(*args, **kwargs):
        raise AssertionError("ocrmypdf must not be invoked when render budget is exceeded")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_ocr_called)
    monkeypatch.setattr(settings, "max_render_pages", 2)

    writer = PdfWriter()
    for _ in range(3):
        writer.add_blank_page(width=612, height=792)
    src = tmp_path / "three_pages.pdf"
    with open(src, "wb") as f:
        writer.write(f)

    # Without page_count, run_inline_ocr inspects input_path directly and rejects before OCR.
    with pytest.raises(RenderBudgetExceeded, match="limit is 2"):
        with run_inline_ocr(
            str(src),
            str(tmp_path),
            should_run=True,
            ocr_mode="auto",
            preprocess=True,
            language="eng",
        ):
            pass

    # A non-default budget unit is reported in the error copy.
    with pytest.raises(RenderBudgetExceeded, match="slides"):
        with run_inline_ocr(
            str(src),
            str(tmp_path),
            should_run=True,
            ocr_mode="auto",
            preprocess=False,
            language="eng",
            budget_unit="slides",
        ):
            pass

    # When should_run is False, the render budget is not enforced.
    with run_inline_ocr(
        str(src),
        str(tmp_path),
        should_run=False,
        ocr_mode="auto",
        preprocess=False,
        language="eng",
    ) as outcome:
        assert outcome.source_path == str(src)
        assert not outcome.ocr_applied
