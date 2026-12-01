"""Malformed page-range strings must be a 400, never an unhandled ValueError/500."""
import io

import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.tasks.pdf.pages_spec import parse_page_selection


def _make_pdf_bytes(pages: int = 1) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_labelled_pdf_bytes(labels) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(200, 200))
    for label in labels:
        c.drawString(20, 100, label)
        c.showPage()
    c.save()
    return buf.getvalue()


def _pdf_file(name: str = "doc.pdf", pages: int = 1):
    return {"file": (name, _make_pdf_bytes(pages), "application/pdf")}


# --- POST /api/split -------------------------------------------------------


def test_split_bad_range_returns_400(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=3),
        data={"mode": "custom", "pages_spec": "1-x"},
    )
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "range" in detail
    assert "1-x" in detail


def test_split_non_numeric_spec_returns_400(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=3),
        data={"mode": "custom", "pages_spec": "abc"},
    )
    assert response.status_code == 400
    assert "abc" in response.json()["detail"]


def test_split_out_of_range_page_returns_400(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=3),
        data={"mode": "custom", "pages_spec": "1-4"},
    )
    assert response.status_code == 400
    assert "out of range" in response.json()["detail"]


def test_split_valid_range_returns_200(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=3),
        data={"mode": "custom", "pages_spec": "1-2"},
    )
    assert response.status_code == 200
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 2


# --- POST /api/organize ----------------------------------------------------


def test_organize_bad_token_returns_400(client):
    response = client.post(
        "/api/organize",
        files=_pdf_file(pages=2),
        data={"page_order": "abc"},
    )
    assert response.status_code == 400
    assert "abc" in response.json()["detail"]


def test_organize_out_of_range_page_returns_400(client):
    response = client.post(
        "/api/organize",
        files=_pdf_file(pages=2),
        data={"page_order": "1, 9"},
    )
    assert response.status_code == 400
    assert "out of range" in response.json()["detail"]


def test_organize_preserves_duplicates_and_omissions(client):
    source = _make_labelled_pdf_bytes(["PAGE1", "PAGE2", "PAGE3"])
    response = client.post(
        "/api/organize",
        files={"file": ("doc.pdf", source, "application/pdf")},
        data={"page_order": "2, 1, 2"},
    )
    assert response.status_code == 200
    pages = PdfReader(io.BytesIO(response.content)).pages
    assert len(pages) == 3
    assert [page.extract_text().strip() for page in pages] == [
        "PAGE2",
        "PAGE1",
        "PAGE2",
    ]


# --- helper-level edge cases ----------------------------------------------


@pytest.mark.parametrize(
    "spec",
    [None, 123, "", "   ", "1-x", "abc", "0", "-1", "3-1", "1-9"],
)
def test_parse_page_selection_rejects_bad_input(spec):
    with pytest.raises(InvalidRequest) as exc_info:
        parse_page_selection(spec, 3)
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail


def test_parse_page_selection_all_and_open_ended():
    assert parse_page_selection("ALL", 3) == [0, 1, 2]
    assert parse_page_selection("2-", 4) == [1, 2, 3]
    assert parse_page_selection("2, 2, 1", 3) == [1, 1, 0]
