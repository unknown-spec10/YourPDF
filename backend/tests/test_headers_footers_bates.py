"""Tests for unified headers, footers, page numbers, and Bates numbering."""

from __future__ import annotations

import io
import json
from datetime import datetime

from pypdf import PdfReader, PdfWriter

from app.tasks.pdf.annotate import _fit_page_number_runs, _format_page_number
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


def test_add_page_numbers_embeds_unicode_font_across_scripts(client):
    slots = {
        "top-left": "Café — Привет",
        "bottom-right": "पृष्ठ {n} / {total}",
    }
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("unicode.pdf", _make_pdf(pages=1), "application/pdf")},
        data={"slots": json.dumps(slots)},
    )
    assert resp.status_code == 200, resp.text
    reader = PdfReader(io.BytesIO(resp.content))
    text = reader.pages[0].extract_text() or ""
    assert "Café" in text
    assert "Привет" in text
    assert "पृष्ठ" in text


def test_page_number_overflow_clamps_with_shrink_and_ellipsis():
    long_text = "WORD " * 24
    runs, size, width = _fit_page_number_runs(long_text, "Helvetica", 72.0, 120.0)
    assert runs
    assert width <= 120.0
    assert size < 72.0
    joined = "".join(chunk for _font, chunk in runs)
    if size <= 4.0:
        assert joined.endswith("...")


def test_add_page_numbers_clamps_long_text_on_narrow_page(client):
    long_header = "A" * 120
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={
            "file": ("narrow.pdf", _make_pdf(pages=1, width=160, height=200), "application/pdf")
        },
        data={
            "slots": json.dumps({"top-left": long_header}),
            "font_size": "72",
            "margin": "6",
        },
    )
    assert resp.status_code == 200, resp.text
    extraction = PdfReader(io.BytesIO(resp.content)).pages[0].extract_text() or ""
    assert "..." in extraction
    assert long_header not in extraction


def test_add_page_numbers_total_number_override_and_validation(client):
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("section.pdf", _make_pdf(pages=2), "application/pdf")},
        data={
            "start_number": "5",
            "total_number": "99",
            "format_template": "{n} of {total}",
        },
    )
    assert resp.status_code == 200, resp.text
    reader = PdfReader(io.BytesIO(resp.content))
    assert "5 of 99" in (reader.pages[0].extract_text() or "")
    assert "6 of 99" in (reader.pages[1].extract_text() or "")

    invalid = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("section.pdf", _make_pdf(pages=1), "application/pdf")},
        data={"start_number": "10", "total_number": "5"},
    )
    assert invalid.status_code == 400

    too_small = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("section.pdf", _make_pdf(pages=2), "application/pdf")},
        data={"start_number": "1", "total_number": "1"},
    )
    assert too_small.status_code == 400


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
