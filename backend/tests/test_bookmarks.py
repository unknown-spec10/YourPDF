"""Tests for PDF bookmark inspection, validation, and editing endpoints."""

from __future__ import annotations

import io
import json

import pymupdf
import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DictionaryObject, NameObject, NumberObject

from app.errors import InvalidRequest
from app.tasks.pdf.bookmarks.spec import (
    MAX_BOOKMARKS,
    MAX_BOOKMARKS_PAYLOAD_BYTES,
    MAX_TITLE_LENGTH,
    parse_bookmarks_payload,
    sanitize_bookmark_title,
)


def _make_pdf_bytes(
    pages: int = 5,
    *,
    toc: list[list[int | str]] | None = None,
    with_headings: bool = False,
) -> bytes:
    doc = pymupdf.open()
    try:
        for i in range(1, pages + 1):
            page = doc.new_page()
            if with_headings:
                page.insert_text((72, 72), f"Chapter {i}: Overview", fontsize=22, fontname="hebo")
                page.insert_text((72, 110), f"Section {i}.1 Details", fontsize=15, fontname="hebo")
                page.insert_text(
                    (72, 145),
                    "This is regular body text repeated across the page so body size is clear. "
                    "More body text ensures the median font size is 11pt.",
                    fontsize=11,
                    fontname="helv",
                )
            else:
                page.insert_text((72, 72), f"Page {i} content", fontsize=12)
        if toc is not None:
            doc.set_toc(toc)
        return doc.tobytes()
    finally:
        doc.close()


def _make_zero_page_pdf_bytes() -> bytes:
    writer = PdfWriter()
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_encrypted_pdf_bytes(password: str = "secret") -> bytes:
    reader = PdfReader(io.BytesIO(_make_pdf_bytes(2)))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_signed_pdf_bytes() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.add_blank_page(width=200, height=200)
    acroform = DictionaryObject({NameObject("/SigFlags"): NumberObject(3)})
    writer._root_object[NameObject("/AcroForm")] = writer._add_object(acroform)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _pdf_file(data: bytes, name: str = "report.pdf") -> dict:
    return {"file": (name, data, "application/pdf")}


# --- Spec validation unit tests ----------------------------------------------------------


def test_sanitize_bookmark_title_strips_control_chars():
    assert sanitize_bookmark_title("  Hello\x00\x07\nWorld\t\x7f  ") == "Hello World"


def test_parse_bookmarks_payload_accepts_valid_nested_outline():
    raw = json.dumps(
        [
            {"level": 1, "title": "Executive Summary", "page": 1},
            {"level": 1, "title": "Financial Results", "page": 2},
            {"level": 2, "title": "Q4\tRevenue\x00Breakdown", "page": 3},
            {"level": 3, "title": "North America", "page": 4},
            {"level": 1, "title": "Appendix", "page": 5},
        ]
    )
    parsed = parse_bookmarks_payload(raw)
    assert len(parsed) == 5
    assert parsed[2].title == "Q4 Revenue Breakdown"
    assert parsed[3].level == 3


def test_parse_bookmarks_payload_accepts_empty_array():
    assert parse_bookmarks_payload("[]") == []


def test_parse_bookmarks_payload_requires_explicit_non_empty_json():
    for raw in ("", "   ", None):
        with pytest.raises(InvalidRequest) as exc_info:
            parse_bookmarks_payload(raw)
        assert "json array" in str(exc_info.value).lower()


def test_parse_bookmarks_payload_rejects_oversized_and_deeply_nested_payloads():
    oversized = "[" + (" " * MAX_BOOKMARKS_PAYLOAD_BYTES) + "]"
    with pytest.raises(InvalidRequest) as exc_info:
        parse_bookmarks_payload(oversized)
    assert "payload limit" in str(exc_info.value).lower()

    deeply_nested = "[" * 10000 + "]" * 10000
    with pytest.raises(InvalidRequest) as exc_info:
        parse_bookmarks_payload(deeply_nested)
    assert "json array" in str(exc_info.value).lower()


@pytest.mark.parametrize(
    ("payload", "expected_fragment"),
    [
        ("not json", "json array"),
        ("{}", "json array"),
        (json.dumps([{"level": 2, "title": "Bad start", "page": 1}]), "first bookmark"),
        (
            json.dumps(
                [
                    {"level": 1, "title": "Root", "page": 1},
                    {"level": 3, "title": "Skipped level", "page": 2},
                ]
            ),
            "jumps from level 1 to level 3",
        ),
        (json.dumps([{"level": 1, "title": "   \x00\n ", "page": 1}]), "cannot be empty"),
        (
            json.dumps([{"level": 1, "title": "A" * (MAX_TITLE_LENGTH + 1), "page": 1}]),
            "200 characters",
        ),
        (json.dumps([{"level": 1, "title": "Zero page", "page": 0}]), "page must be 1"),
        (json.dumps([{"level": True, "title": "Bool level", "page": 1}]), "positive integer"),
        (json.dumps([{"level": 1, "title": "Bool page", "page": True}]), "page must be 1"),
    ],
)
def test_parse_bookmarks_payload_rejects_invalid_inputs(payload, expected_fragment):
    with pytest.raises(InvalidRequest) as exc_info:
        parse_bookmarks_payload(payload)
    assert expected_fragment in str(exc_info.value).lower()


