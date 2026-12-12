"""Structured organize plan API tests: reorder, rotate, duplicate, blank pages, multi-file, limits, encryption."""

import io
import json

from pypdf import PdfReader, PdfWriter
from reportlab.pdfgen import canvas

from app.limits import MAX_MERGE_PLAN_PAGES


def _make_labelled_pdf(labels: list[str], pagesize: tuple[float, float] = (300, 400)) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=pagesize)
    for label in labels:
        c.drawString(40, 200, label)
        c.showPage()
    c.save()
    return buf.getvalue()


def _make_encrypted_pdf(password: str = "secret") -> bytes:
    raw = _make_labelled_pdf(["LOCKED1", "LOCKED2"])
    reader = PdfReader(io.BytesIO(raw))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_organize_plan_reorder_rotate_duplicate_and_blank(client):
    src = _make_labelled_pdf(["P1", "P2", "P3"], pagesize=(300, 450))
    plan = [
        {"file": 0, "page": 3, "rotation": 0},
        {"file": 0, "page": 1, "rotation": 90},
        {"file": 0, "page": 1, "rotation": 0},  # duplicate of P1 without rotation
        {"type": "blank"},  # defaults to adjacent page size (300 x 450)
        {"type": "blank", "width": 500, "height": 700},
    ]

    response = client.post(
        "/api/v1/organize",
        files=[("files", ("report.pdf", src, "application/pdf"))],
        data={"plan": json.dumps(plan)},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    assert "organized_report" in response.headers.get("content-disposition", "")

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 5
    texts = [p.extract_text().strip() for p in reader.pages]
    assert texts == ["P3", "P1", "P1", "", ""]

    # Independent per-page rotation even when duplicating the same source page
    assert (reader.pages[0].rotation or 0) == 0
    assert (reader.pages[1].rotation or 0) == 90
    assert (reader.pages[2].rotation or 0) == 0

    # Blank page 1 inherits adjacent page size (300 x 450)
    assert abs(float(reader.pages[3].mediabox.width) - 300) < 1
    assert abs(float(reader.pages[3].mediabox.height) - 450) < 1

    # Blank page 2 uses explicit dimensions (500 x 700)
    assert abs(float(reader.pages[4].mediabox.width) - 500) < 1
    assert abs(float(reader.pages[4].mediabox.height) - 700) < 1


def test_organize_plan_multi_file_assembly(client):
    report = _make_labelled_pdf(["REP1", "REP2"])
    appendix = _make_labelled_pdf(["APP1", "APP2"])
    plan = [
        {"file": 0, "page": 2, "rotation": 0},
        {"file": 1, "page": 1, "rotation": 180},
        {"type": "blank"},
        {"file": 0, "page": 1, "rotation": 270},
        {"file": 1, "page": 2, "rotation": 0},
    ]

    response = client.post(
        "/api/v1/organize",
        files=[
            ("files", ("report.pdf", report, "application/pdf")),
            ("files", ("appendix.pdf", appendix, "application/pdf")),
        ],
        data={"plan": json.dumps(plan)},
    )
    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 5
    assert [p.extract_text().strip() for p in reader.pages] == [
        "REP2",
        "APP1",
        "",
        "REP1",
        "APP2",
    ]
    assert (reader.pages[1].rotation or 0) == 180
    assert (reader.pages[3].rotation or 0) == 270


def test_organize_plan_only_blank_pages_defaults_to_a4(client):
    src = _make_labelled_pdf(["P1"])
    plan = [{"type": "blank"}]
    response = client.post(
        "/api/v1/organize",
        files=[("files", ("doc.pdf", src, "application/pdf"))],
        data={"plan": json.dumps(plan)},
    )
    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    assert abs(float(reader.pages[0].mediabox.width) - 595.276) < 1
    assert abs(float(reader.pages[0].mediabox.height) - 841.89) < 1


def test_organize_encrypted_pdf_returns_422_encrypted_code(client):
    locked = _make_encrypted_pdf()

    # Legacy page_order mode
    r_legacy = client.post(
        "/api/v1/organize",
        files={"file": ("locked.pdf", locked, "application/pdf")},
        data={"page_order": "1"},
    )
    assert r_legacy.status_code == 422, r_legacy.text
    assert r_legacy.json().get("code") == "ENCRYPTED_PDF"

    # Structured plan mode (second uploaded PDF is encrypted)
    plain = _make_labelled_pdf(["OK"])
    r_plan = client.post(
        "/api/v1/organize",
        files=[
            ("files", ("plain.pdf", plain, "application/pdf")),
            ("files", ("locked.pdf", locked, "application/pdf")),
        ],
        data={"plan": json.dumps([{"file": 0, "page": 1}])},
    )
    assert r_plan.status_code == 422, r_plan.text
    assert r_plan.json().get("code") == "ENCRYPTED_PDF"


def test_organize_plan_exceeding_max_pages_returns_400(client):
    src = _make_labelled_pdf(["P1"])
    plan = [{"file": 0, "page": 1}] * (MAX_MERGE_PLAN_PAGES + 1)
    response = client.post(
        "/api/v1/organize",
        files=[("files", ("doc.pdf", src, "application/pdf"))],
        data={"plan": json.dumps(plan)},
    )
    assert response.status_code == 400
    assert str(MAX_MERGE_PLAN_PAGES) in response.json()["detail"]


def test_organize_plan_validation_errors(client):
    src = _make_labelled_pdf(["P1", "P2"])
    files = [("files", ("doc.pdf", src, "application/pdf"))]

    # Malformed JSON
    r = client.post("/api/v1/organize", files=files, data={"plan": "{not json"})
    assert r.status_code == 400

    # Empty plan
    r = client.post("/api/v1/organize", files=files, data={"plan": "[]"})
    assert r.status_code == 400

    # Non-90 rotation
    r = client.post(
        "/api/v1/organize",
        files=files,
        data={"plan": json.dumps([{"file": 0, "page": 1, "rotation": 45}])},
    )
    assert r.status_code == 400
    assert "90" in r.json()["detail"]

    # Out-of-range file index
    r = client.post(
        "/api/v1/organize",
        files=files,
        data={"plan": json.dumps([{"file": 2, "page": 1}])},
    )
    assert r.status_code == 400

    # Out-of-range page number
    r = client.post(
        "/api/v1/organize",
        files=files,
        data={"plan": json.dumps([{"file": 0, "page": 5}])},
    )
    assert r.status_code == 400
    assert "out of range" in r.json()["detail"].lower()


def test_organize_legacy_v1_single_file_compatibility(client):
    src = _make_labelled_pdf(["A", "B", "C"])
    response = client.post(
        "/api/v1/organize",
        files={"file": ("legacy.pdf", src, "application/pdf")},
        data={"page_order": "3, 1, 2"},
    )
    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert [p.extract_text().strip() for p in reader.pages] == ["C", "A", "B"]
