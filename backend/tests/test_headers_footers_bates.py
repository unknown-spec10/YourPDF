"""Tests for unified Headers, Footers, and Bates Numbering (single-pass & batch)."""

from __future__ import annotations

import io
import json
import zipfile
from datetime import datetime

from pypdf import PdfReader, PdfWriter

from app.limits import MAX_BATCH_FILES
from app.tasks.pdf.annotate import _format_page_number
from app.tasks.pdf.workflow_spec import validate_steps


def _make_pdf(pages: int = 1, width: float = 612, height: float = 792, rotate: int = 0) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        page = writer.add_blank_page(width=width, height=height)
        if rotate:
            page.rotate(rotate)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _extract_text_positions(page) -> list[tuple[str, float, float]]:
    items: list[tuple[str, float, float]] = []

    def visit(text, cm, tm, font_dict, size):
        cleaned = text.strip()
        if cleaned:
            x = tm[4] * cm[0] + tm[5] * cm[2] + cm[4]
            y = tm[4] * cm[1] + tm[5] * cm[3] + cm[5]
            items.append((cleaned, x, y))

    page.extract_text(visitor_text=visit)
    return items


def test_format_page_number_all_tokens_and_safe_braces():
    out = _format_page_number(
        "{bates} | {n:04d} of {total} | {date} | {filename} | #{file_n} | {unknown} {",
        7,
        25,
        bates_prefix="EXH-",
        bates_suffix="-CONF",
        bates_digits=6,
        date_str="2026-12-18",
        filename="Discovery_{n}_Packet",
        file_n=3,
    )
    assert (
        out == "EXH-000007-CONF | 0007 of 25 | 2026-12-18 | Discovery_{n}_Packet | #3 | {unknown} {"
    )


def test_add_page_numbers_all_six_slots_normal_and_rotated(client):
    slots = {
        "top-left": "TL-Header",
        "top-center": "TC-Header",
        "top-right": "TR-Header",
        "bottom-left": "BL-Footer",
        "bottom-center": "BC-Footer",
        "bottom-right": "BR-Footer",
    }

    # Normal Letter page (612 x 792)
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("report.pdf", _make_pdf(pages=1), "application/pdf")},
        data={"slots": json.dumps(slots), "margin": "36"},
    )
    assert resp.status_code == 200, resp.text
    page = PdfReader(io.BytesIO(resp.content)).pages[0]
    text = page.extract_text() or ""
    for expected in slots.values():
        assert expected in text

    positions = {label: (x, y) for label, x, y in _extract_text_positions(page)}
    assert positions["TL-Header"][1] > 700
    assert positions["TC-Header"][1] > 700
    assert positions["TR-Header"][1] > 700
    assert positions["BL-Footer"][1] < 100
    assert positions["BC-Footer"][1] < 100
    assert positions["BR-Footer"][1] < 100
    assert positions["TL-Header"][0] < positions["TC-Header"][0] < positions["TR-Header"][0]
    assert positions["BL-Footer"][0] < positions["BC-Footer"][0] < positions["BR-Footer"][0]

    # Rotated 90-degree page
    rot_resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("rotated.pdf", _make_pdf(pages=1, rotate=90), "application/pdf")},
        data={"slots": json.dumps(slots), "margin": "36"},
    )
    assert rot_resp.status_code == 200, rot_resp.text
    rot_text = PdfReader(io.BytesIO(rot_resp.content)).pages[0].extract_text() or ""
    for expected in slots.values():
        assert expected in rot_text


def test_add_page_numbers_tokens_bates_date_filename_and_120_chars(client):
    long_header = "A" * 120
    today_iso = datetime.now().strftime("%Y-%m-%d")
    slots = {
        "top-left": long_header,
        "top-right": "{date}",
        "bottom-left": "{filename} (#{file_n})",
        "bottom-right": "{bates} ({n:03d}/{total}) {literal}",
    }
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("Q3_Compliance_Report.pdf", _make_pdf(pages=2), "application/pdf")},
        data={
            "slots": json.dumps(slots),
            "bates_prefix": "EXH-",
            "bates_suffix": "",
            "bates_digits": "6",
            "date_format": "YYYY-MM-DD",
            "file_n": "2",
            "start_number": "1",
        },
    )
    assert resp.status_code == 200, resp.text
    reader = PdfReader(io.BytesIO(resp.content))
    p1 = reader.pages[0].extract_text() or ""
    p2 = reader.pages[1].extract_text() or ""
    assert long_header in p1
    assert today_iso in p1
    assert "Q3_Compliance_Report (#2)" in p1
    assert "EXH-000001 (001/2) {literal}" in p1
    assert "EXH-000002 (002/2) {literal}" in p2


def test_add_page_numbers_facing_mirrors_multiple_slots(client):
    slots = {
        "top-right": "OUTER-TOP",
        "bottom-right": "OUTER-BOT",
        "bottom-center": "CENTER-BOT",
    }
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("book.pdf", _make_pdf(pages=2), "application/pdf")},
        data={"slots": json.dumps(slots), "page_mode": "facing", "margin": "36"},
    )
    assert resp.status_code == 200, resp.text
    reader = PdfReader(io.BytesIO(resp.content))
    p1_pos = {label: (x, y) for label, x, y in _extract_text_positions(reader.pages[0])}
    p2_pos = {label: (x, y) for label, x, y in _extract_text_positions(reader.pages[1])}
    # Page 1 (odd): outer zones on right (> 400)
    assert p1_pos["OUTER-TOP"][0] > 400
    assert p1_pos["OUTER-BOT"][0] > 400
    # Page 2 (even): outer zones mirrored to left (< 120), center stays centered (~250-360)
    assert p2_pos["OUTER-TOP"][0] < 120
    assert p2_pos["OUTER-BOT"][0] < 120
    assert 200 < p2_pos["CENTER-BOT"][0] < 400