def test_parse_bookmarks_payload_enforces_max_count():
    too_many = [{"level": 1, "title": f"Item {i}", "page": 1} for i in range(MAX_BOOKMARKS + 1)]
    with pytest.raises(InvalidRequest) as exc_info:
        parse_bookmarks_payload(json.dumps(too_many))
    assert "2,000" in str(exc_info.value)


# --- HTTP endpoint integration tests -----------------------------------------------------


def test_bookmarks_inspect_reads_nested_outline_and_headings(client):
    toc = [
        [1, "Executive Summary", 1],
        [1, "Financial Results", 2],
        [2, "Q4 Revenue Breakdown", 3],
        [1, "Appendix", 5],
    ]
    pdf = _make_pdf_bytes(5, toc=toc, with_headings=True)

    response = client.post("/api/v1/bookmarks/inspect", files=_pdf_file(pdf))
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["num_pages"] == 5
    assert body["has_signatures"] is False
    assert body["bookmarks"] == [
        {"level": 1, "title": "Executive Summary", "page": 1},
        {"level": 1, "title": "Financial Results", "page": 2},
        {"level": 2, "title": "Q4 Revenue Breakdown", "page": 3},
        {"level": 1, "title": "Appendix", "page": 5},
    ]
    assert len(body["detected_headings"]) >= 2
    assert any("Chapter 1: Overview" in h["title"] for h in body["detected_headings"])


def test_bookmarks_heading_detection_is_bounded_on_large_documents(client):
    doc = pymupdf.open()
    try:
        for i in range(1, 131):
            page = doc.new_page()
            page.insert_text((72, 72), f"Chapter {i} Heading", fontsize=22, fontname="hebo")
            page.insert_text((72, 110), "body text " * 20, fontsize=11, fontname="helv")
        pdf = doc.tobytes()
    finally:
        doc.close()

    response = client.post("/api/v1/bookmarks/inspect", files=_pdf_file(pdf, "long.pdf"))
    assert response.status_code == 200, response.text
    headings = response.json()["detected_headings"]
    assert 0 < len(headings) <= 200
    assert all(heading["page"] <= 120 for heading in headings)


def test_bookmarks_inspect_returns_422_for_encrypted_pdf(client):
    response = client.post(
        "/api/v1/bookmarks/inspect",
        files=_pdf_file(_make_encrypted_pdf_bytes(), "locked.pdf"),
    )
    assert response.status_code == 422
    assert response.json().get("code") == "ENCRYPTED_PDF"


def test_bookmarks_inspect_returns_422_for_corrupt_pdf(client):
    response = client.post(
        "/api/v1/bookmarks/inspect",
        files=_pdf_file(b"%PDF-1.4\nnot-a-valid-pdf-body", "broken.pdf"),
    )
    assert response.status_code == 422
    assert response.json().get("code") == "CORRUPT_PDF"


def test_bookmarks_apply_round_trips_nested_outline(client):
    pdf = _make_pdf_bytes(6)
    outline = [
        {"level": 1, "title": "Cover", "page": 1},
        {"level": 1, "title": "Financials", "page": 2},
        {"level": 2, "title": "Q4\x00Revenue", "page": 3},
        {"level": 3, "title": "Regional", "page": 4},
        {"level": 1, "title": "Outlook", "page": 6},
    ]

    apply_resp = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf, "packet.pdf"),
        data={"bookmarks": json.dumps(outline)},
    )
    assert apply_resp.status_code == 200, apply_resp.text
    assert "content-length" not in apply_resp.headers
    assert "bookmarked_packet.pdf" in apply_resp.headers.get("content-disposition", "")
    assert "x-job-code" not in apply_resp.headers

    # Re-inspect the downloaded PDF to confirm outline persistence
    inspect_resp = client.post(
        "/api/v1/bookmarks/inspect",
        files=_pdf_file(apply_resp.content, "bookmarked_packet.pdf"),
    )
    assert inspect_resp.status_code == 200, inspect_resp.text
    assert inspect_resp.json()["bookmarks"] == [
        {"level": 1, "title": "Cover", "page": 1},
        {"level": 1, "title": "Financials", "page": 2},
        {"level": 2, "title": "Q4 Revenue", "page": 3},
        {"level": 3, "title": "Regional", "page": 4},
        {"level": 1, "title": "Outlook", "page": 6},
    ]


