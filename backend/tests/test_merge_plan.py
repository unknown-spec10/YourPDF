"""Merge with custom page plan: endpoint validation and ordering."""

import io
import json

from pypdf import PdfReader, PdfWriter


def _make_pdf_bytes(pages: int = 1) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _merge_files(pages_list=(3, 2)):
    return [
        ("files", (f"doc{i}.pdf", _make_pdf_bytes(n), "application/pdf"))
        for i, n in enumerate(pages_list)
    ]


def test_merge_plan_valid_mixed_order(client):
    plan = json.dumps(
        [
            {"file": 0, "pages": "1-2"},
            {"file": 1, "pages": "all"},
            {"file": 0, "pages": "3-"},
        ]
    )
    response = client.post("/api/merge", files=_merge_files((3, 2)), data={"plan": plan})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 5


def test_merge_plan_invalid_file_index_400(client):
    plan = json.dumps([{"file": 5, "pages": "1"}])
    response = client.post("/api/merge", files=_merge_files(), data={"plan": plan})
    assert response.status_code == 400
    assert "file index" in response.json()["detail"].lower()


def test_merge_plan_invalid_pages_string_400(client):
    plan = json.dumps([{"file": 0, "pages": "abc"}])
    response = client.post("/api/merge", files=_merge_files(), data={"plan": plan})
    assert response.status_code == 400
    assert "pages" in response.json()["detail"].lower()


def test_merge_plan_out_of_range_page_400(client):
    plan = json.dumps([{"file": 0, "pages": "5"}])
    response = client.post("/api/merge", files=_merge_files((2, 1)), data={"plan": plan})
    assert response.status_code == 400
    detail = response.json()["detail"].lower()
    assert "out of range" in detail
    assert "0" in response.json()["detail"]  # file index info
    assert "5" in response.json()["detail"]  # page info


def test_merge_plan_missing_plan_legacy_behavior(client):
    response = client.post("/api/merge", files=_merge_files((1, 2)))
    assert response.status_code == 200
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 3


def test_merge_plan_empty_string_legacy_behavior(client):
    response = client.post("/api/merge", files=_merge_files((1, 2)), data={"plan": ""})
    assert response.status_code == 200
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 3


def test_merge_simple_with_bookmarks_creates_root_outline_items(client):
    files = [
        ("files", ("Q1_Report.pdf", _make_pdf_bytes(3), "application/pdf")),
        ("files", ("Appendix_Charts.pdf", _make_pdf_bytes(2), "application/pdf")),
        ("files", ("Summary.pdf", _make_pdf_bytes(4), "application/pdf")),
    ]
    response = client.post("/api/v1/merge", files=files, data={"add_bookmarks": "true"})
    assert response.status_code == 200

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 9
    outline = reader.outline
    assert len(outline) == 3
    assert [(item.title, reader.get_destination_page_number(item)) for item in outline] == [
        ("Q1_Report", 0),
        ("Appendix_Charts", 3),
        ("Summary", 5),
    ]


def test_merge_custom_plan_with_bookmarks_tracks_block_start_pages(client):
    files = [
        ("files", ("Contracts.pdf", _make_pdf_bytes(3), "application/pdf")),
        ("files", ("Exhibits.pdf", _make_pdf_bytes(2), "application/pdf")),
    ]
    plan = json.dumps(
        [
            {"file": 0, "pages": "1-2"},
            {"file": 1, "pages": "all"},
            {"file": 0, "pages": "3"},
        ]
    )
    response = client.post(
        "/api/v1/merge",
        files=files,
        data={"plan": plan, "add_bookmarks": "true"},
    )
    assert response.status_code == 200

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 5
    outline = reader.outline
    assert len(outline) == 3
    assert [(item.title, reader.get_destination_page_number(item)) for item in outline] == [
        ("Contracts", 0),
        ("Exhibits", 2),
        ("Contracts", 4),
    ]


def test_merge_bookmarks_disabled_or_omitted_adds_no_outline(client):
    files = [
        ("files", ("Alpha.pdf", _make_pdf_bytes(2), "application/pdf")),
        ("files", ("Beta.pdf", _make_pdf_bytes(2), "application/pdf")),
    ]

    omitted = client.post("/api/v1/merge", files=files)
    assert omitted.status_code == 200
    assert PdfReader(io.BytesIO(omitted.content)).outline == []

    explicit_false = client.post("/api/v1/merge", files=files, data={"add_bookmarks": "false"})
    assert explicit_false.status_code == 200
    assert PdfReader(io.BytesIO(explicit_false.content)).outline == []


def test_merge_pdfs_task_bookmark_fallback_for_missing_filenames(tmp_path):
    from app.tasks.pdf.merge_split import merge_pdfs_task

    first = tmp_path / "a.pdf"
    second = tmp_path / "b.pdf"
    first.write_bytes(_make_pdf_bytes(2))
    second.write_bytes(_make_pdf_bytes(1))

    artifact = merge_pdfs_task(
        [str(first), str(second)],
        add_bookmarks=True,
        source_filenames=["", ".pdf"],
    )
    try:
        reader = PdfReader(io.BytesIO(artifact.read_bytes()))
        outline = reader.outline
        assert [(item.title, reader.get_destination_page_number(item)) for item in outline] == [
            ("Document 1", 0),
            ("Document 2", 2),
        ]
    finally:
        artifact.cleanup()
