"""Tests for multi-mode POST /api/split: ranges, fixed interval, size-bounded, and open-ended specs."""

import io
import json
import zipfile

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject

from app.errors import InvalidRequest
from app.limits import MAX_SPLIT_RANGES, TARGET_KB_MAX, TARGET_KB_MIN
from app.tasks.pdf import merge_split


def _make_pdf_bytes_with_page_sizes(page_payload_sizes: list[int]) -> bytes:
    writer = PdfWriter()
    for idx, payload_bytes in enumerate(page_payload_sizes):
        page = writer.add_blank_page(width=200, height=200)
        if payload_bytes > 0:
            stream = DecodedStreamObject()
            chunk = (f"% page {idx + 1} " + ("X" * payload_bytes)).encode("ascii")
            stream.set_data(chunk)
            page[NameObject("/Contents")] = writer._add_object(stream)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_pdf_bytes(pages: int = 6, payload_bytes_per_page: int = 0) -> bytes:
    return _make_pdf_bytes_with_page_sizes([payload_bytes_per_page] * pages)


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


def _linear_split_by_size_reference(
    reader: PdfReader, total_pages: int, max_size_kb: int
) -> list[tuple[str, int]]:
    """Reference linear implementation returning (chunk_name, page_count) pairs."""
    max_bytes = max_size_kb * 1024
    chunk_count = 0
    current_pages: list[int] = []
    results: list[tuple[str, int]] = []

    def _name(pages: list[int]) -> str:
        start = pages[0] + 1
        end = pages[-1] + 1
        idx = chunk_count + 1
        return (
            f"part_{idx}_page_{start}.pdf"
            if start == end
            else f"part_{idx}_pages_{start}-{end}.pdf"
        )

    for page_idx in range(total_pages):
        candidate_pages = current_pages + [page_idx]
        candidate_bytes = merge_split._serialize_pdf_pages(reader, candidate_pages)
        if len(candidate_bytes) <= max_bytes:
            current_pages = candidate_pages
            continue
        assert current_pages, f"Unexpected oversized page {page_idx + 1}"
        results.append((_name(current_pages), len(current_pages)))
        chunk_count += 1
        single_bytes = merge_split._serialize_pdf_pages(reader, [page_idx])
        assert len(single_bytes) <= max_bytes, f"Unexpected oversized page {page_idx + 1}"
        current_pages = [page_idx]

    if current_pages:
        results.append((_name(current_pages), len(current_pages)))
    return results


@pytest.mark.parametrize(
    ("page_sizes", "max_size_kb"),
    [
        # Single-chunk PDF (all pages fit in one chunk)
        ([2_000] * 12, 100),
        # Multi-chunk PDF with uniform pages and remainder
        ([5_000] * 11, 18),
        # Multi-chunk PDF with variable page sizes exercising binary search narrowing
        ([1_000, 1_000, 8_000, 1_000, 6_000, 2_000, 2_000, 7_000, 1_000], 12),
        # One-page-per-chunk PDF (every page fills a chunk alone; binary search skipped)
        ([7_000] * 5, 10),
    ],
)
def test_split_by_size_matches_linear_boundaries(page_sizes, max_size_kb):
    pdf_bytes = _make_pdf_bytes_with_page_sizes(page_sizes)
    reader = PdfReader(io.BytesIO(pdf_bytes))
    total_pages = len(reader.pages)

    expected = _linear_split_by_size_reference(reader, total_pages, max_size_kb)
    actual_chunks = list(merge_split._split_by_size(reader, total_pages, max_size_kb))
    actual = [
        (name, len(PdfReader(io.BytesIO(chunk_bytes)).pages)) for name, chunk_bytes in actual_chunks
    ]

    assert actual == expected
    for _, chunk_bytes in actual_chunks:
        assert len(chunk_bytes) <= max_size_kb * 1024
    assert sum(count for _, count in actual) == total_pages


def test_split_by_size_single_chunk_returns_pdf_response(client):
    response = client.post(
        "/api/split",
        files=_pdf_file(pages=5, payload_bytes_per_page=1_000),
        data={"mode": "size", "max_size_kb": "100"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 5


def test_split_by_size_zero_pages_yields_nothing():
    reader = PdfReader(io.BytesIO(_make_pdf_bytes(pages=1)))
    assert list(merge_split._split_by_size(reader, 0, 100)) == []


def test_split_by_size_uses_logarithmic_serializations_on_large_single_chunk(monkeypatch):
    pages = 200
    reader = PdfReader(io.BytesIO(_make_pdf_bytes(pages=pages, payload_bytes_per_page=500)))
    orig_serialize = merge_split._serialize_pdf_pages
    calls = 0
    clones = 0

    def spy_serialize(r: PdfReader, page_indices: list[int]) -> bytes:
        nonlocal calls, clones
        calls += 1
        clones += len(page_indices)
        return orig_serialize(r, page_indices)

    monkeypatch.setattr(merge_split, "_serialize_pdf_pages", spy_serialize)

    chunks = list(merge_split._split_by_size(reader, pages, max_size_kb=20_480))
    assert len(chunks) == 1
    assert chunks[0][0] == "part_1_pages_1-200.pdf"
    assert len(PdfReader(io.BytesIO(chunks[0][1])).pages) == pages
    # Exponential probes: 1, 2, 4, 8, 16, 32, 64, 128, 200 -> 9 calls, 455 page clones.
    assert calls == 9
    assert clones == 455


def test_split_by_size_rejects_oversized_first_and_later_pages(client):
    # Oversized page 1 directly on _split_by_size
    reader_first = PdfReader(io.BytesIO(_make_pdf_bytes_with_page_sizes([15_000, 2_000])))
    with pytest.raises(InvalidRequest) as exc_first:
        list(merge_split._split_by_size(reader_first, 2, max_size_kb=10))
    assert exc_first.value.http_status == 400
    assert "page 1" in exc_first.value.detail.lower()
    assert "exceeds" in exc_first.value.detail.lower()

    # Oversized later page (page 4 after earlier valid chunks) via _split_by_size and HTTP API
    later_pdf = _make_pdf_bytes_with_page_sizes([4_000, 4_000, 4_000, 15_000, 2_000])
    reader_later = PdfReader(io.BytesIO(later_pdf))
    with pytest.raises(InvalidRequest) as exc_later:
        list(merge_split._split_by_size(reader_later, 5, max_size_kb=10))
    assert exc_later.value.http_status == 400
    assert "page 4" in exc_later.value.detail.lower()
    assert "exceeds" in exc_later.value.detail.lower()

    response = client.post(
        "/api/split",
        files={"file": ("later_oversized.pdf", later_pdf, "application/pdf")},
        data={"mode": "size", "max_size_kb": "10"},
    )
    assert response.status_code == 400
    detail = response.json()["detail"].lower()
    assert "page 4" in detail
    assert "exceeds" in detail