def test_bookmarks_apply_can_clear_all_bookmarks(client):
    pdf = _make_pdf_bytes(3, toc=[[1, "Old Chapter", 1]])
    apply_resp = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf),
        data={"bookmarks": "[]"},
    )
    assert apply_resp.status_code == 200, apply_resp.text

    inspect_resp = client.post(
        "/api/v1/bookmarks/inspect",
        files=_pdf_file(apply_resp.content),
    )
    assert inspect_resp.status_code == 200
    assert inspect_resp.json()["bookmarks"] == []


def test_bookmarks_apply_rejects_out_of_range_page(client):
    pdf = _make_pdf_bytes(3)
    response = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf),
        data={"bookmarks": json.dumps([{"level": 1, "title": "Too far", "page": 4}])},
    )
    assert response.status_code == 400
    assert "page 4" in response.json()["detail"].lower()
    assert "3 pages" in response.json()["detail"].lower()


def test_bookmarks_apply_warns_on_signed_pdf(client):
    signed = _make_signed_pdf_bytes()
    inspect_resp = client.post(
        "/api/v1/bookmarks/inspect",
        files=_pdf_file(signed, "signed.pdf"),
    )
    assert inspect_resp.status_code == 200
    assert inspect_resp.json()["has_signatures"] is True

    apply_resp = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(signed, "signed.pdf"),
        data={"bookmarks": json.dumps([{"level": 1, "title": "Page 1", "page": 1}])},
    )
    assert apply_resp.status_code == 200
    assert apply_resp.headers.get("x-job-code") == "SIGNATURES_INVALIDATED"
    assert "signed" in apply_resp.headers.get("x-job-notice", "").lower()


def test_bookmarks_apply_returns_422_for_encrypted_pdf(client):
    response = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(_make_encrypted_pdf_bytes(), "locked.pdf"),
        data={"bookmarks": json.dumps([{"level": 1, "title": "Intro", "page": 1}])},
    )
    assert response.status_code == 422
    assert response.json().get("code") == "ENCRYPTED_PDF"


def test_bookmarks_apply_rejects_deeply_nested_json_as_400(client):
    pdf = _make_pdf_bytes(2)
    response = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf),
        data={"bookmarks": "[" * 10000 + "]" * 10000},
    )
    assert response.status_code == 400
    assert "json array" in response.json()["detail"].lower()


def test_bookmarks_apply_requires_explicit_bookmarks_field(client):
    pdf = _make_pdf_bytes(2)
    missing = client.post("/api/v1/bookmarks/apply", files=_pdf_file(pdf))
    assert missing.status_code == 422
    assert "bookmarks" in missing.text.lower()

    blank = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf),
        data={"bookmarks": ""},
    )
    assert blank.status_code in (400, 422)


def test_bookmarks_inspect_and_apply_reject_zero_page_pdf(client):
    pdf = _make_zero_page_pdf_bytes()
    inspect = client.post("/api/v1/bookmarks/inspect", files=_pdf_file(pdf, "empty.pdf"))
    assert inspect.status_code == 400
    assert "no pages" in inspect.json()["detail"].lower()

    apply_resp = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf, "empty.pdf"),
        data={"bookmarks": "[]"},
    )
    assert apply_resp.status_code == 400
    assert "no pages" in apply_resp.json()["detail"].lower()


def test_bookmarks_reject_existing_external_destination(client):
    pdf = _make_pdf_bytes(3, toc=[[1, "External", -1], [1, "Safe", 2]])
    inspect = client.post("/api/v1/bookmarks/inspect", files=_pdf_file(pdf))
    assert inspect.status_code == 400
    assert "external or unsupported" in inspect.json()["detail"].lower()

    apply_resp = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf),
        data={"bookmarks": json.dumps([{"level": 1, "title": "Safe", "page": 2}])},
    )
    assert apply_resp.status_code == 400
    assert "external or unsupported" in apply_resp.json()["detail"].lower()


def test_bookmarks_reject_oversized_existing_outline(client):
    toc = [[1, f"Item {i}", 1] for i in range(MAX_BOOKMARKS + 1)]
    pdf = _make_pdf_bytes(2, toc=toc)
    inspect = client.post("/api/v1/bookmarks/inspect", files=_pdf_file(pdf))
    assert inspect.status_code == 400
    assert "more than 2,000" in inspect.json()["detail"].lower()

    apply_resp = client.post(
        "/api/v1/bookmarks/apply",
        files=_pdf_file(pdf),
        data={"bookmarks": "[]"},
    )
    assert apply_resp.status_code == 400
    assert "more than 2,000" in apply_resp.json()["detail"].lower()


