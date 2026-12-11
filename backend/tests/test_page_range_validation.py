"""Malformed page-range strings must be a 400, never an unhandled ValueError/500."""
import io

import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.limits import MAX_MERGE_PLAN_PAGES, MAX_PAGES_SPEC_CHARS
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


# --- incremental page caps and input length limits ------------------------


def test_oversized_spec_rejected_upfront_across_all_parsers():
    oversized = "1," * (MAX_PAGES_SPEC_CHARS // 2 + 1)
    assert len(oversized) > MAX_PAGES_SPEC_CHARS

    for fn in (
        lambda s: parse_page_selection(s, 100),
        lambda s: _parse_watermark_pages(s, 100),
        lambda s: _parse_merge_pages_spec(s, 100, 0),
    ):
        with pytest.raises(InvalidRequest) as exc_info:
            fn(oversized)
        assert exc_info.value.http_status == 400
        assert "limit is" in exc_info.value.detail
        assert str(MAX_PAGES_SPEC_CHARS) in exc_info.value.detail


def test_repeated_range_rejected_without_full_expansion():
    # ~60 KB, 1,000,000 logical pages (rejected by length limit before splitting)
    huge_spec = ",".join(["1-100"] * 10_000)
    # Short enough to pass length check, but exceeds cap=300 / MAX_MERGE_PLAN_PAGES=3000
    short_selection_spec = ",".join(["1-100"] * 10)  # 1,000 logical pages
    short_merge_spec = ",".join(["1-100"] * 40)  # 4,000 logical pages
    assert len(short_selection_spec) <= MAX_PAGES_SPEC_CHARS
    assert len(short_merge_spec) <= MAX_PAGES_SPEC_CHARS

    for spec in (huge_spec, short_selection_spec):
        for parser in (parse_page_selection, _parse_watermark_pages):
            with pytest.raises(InvalidRequest) as exc_info:
                parser(spec, 100)
            assert exc_info.value.http_status == 400
            assert "limit is" in exc_info.value.detail
            assert "1000000" not in exc_info.value.detail
            assert "1000" not in exc_info.value.detail

    for spec in (huge_spec, short_merge_spec):
        with pytest.raises(InvalidRequest) as exc_info:
            _parse_merge_pages_spec(spec, 100, 0)
        assert exc_info.value.http_status == 400
        assert "limit is" in exc_info.value.detail
        assert "1000000" not in exc_info.value.detail
        assert "4000" not in exc_info.value.detail


def test_single_huge_range_rejected_before_allocation():
    with pytest.raises(InvalidRequest) as exc_info:
        parse_page_selection("1-1000000", 1_000_000)
    assert exc_info.value.http_status == 400
    assert "limit is" in exc_info.value.detail
    assert "1000000" not in exc_info.value.detail

    with pytest.raises(InvalidRequest) as exc_info:
        _parse_watermark_pages("1-1000000", 1_000_000)
    assert exc_info.value.http_status == 400
    assert "limit is" in exc_info.value.detail

    with pytest.raises(InvalidRequest) as exc_info:
        _parse_merge_pages_spec("1-1000000", 1_000_000, 0)
    assert exc_info.value.http_status == 400
    assert "limit is" in exc_info.value.detail


def test_all_fast_path_respects_caps_and_remaining_budget():
    with pytest.raises(InvalidRequest) as exc_info:
        parse_page_selection("all", 301)
    assert exc_info.value.http_status == 400
    assert "limit is" in exc_info.value.detail

    with pytest.raises(InvalidRequest) as exc_info:
        _parse_watermark_pages("all", 301)
    assert exc_info.value.http_status == 400
    assert "limit is" in exc_info.value.detail

    with pytest.raises(InvalidRequest) as exc_info:
        _parse_merge_pages_spec("all", MAX_MERGE_PLAN_PAGES + 1, 0)
    assert exc_info.value.http_status == 400
    assert str(MAX_MERGE_PLAN_PAGES) in exc_info.value.detail

    # Remaining budget of 0 must reject any non-empty selection including 'all'
    with pytest.raises(InvalidRequest) as exc_info:
        _parse_merge_pages_spec("all", 10, 0, max_pages=0)
    assert exc_info.value.http_status == 400
    assert str(MAX_MERGE_PLAN_PAGES) in exc_info.value.detail

    with pytest.raises(InvalidRequest) as exc_info:
        _parse_merge_pages_spec("1", 10, 0, max_pages=0)
    assert exc_info.value.http_status == 400


def test_disabled_source_page_cap_allows_large_selection(monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "max_source_pages", 0)
    assert len(parse_page_selection("1-350", 350)) == 350
    assert len(_parse_watermark_pages("all", 350)) == 350


@pytest.mark.parametrize("spec", [",".join(["1-100"] * 10_000), ",".join(["1-100"] * 10)])
def test_organize_and_watermark_reject_repeated_ranges_before_expansion(client, spec):
    pdf = _make_pdf_bytes(100)

    org = client.post(
        "/api/v1/organize",
        files={"file": ("blank100.pdf", pdf, "application/pdf")},
        data={"page_order": spec},
    )
    assert org.status_code == 400
    org_detail = org.json()["detail"]
    assert "limit is" in org_detail
    assert "1000000" not in org_detail

    wm = client.post(
        "/api/v1/watermark",
        files={"file": ("blank100.pdf", pdf, "application/pdf")},
        data={"text": "test", "pages": spec},
    )
    assert wm.status_code == 400
    wm_detail = wm.json()["detail"]
    assert "limit is" in wm_detail
    assert "1000000" not in wm_detail

