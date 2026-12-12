"""Tests for multi-mode POST /api/split: ranges, fixed interval, size-bounded, and open-ended specs."""

import io
import json
import zipfile

from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject

from app.limits import MAX_SPLIT_RANGES, TARGET_KB_MAX, TARGET_KB_MIN


def _make_pdf_bytes(pages: int = 6, payload_bytes_per_page: int = 0) -> bytes:
    writer = PdfWriter()
    for idx in range(pages):
        page = writer.add_blank_page(width=200, height=200)
        if payload_bytes_per_page > 0:
            # Uncompressed comment stream so each page has predictable serialized size.
            stream = DecodedStreamObject()
            chunk = (f"% page {idx + 1} " + ("X" * payload_bytes_per_page)).encode("ascii")
            stream.set_data(chunk)
            page[NameObject("/Contents")] = writer._add_object(stream)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _pdf_file(name: str = "report.pdf", pages: int = 6, payload_bytes_per_page: int = 0) -> dict:
    return {
        "file": (
            name,
            _make_pdf_bytes(pages=pages, payload_bytes_per_page=payload_bytes_per_page),
            "application/pdf",
        )
    }


def test_split_custom_open_ended_range_succeeds(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=6),
        data={"mode": "custom", "pages_spec": "3-"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 4


def test_split_ranges_multiple_returns_zip(client):
    ranges = [
        {"from": 1, "to": 2},
        {"from": 3, "to": 5},
        {"from": 6, "to": 6},
    ]
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=6),
        data={
            "mode": "ranges",
            "ranges_json": json.dumps(ranges),
            "merge_ranges": "false",
        },
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert response.headers.get("content-disposition", "").endswith('.zip"')

    with zipfile.ZipFile(io.BytesIO(response.content)) as zf:
        names = zf.namelist()
        assert len(names) == 3
        page_counts = [len(PdfReader(io.BytesIO(zf.read(name))).pages) for name in names]
        assert page_counts == [2, 3, 1]


def test_split_ranges_merge_true_returns_single_pdf(client):
    ranges = [
        {"from": 1, "to": 2},
        {"from": 5, "to": 6},
    ]
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=6),
        data={
            "mode": "ranges",
            "ranges_json": json.dumps(ranges),
            "merge_ranges": "true",
        },
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 4


def test_split_ranges_single_range_returns_single_pdf(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=6),
        data={
            "mode": "ranges",
            "ranges_json": json.dumps(["3-"]),
            "merge_ranges": "false",
        },
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 4


def test_split_ranges_rejects_invalid_json_and_bounds(client):
    bad_json = client.post(
        "/api/split",
        files=_pdf_file(pages=4),
        data={"mode": "ranges", "ranges_json": "not-json"},
    )
    assert bad_json.status_code == 400

    out_of_bounds = client.post(
        "/api/split",
        files=_pdf_file(pages=4),
        data={"mode": "ranges", "ranges_json": json.dumps([{"from": 1, "to": 9}])},
    )
    assert out_of_bounds.status_code == 400
    assert "out of range" in out_of_bounds.json()["detail"].lower()

    too_many = [{"from": 1, "to": 1} for _ in range(MAX_SPLIT_RANGES + 1)]
    capped = client.post(
        "/api/split",
        files=_pdf_file(pages=4),
        data={"mode": "ranges", "ranges_json": json.dumps(too_many)},
    )
    assert capped.status_code == 400
    assert str(MAX_SPLIT_RANGES) in capped.json()["detail"]


def test_split_fixed_interval_with_remainder_returns_zip(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=12),
        data={"mode": "fixed", "fixed_interval": "5"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"

    with zipfile.ZipFile(io.BytesIO(response.content)) as zf:
        names = zf.namelist()
        assert len(names) == 3
        page_counts = [len(PdfReader(io.BytesIO(zf.read(name))).pages) for name in names]
        assert page_counts == [5, 5, 2]


def test_split_fixed_interval_larger_than_doc_returns_single_pdf(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=4),
        data={"mode": "fixed", "fixed_interval": "10"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 4


def test_split_fixed_interval_rejects_non_positive(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=4),
        data={"mode": "fixed", "fixed_interval": "0"},
    )
    assert response.status_code == 400


def test_split_size_returns_bounded_zip(client):
    # 6 pages with ~5 KB each -> total ~30 KB; max_size_kb=12 should produce multiple chunks,
    # each strictly <= 12 * 1024 bytes.
    max_kb = 12
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=6, payload_bytes_per_page=5_000),
        data={"mode": "size", "max_size_kb": str(max_kb)},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"

    with zipfile.ZipFile(io.BytesIO(response.content)) as zf:
        names = zf.namelist()
        assert len(names) >= 2
        total_pages = 0
        for name in names:
            raw = zf.read(name)
            assert len(raw) <= max_kb * 1024
            total_pages += len(PdfReader(io.BytesIO(raw)).pages)
        assert total_pages == 6


def test_split_size_rejects_when_single_page_exceeds_limit(client):
    # Each page is ~15 KB, limit is 10 KB -> actionable 400 error.
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=2, payload_bytes_per_page=15_000),
        data={"mode": "size", "max_size_kb": str(TARGET_KB_MIN)},
    )
    assert response.status_code == 400
    detail = response.json()["detail"].lower()
    assert "page 1" in detail
    assert "exceeds" in detail


def test_split_size_enforces_min_and_max_kb_bounds(client):
    too_small = client.post(
        "/api/split",
        files=_pdf_file(pages=2),
        data={"mode": "size", "max_size_kb": str(TARGET_KB_MIN - 1)},
    )
    assert too_small.status_code == 400

    too_large = client.post(
        "/api/split",
        files=_pdf_file(pages=2),
        data={"mode": "size", "max_size_kb": str(TARGET_KB_MAX + 1)},
    )
    assert too_large.status_code == 400