def test_bookmarks_heading_detection_clears_text_preserve_images(tmp_path, monkeypatch):
    from PIL import Image as PILImage

    from app.tasks.pdf.bookmarks import engine as bookmarks_engine

    img = PILImage.new("RGB", (64, 64), (30, 120, 200))
    img_buf = io.BytesIO()
    img.save(img_buf, format="PNG")
    img_bytes = img_buf.getvalue()

    def _build_pdf(path, *, include_images: bool) -> None:
        doc = pymupdf.open()
        try:
            for i in range(1, 4):
                page = doc.new_page(width=595, height=842)
                if include_images:
                    page.insert_image(pymupdf.Rect(50, 250, 250, 450), stream=img_bytes)
                page.insert_text((72, 72), f"Chapter {i}: Overview", fontsize=22, fontname="hebo")
                page.insert_text((72, 110), f"Section {i}.1 Details", fontsize=15, fontname="hebo")
                page.insert_text(
                    (72, 145),
                    "This is regular body text repeated across the page so body size is clear. "
                    "More body text ensures the median font size is 11pt.",
                    fontsize=11,
                    fontname="helv",
                )
            doc.save(path)
        finally:
            doc.close()

    text_only_pdf = tmp_path / "text_only.pdf"
    with_images_pdf = tmp_path / "with_images.pdf"
    _build_pdf(text_only_pdf, include_images=False)
    _build_pdf(with_images_pdf, include_images=True)

    baseline = bookmarks_engine.inspect_bookmarks(str(text_only_pdf))
    assert baseline["detected_headings"]

    orig_get_text = pymupdf.Page.get_text
    calls: list[tuple[int, str, int | None]] = []

    def spy_get_text(self, option="text", *args, **kwargs):
        calls.append((self.number, option, kwargs.get("flags")))
        return orig_get_text(self, option, *args, **kwargs)

    expected_flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    assert expected_flags & pymupdf.TEXT_PRESERVE_IMAGES == 0
    monkeypatch.setattr(pymupdf.Page, "get_text", spy_get_text)

    result = bookmarks_engine.inspect_bookmarks(str(with_images_pdf))

    assert calls == [
        (0, "dict", expected_flags),
        (1, "dict", expected_flags),
        (2, "dict", expected_flags),
    ]
    assert result["detected_headings"] == baseline["detected_headings"]


def test_bookmarks_engine_saves_with_light_profile_for_file_and_bytes(tmp_path, monkeypatch):
    from app.tasks.pdf.bookmarks import engine as bookmarks_engine

    src = tmp_path / "input.pdf"
    src.write_bytes(_make_pdf_bytes(3))
    out_path = tmp_path / "bookmarked.pdf"

    recorded: list[dict[str, object]] = []
    real_save_document = bookmarks_engine.save_document

    class _SpyDocProxy:
        def __init__(self, real_doc) -> None:
            self._real_doc = real_doc
            self.save_kwargs: dict[str, object] | None = None

        def save(self, target, **save_kwargs) -> None:
            self.save_kwargs = dict(save_kwargs)
            self._real_doc.save(target, **save_kwargs)

    def _spy_save_document(doc, *, output_path, signatures_invalidated, profile):
        proxy = _SpyDocProxy(doc)
        result = real_save_document(
            proxy,
            output_path=output_path,
            signatures_invalidated=signatures_invalidated,
            profile=profile,
        )
        recorded.append(
            {
                "output_path": output_path,
                "signatures_invalidated": signatures_invalidated,
                "profile": profile,
                "save_kwargs": proxy.save_kwargs,
            }
        )
        return result

    monkeypatch.setattr(bookmarks_engine, "save_document", _spy_save_document)

    outline = [
        {"level": 1, "title": "Intro", "page": 1},
        {"level": 2, "title": "Details", "page": 3},
    ]

    meta = bookmarks_engine.apply_bookmarks(str(src), bookmarks=outline, output_path=str(out_path))
    assert meta == {"signatures_invalidated": False}
    assert out_path.read_bytes().startswith(b"%PDF-")

    raw_bytes = bookmarks_engine.apply_bookmarks(str(src), bookmarks=outline, output_path=None)
    assert isinstance(raw_bytes, bytes)
    assert raw_bytes.startswith(b"%PDF-")

    expected_flags = {
        "garbage": 1,
        "deflate": True,
        "deflate_images": False,
        "clean": False,
    }
    assert len(recorded) == 2
    assert recorded[0]["output_path"] == str(out_path)
    assert recorded[1]["output_path"] is None
    for entry in recorded:
        assert entry["profile"] == "light"
        assert entry["save_kwargs"] == expected_flags

    # Confirm outline round-trips identically for both modes
    for pdf_bytes in (out_path.read_bytes(), raw_bytes):
        check_path = tmp_path / "check.pdf"
        check_path.write_bytes(pdf_bytes)
        inspected = bookmarks_engine.inspect_bookmarks(str(check_path))
        assert inspected["bookmarks"] == outline