def test_add_page_numbers_slots_validation_errors(client):
    bad_payloads = [
        {"slots": "{}"},
        {"slots": json.dumps({"top-left": "   ", "bottom-right": ""})},
        {"slots": json.dumps({"middle-center": "nope"})},
        {"slots": json.dumps({"top-left": "X" * 121})},
        {"slots": "not-json"},
        {"slots": "[]"},
        {"bates_digits": "0"},
        {"bates_digits": "11"},
        {"bates_prefix": "P" * 41},
        {"bates_suffix": "S" * 41},
        {"date_format": "%Q"},
    ]
    for data in bad_payloads:
        resp = client.post(
            "/api/v1/add-page-numbers",
            files={"file": ("doc.pdf", _make_pdf(pages=1), "application/pdf")},
            data=data,
        )
        assert resp.status_code == 400, (
            f"Expected 400 for {data}, got {resp.status_code}: {resp.text}"
        )


def test_batch_bates_continuous_across_three_ordered_pdfs(client):
    slots = {
        "bottom-left": "{filename} (#{file_n})",
        "bottom-right": "{bates} of {total}",
    }
    files = [
        ("files", ("exhibit_a.pdf", _make_pdf(pages=2), "application/pdf")),
        ("files", ("exhibit_b.pdf", _make_pdf(pages=3), "application/pdf")),
        ("files", ("exhibit_c.pdf", _make_pdf(pages=1), "application/pdf")),
    ]
    resp = client.post(
        "/api/v1/add-page-numbers/batch-bates",
        files=files,
        data={
            "slots": json.dumps(slots),
            "start_number": "1",
            "file_start_number": "1",
            "bates_prefix": "EXH-",
            "bates_digits": "6",
        },
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"] == "application/zip"
    assert "content-length" not in resp.headers

    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        names = zf.namelist()
        assert names == [
            "numbered_exhibit_a.pdf",
            "numbered_exhibit_b.pdf",
            "numbered_exhibit_c.pdf",
        ]

        a_reader = PdfReader(io.BytesIO(zf.read("numbered_exhibit_a.pdf")))
        assert "EXH-000001 of 6" in (a_reader.pages[0].extract_text() or "")
        assert "exhibit_a (#1)" in (a_reader.pages[0].extract_text() or "")
        assert "EXH-000002 of 6" in (a_reader.pages[1].extract_text() or "")

        b_reader = PdfReader(io.BytesIO(zf.read("numbered_exhibit_b.pdf")))
        assert "EXH-000003 of 6" in (b_reader.pages[0].extract_text() or "")
        assert "exhibit_b (#2)" in (b_reader.pages[0].extract_text() or "")
        assert "EXH-000004 of 6" in (b_reader.pages[1].extract_text() or "")
        assert "EXH-000005 of 6" in (b_reader.pages[2].extract_text() or "")

        c_reader = PdfReader(io.BytesIO(zf.read("numbered_exhibit_c.pdf")))
        assert "EXH-000006 of 6" in (c_reader.pages[0].extract_text() or "")
        assert "exhibit_c (#3)" in (c_reader.pages[0].extract_text() or "")


def test_batch_bates_enforces_max_batch_files(client):
    pdf = _make_pdf(pages=1)
    files = [
        ("files", (f"doc_{i}.pdf", pdf, "application/pdf")) for i in range(MAX_BATCH_FILES + 1)
    ]
    resp = client.post("/api/v1/add-page-numbers/batch-bates", files=files)
    assert resp.status_code == 400


def test_workflow_spec_and_run_support_slots_and_bates(client):
    steps = [
        {
            "tool": "page_numbers",
            "options": {
                "slots": {
                    "top-left": "Case #42",
                    "bottom-right": "{bates}",
                },
                "bates_prefix": "DISC-",
                "bates_suffix": "",
                "bates_digits": 6,
                "date_format": "YYYY-MM-DD",
                "start_number": 10,
            },
        }
    ]
    normalized = validate_steps(json.dumps(steps))
    assert normalized[0]["options"]["slots"] == {
        "top-left": "Case #42",
        "bottom-right": "{bates}",
    }
    assert normalized[0]["options"]["bates_prefix"] == "DISC-"
    assert normalized[0]["options"]["bates_digits"] == 6

    resp = client.post(
        "/api/v1/workflow/run",
        files={"files": ("packet.pdf", _make_pdf(pages=2), "application/pdf")},
        data={"steps": json.dumps(steps)},
    )
    assert resp.status_code == 200, resp.text
    reader = PdfReader(io.BytesIO(resp.content))
    p1 = reader.pages[0].extract_text() or ""
    p2 = reader.pages[1].extract_text() or ""
    assert "Case #42" in p1
    assert "DISC-000010" in p1
    assert "DISC-000011" in p2
