"""Malformed page-range strings must be a 400, never an unhandled ValueError/500."""
import io

import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.tasks.pdf import pages_spec as pages_spec_mod
from app.tasks.pdf.pages_spec import (
    _parse_merge_pages_spec,
    _parse_watermark_pages,
    parse_page_selection,
)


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


@pytest.mark.parametrize(
    ("spec", "expected_detail"),
    [
        (
            None,
            "Invalid pages specification: must be a string like '1-3, 5' or 'all'.",
        ),
        (
            "",
            "Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "   ",
            "Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            ", ,",
            "Invalid pages specification ', ,': no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "1-2-3",
            "Invalid pages specification '1-2-3': could not parse range '1-2-3'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "1-x",
            "Invalid pages specification '1-x': could not parse range '1-x'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "0-2",
            "Invalid pages specification '0-2': page numbers must be >= 1.",
        ),
        (
            "3-1",
            "Invalid pages specification '3-1': start page 3 exceeds end page 1 in range '3-1'.",
        ),
        (
            "1-4",
            "Page 4 out of range: file has 3 pages.",
        ),
        (
            "abc",
            "Invalid pages specification 'abc': could not parse 'abc'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "0",
            "Invalid pages specification '0': page numbers must be >= 1.",
        ),
        (
            "9",
            "Page 9 out of range: file has 3 pages.",
        ),
        (
            "-2",
            "Invalid pages specification '-2': could not parse '-2'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "-",
            "Invalid pages specification '-': could not parse '-'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "--",
            "Invalid pages specification '--': could not parse '--'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
    ],
)
def test_parse_page_selection_exact_error_details(spec, expected_detail):
    with pytest.raises(InvalidRequest) as exc_info:
        parse_page_selection(spec, 3)
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == expected_detail


def test_parse_merge_pages_spec_valid_and_open_start():
    assert _parse_merge_pages_spec("ALL", 3, 0) == [0, 1, 2]
    assert _parse_merge_pages_spec("2-", 4, 1) == [1, 2, 3]
    assert _parse_merge_pages_spec("-2", 4, 0) == [0, 1]
    assert _parse_merge_pages_spec("2, 2, 1", 3, 2) == [1, 1, 0]


@pytest.mark.parametrize("file_index", [0, 2])
@pytest.mark.parametrize(
    ("spec", "expected_template"),
    [
        (
            123,
            "Invalid pages specification for file index {i}: "
            "must be a string like '1-3, 5' or 'all'.",
        ),
        (
            "",
            "Invalid pages specification for file index {i}: pages string must not be empty.",
        ),
        (
            "   ",
            "Invalid pages specification for file index {i}: pages string must not be empty.",
        ),
        (
            ", ,",
            "Invalid pages specification ', ,' for file index {i}: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "-",
            "Invalid pages specification '-' for file index {i}: could not parse range '-'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "--",
            "Invalid pages specification '--' for file index {i}: could not parse range '--'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "1-2-3",
            "Invalid pages specification '1-2-3' for file index {i}: could not parse range '1-2-3'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "1-x",
            "Invalid pages specification '1-x' for file index {i}: could not parse range '1-x'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "0-2",
            "Invalid pages specification '0-2' for file index {i}: page numbers must be >= 1.",
        ),
        (
            "3-1",
            "Invalid pages specification '3-1' for file index {i}: "
            "start page 3 exceeds end page 1 in range '3-1'.",
        ),
        (
            "1-4",
            "Page 4 out of range for file index {i}: file has 3 pages.",
        ),
        (
            "abc",
            "Invalid pages specification 'abc' for file index {i}: could not parse 'abc'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "0",
            "Invalid pages specification '0' for file index {i}: page numbers must be >= 1.",
        ),
        (
            "9",
            "Page 9 out of range for file index {i}: file has 3 pages.",
        ),
    ],
)
def test_parse_merge_pages_spec_exact_error_details(file_index, spec, expected_template):
    with pytest.raises(InvalidRequest) as exc_info:
        _parse_merge_pages_spec(spec, 3, file_index)
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == expected_template.format(i=file_index)


def test_parse_watermark_pages_valid_and_open_start():
    assert _parse_watermark_pages("ALL", 3) == [0, 1, 2]
    assert _parse_watermark_pages("2-", 4) == [1, 2, 3]
    assert _parse_watermark_pages("-2", 4) == [0, 1]
    assert _parse_watermark_pages("2, 2, 1", 3) == [1, 1, 0]


@pytest.mark.parametrize(
    ("spec", "expected_detail"),
    [
        (
            None,
            "Invalid pages specification: must be a string like '1-3, 5' or 'all'.",
        ),
        (
            "",
            "Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "   ",
            "Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            ", ,",
            "Invalid pages specification ', ,': no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "-",
            "Invalid pages specification '-': could not parse range '-'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "--",
            "Invalid pages specification '--': could not parse range '--'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "1-2-3",
            "Invalid pages specification '1-2-3': could not parse range '1-2-3'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "1-x",
            "Invalid pages specification '1-x': could not parse range '1-x'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "0-2",
            "Invalid pages specification '0-2': page numbers must be >= 1.",
        ),
        (
            "3-1",
            "Invalid pages specification '3-1': start page 3 exceeds end page 1 in range '3-1'.",
        ),
        (
            "1-4",
            "Page 4 out of range: file has 3 pages.",
        ),
        (
            "abc",
            "Invalid pages specification 'abc': could not parse 'abc'. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        ),
        (
            "0",
            "Invalid pages specification '0': page numbers must be >= 1.",
        ),
        (
            "9",
            "Page 9 out of range: file has 3 pages.",
        ),
    ],
)
def test_parse_watermark_pages_exact_error_details(spec, expected_detail):
    with pytest.raises(InvalidRequest) as exc_info:
        _parse_watermark_pages(spec, 3)
    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == expected_detail


def test_source_page_cap_enforcement_across_parsers(monkeypatch):
    monkeypatch.setattr(pages_spec_mod, "source_page_cap", lambda: 3)

    # parse_page_selection and _parse_watermark_pages enforce source_page_cap()
    for parser in (parse_page_selection, _parse_watermark_pages):
        assert parser("1, 2, 3", 5) == [0, 1, 2]
        assert parser("all", 3) == [0, 1, 2]
        with pytest.raises(InvalidRequest) as exc_info:
            parser("all", 5)
        assert exc_info.value.http_status == 400
        assert (
            exc_info.value.detail
            == "This selection names 5 pages in total; the limit is 3 per request."
        )
        with pytest.raises(InvalidRequest) as exc_info:
            parser("1, 1, 1, 1", 5)
        assert exc_info.value.http_status == 400
        assert (
            exc_info.value.detail
            == "This selection names 4 pages in total; the limit is 3 per request."
        )

    # _parse_merge_pages_spec does not enforce source_page_cap()
    assert _parse_merge_pages_spec("1, 1, 1, 1", 5, 0) == [0, 0, 0, 0]
    assert _parse_merge_pages_spec("all", 5, 0) == [0, 1, 2, 3, 4]
