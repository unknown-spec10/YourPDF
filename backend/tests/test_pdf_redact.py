from __future__ import annotations

import io
import json
import time

import pymupdf
import pytest
import re2
from fastapi.testclient import TestClient
from PIL import Image as PILImage
from pypdf import PdfReader, PdfWriter
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

from app.config import settings
from app.errors import InvalidRequest
from app.tasks.pdf.redact import apply_redaction_task, detect_pii_task
from app.tasks.pdf.redact.pii import (
    FlatPage,
    compile_custom_pattern,
    find_matches,
    flatten_dict,
    mask_preview,
    parse_hex_color,
    rects_for_range,
)
from app.tasks.pdf.redact.spec import parse_categories


def _pdf(
    path, text: str = "Secret SECRET_TOKEN email john@example.com card 4111111111111111"
) -> str:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setFont("Helvetica", 12)
    c.drawString(72, 720, text)
    c.save()
    path.write_bytes(buffer.getvalue())
    return str(path)


def _rotated_pdf(path, rotation: int) -> str:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setFont("Helvetica", 14)
    c.drawString(72, 720, "ROTATED_SECRET_TOKEN")
    c.save()
    doc = pymupdf.open(stream=buffer.getvalue(), filetype="pdf")
    page = doc[0]
    page.set_cropbox(pymupdf.Rect(50, 50, 545, 792))
    page.set_rotation(rotation)
    doc.save(path)
    doc.close()
    return str(path)


def _widget_pdf(path) -> str:
    doc = pymupdf.open()
    page = doc.new_page()
    widget = pymupdf.Widget()
    widget.field_name = "secret_field"
    widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    widget.rect = pymupdf.Rect(100, 100, 300, 140)
    page.add_widget(widget)
    doc.save(path)
    doc.close()
    return str(path)


def _encrypted(path) -> str:
    source = _pdf(path)
    reader = PdfReader(source)
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt("secret")
    buffer = io.BytesIO()
    writer.write(buffer)
    path.write_bytes(buffer.getvalue())
    return str(path)


def _flat(text: str) -> FlatPage:
    boxes = [(i * 5.0, 10.0, i * 5.0 + 4, 20.0) for i in range(len(text))]
    # Keep newline characters on the line they follow.
    line_ids: list[int] = []
    line = 0
    for char in text:
        line_ids.append(line)
        if char == "\n":
            line += 1
    return FlatPage(text, boxes, line_ids)


def test_flatten_dict_keeps_line_boxes():
    raw = {
        "blocks": [
            {
                "type": 0,
                "lines": [
                    {"spans": [{"text": "abc", "bbox": (0, 0, 30, 10)}]},
                    {"spans": [{"text": "def", "bbox": (0, 12, 30, 22)}]},
                ],
            }
        ]
    }
    flat = flatten_dict(raw)
    assert flat.text == "abc\ndef\n"
    assert flat.line_ids[:3] == [0, 0, 0]
    assert flat.line_ids[4:7] == [1, 1, 1]


def test_pii_categories_and_masking():
    page = _flat(
        "mail john@example.com phone +91 98765 43210 card 4111 1111 1111 1111 "
        "ssn 123-45-6789 aadhaar 2345 6789 0123 pan ABCDE1234F ip 192.168.1.1"
    )
    matches, truncated = find_matches(
        page,
        ["email", "phone", "credit_card", "ssn", "aadhaar", "pan", "ip"],
        [],
    )
    categories = {match.category for match in matches}

    assert not truncated
    assert {"email", "phone", "credit_card", "ssn", "aadhaar", "pan", "ip"} <= categories
    for match in matches:
        preview = mask_preview(match.category, page.text[match.start : match.end])
        assert page.text[match.start : match.end] not in preview


def test_credit_card_luhn_rejects_invalid_number():
    page = _flat("card 4111 1111 1111 1112")
    matches, _ = find_matches(page, ["credit_card"], [])
    assert matches == []


def test_normalized_spacing_maps_back_to_original_offsets():
    page = _flat("card 4111 1111 1111 1111 end")
    matches, _ = find_matches(page, ["credit_card"], [])
    assert len(matches) == 1
    match = matches[0]
    assert page.text[match.start : match.end] == "4111 1111 1111 1111"
    rects, bbox = rects_for_range(page, match.start, match.end, 600, 800)
    assert len(rects) == 1
    assert bbox is not None
    assert 0 <= rects[0][0] < rects[0][2] <= 1


def test_multi_line_numeric_match_returns_one_rect_per_line():
    page = _flat("4111 1111\n1111 1111")
    matches, _ = find_matches(page, ["credit_card"], [])
    assert len(matches) == 1
    rects, _ = rects_for_range(page, matches[0].start, matches[0].end, 600, 800)
    assert len(rects) == 2


def test_numeric_match_stops_at_a_line_break():
    # Text is flattened with a single newline per line, so the phone number used to absorb
    # the "1" of the next heading and paint a box on a line the value never touched.
    page = _flat("Contact +91 98300 45671\n1. Summary\nbody text")
    matches, _ = find_matches(page, ["phone"], [])
    assert len(matches) == 1
    assert page.text[matches[0].start : matches[0].end] == "+91 98300 45671"
    rects, _ = rects_for_range(page, matches[0].start, matches[0].end, 600, 800)
    assert len(rects) == 1


def test_match_cap_marks_truncated():
    page = _flat("a@example.com b@example.com")
    matches, truncated = find_matches(page, ["email"], [], max_matches=1)
    assert len(matches) == 1
    assert truncated is True


def test_custom_terms_and_parse_hex_color():
    page = _flat("keep SECRET_TOKEN")
    matches, _ = find_matches(page, [], ["secret_token"])
    assert len(matches) == 1
    assert matches[0].category == "custom"
    assert parse_hex_color("#000000") == (0.0, 0.0, 0.0)
    assert parse_hex_color("#fff") == (1.0, 1.0, 1.0)
    with pytest.raises(ValueError):
        parse_hex_color("black")


def _redactions_for(matches, page_count: int) -> list[dict]:
    return [
        {"page": match["page"], "x0": rect[0], "y0": rect[1], "x1": rect[2], "y1": rect[3]}
        for match in matches
        for rect in match["rects"]
    ]


def test_detect_is_deterministic_across_five_runs(tmp_path):
    source = tmp_path / "stable.pdf"
    path = _pdf(source)
    raw = source.read_bytes()

    runs: list[list[tuple]] = []
    for _ in range(5):
        source.write_bytes(raw)
        detection = detect_pii_task(
            path,
            categories=["email", "credit_card", "custom"],
            custom_terms=["SECRET_TOKEN"],
        )
        runs.append(
            [
                (
                    match["category"],
                    match["page"],
                    tuple(match["bbox"]),
                    tuple(tuple(rect) for rect in match["rects"]),
                )
                for match in detection.matches
            ]
        )

    assert runs[0], "the fixture should contain deterministic PII matches"
    assert all(run == runs[0] for run in runs[1:])


def test_detect_and_apply_removes_text_and_compressed_stream_content(tmp_path):
    source = _pdf(tmp_path / "secret.pdf")
    raw = (tmp_path / "secret.pdf").read_bytes()

    detection = detect_pii_task(
        source,
        categories=["custom"],
        custom_terms=["SECRET_TOKEN"],
    )
    assert detection.matches
    assert detection.matches[0]["preview"] != "SECRET_TOKEN"

    (tmp_path / "secret.pdf").write_bytes(raw)
    result = apply_redaction_task(
        source,
        redactions=_redactions_for(detection.matches, detection.page_count),
        strip_metadata=True,
        fill_color="#000000",
        original_filename="secret.pdf",
    )
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    assert "SECRET_TOKEN" not in doc[0].get_text()
    for xref in range(1, doc.xref_length()):
        try:
            stream = doc.xref_stream(xref)
        except Exception:
            continue
        if stream is not None:
            assert b"SECRET_TOKEN" not in stream
    assert b"SECRET_TOKEN" not in result.data
    doc.close()


@pytest.mark.parametrize("rotation", [90, 180, 270])
def test_redaction_on_rotated_and_cropped_pages(tmp_path, rotation):
    source = _rotated_pdf(tmp_path / f"rotated-{rotation}.pdf", rotation)
    raw = (tmp_path / f"rotated-{rotation}.pdf").read_bytes()

    detection = detect_pii_task(
        source, categories=["custom"], custom_terms=["ROTATED_SECRET_TOKEN"]
    )
    assert detection.matches

    (tmp_path / f"rotated-{rotation}.pdf").write_bytes(raw)
    result = apply_redaction_task(
        source,
        redactions=_redactions_for(detection.matches, detection.page_count),
        strip_metadata=True,
        fill_color="#000000",
        original_filename="rotated.pdf",
    )
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    assert "ROTATED_SECRET_TOKEN" not in doc[0].get_text()
    doc.close()


def test_transparent_image_redaction_does_not_crash(tmp_path):
    image = PILImage.new("RGBA", (64, 64), (200, 30, 30, 90))
    image_buffer = io.BytesIO()
    image.save(image_buffer, format="PNG")
    image_buffer.seek(0)

    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.drawImage(
        ImageReader(image_buffer),
        100,
        500,
        200,
        200,
    )
    c.save()
    path = tmp_path / "alpha.pdf"
    path.write_bytes(buffer.getvalue())

    result = apply_redaction_task(
        str(path),
        redactions=[{"page": 0, "x0": 0.1, "y0": 0.4, "x1": 0.6, "y1": 0.8}],
        strip_metadata=True,
        fill_color="#000000",
        original_filename="alpha.pdf",
    )
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    assert doc.page_count == 1
    doc.close()


def test_form_widget_inside_redaction_is_deleted(tmp_path):
    source = _widget_pdf(tmp_path / "widget.pdf")

    result = apply_redaction_task(
        source,
        redactions=[{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.6, "y1": 0.6}],
        strip_metadata=True,
        fill_color="#000000",
        original_filename="widget.pdf",
    )
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    assert list(doc[0].widgets()) == []
    doc.close()


def test_overlapping_annotations_and_links_are_deleted_while_preserving_others(tmp_path):
    source = tmp_path / "annots.pdf"
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    target_rect = pymupdf.Rect(100, 100, 320, 130)
    page.insert_text((105, 120), "canary@example.test", fontsize=12)

    # Overlapping annotations inside (80, 80, 340, 180)
    page.add_text_annot((150, 115), "CANARY_TEXT_NOTE")
    hl = page.add_highlight_annot(target_rect)
    hl.set_info(content="CANARY_HIGHLIGHT_COMMENT")
    # Place linked popup outside the redaction box to verify it is not orphaned.
    hl.set_popup(pymupdf.Rect(420, 500, 560, 600))
    hl.update()
    page.add_freetext_annot(pymupdf.Rect(100, 135, 300, 155), "CANARY_FREETEXT")
    page.insert_link(
        {
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(100, 155, 260, 175),
            "uri": "https://secret.example.test",
        }
    )

    # Non-overlapping annotations outside the redaction box
    page.add_text_annot((400, 700), "KEEP_TEXT_NOTE")
    keep_hl = page.add_highlight_annot(pymupdf.Rect(400, 650, 520, 670))
    keep_hl.set_info(content="KEEP_HIGHLIGHT_COMMENT")
    keep_hl.update()
    page.add_freetext_annot(pymupdf.Rect(400, 600, 540, 620), "KEEP_FREETEXT")
    page.insert_link(
        {
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(400, 740, 540, 760),
            "uri": "https://keep.example.test",
        }
    )

    doc.save(source)
    doc.close()

    result = apply_redaction_task(
        str(source),
        redactions=[
            {
                "page": 0,
                "x0": 80 / 600,
                "y0": 80 / 800,
                "x1": 340 / 600,
                "y1": 180 / 800,
            }
        ],
        strip_metadata=True,
        fill_color="#000000",
        original_filename="annots.pdf",
    )

    out_doc = pymupdf.open(stream=result.data, filetype="pdf")
    out_page = out_doc[0]
    remaining_annots = list(out_page.annots() or [])
    remaining_contents = {a.info.get("content") for a in remaining_annots}
    remaining_links = list(out_page.get_links() or [])
    remaining_uris = {link.get("uri") for link in remaining_links}

    assert remaining_contents == {
        "KEEP_TEXT_NOTE",
        "KEEP_HIGHLIGHT_COMMENT",
        "KEEP_FREETEXT",
    }
    assert remaining_uris == {"https://keep.example.test"}

    # Ensure no overlapping markers or orphaned popup remain in raw bytes or /Annots.
    for marker in (
        b"CANARY_TEXT_NOTE",
        b"CANARY_HIGHLIGHT_COMMENT",
        b"CANARY_FREETEXT",
        b"secret.example.test",
    ):
        assert marker not in result.data
    for xref in range(1, out_doc.xref_length()):
        try:
            stream = out_doc.xref_stream(xref)
        except Exception:
            continue
        if stream is not None:
            for marker in (
                b"CANARY_TEXT_NOTE",
                b"CANARY_HIGHLIGHT_COMMENT",
                b"CANARY_FREETEXT",
                b"secret.example.test",
            ):
                assert marker not in stream

    out_doc.close()


def test_redact_apply_endpoint_removes_overlapping_annotations(client: TestClient):
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    target_rect = pymupdf.Rect(100, 100, 320, 130)
    page.insert_text((105, 120), "canary@example.test", fontsize=12)
    page.add_text_annot((150, 115), "CANARY_TEXT_NOTE")
    hl = page.add_highlight_annot(target_rect)
    hl.set_info(content="CANARY_HIGHLIGHT_COMMENT")
    hl.update()
    pdf_bytes = doc.tobytes()
    doc.close()

    redactions = [
        {
            "page": 0,
            "x0": 80 / 600,
            "y0": 80 / 800,
            "x1": 340 / 600,
            "y1": 150 / 800,
        }
    ]
    response = client.post(
        "/api/v1/redact/apply",
        files={"file": ("annots.pdf", pdf_bytes, "application/pdf")},
        data={
            "redactions": json.dumps(redactions),
            "strip_metadata": "true",
            "fill_color": "#000000",
        },
    )
    assert response.status_code == 200, response.text
    out_bytes = response.content
    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    assert list(out_doc[0].annots() or []) == []
    assert b"CANARY_TEXT_NOTE" not in out_bytes
    assert b"CANARY_HIGHLIGHT_COMMENT" not in out_bytes
    assert "canary@example.test" not in out_doc[0].get_text()
    out_doc.close()


@pytest.mark.parametrize("rotation", [90, 180, 270])
def test_overlapping_annotations_deleted_on_rotated_and_cropped_pages(tmp_path, rotation):
    source = tmp_path / f"rotated-annot-{rotation}.pdf"
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    page.set_cropbox(pymupdf.Rect(50, 50, 550, 750))
    page.set_rotation(rotation)
    w, h = page.rect.width, page.rect.height
    page.add_text_annot((0.2 * w, 0.2 * h), f"ROT_SECRET_{rotation}")
    page.add_text_annot((0.8 * w, 0.8 * h), f"ROT_KEEP_{rotation}")
    doc.save(source)
    doc.close()

    result = apply_redaction_task(
        str(source),
        redactions=[{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.35, "y1": 0.35}],
        strip_metadata=True,
        fill_color="#000000",
        original_filename="rotated-annot.pdf",
    )
    out_doc = pymupdf.open(stream=result.data, filetype="pdf")
    contents = {a.info.get("content") for a in (out_doc[0].annots() or [])}
    assert contents == {f"ROT_KEEP_{rotation}"}
    assert f"ROT_SECRET_{rotation}".encode() not in result.data
    out_doc.close()


def test_malformed_annotation_failure_does_not_abort_other_deletions(tmp_path, monkeypatch):
    import app.tasks.pdf.redact.engine as engine

    source = tmp_path / "malformed.pdf"
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    page.add_text_annot((120, 120), "FIRST_NOTE")
    page.add_text_annot((160, 120), "SECOND_NOTE")
    doc.save(source)
    doc.close()

    original_delete = pymupdf.Page.delete_annot
    calls = {"count": 0}

    def flaky_delete(self, annot):
        calls["count"] += 1
        if calls["count"] == 1:
            raise RuntimeError("simulated malformed annotation")
        return original_delete(self, annot)

    monkeypatch.setattr(pymupdf.Page, "delete_annot", flaky_delete)

    out_bytes = engine.apply_redactions(
        str(source),
        redactions=[{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.4, "y1": 0.3}],
        strip_metadata=True,
        fill_color="#000000",
    )
    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    contents = {a.info.get("content") for a in (out_doc[0].annots() or [])}
    assert "SECOND_NOTE" not in contents
    assert b"SECOND_NOTE" not in out_bytes
    out_doc.close()


def test_metadata_is_cleared(tmp_path):
    source = _pdf(tmp_path / "meta.pdf")
    doc = pymupdf.open(source)
    doc.set_metadata({"title": "SECRET TITLE", "author": "Alice"})
    doc.set_xml_metadata("<x:xmpmeta>secret</x:xmpmeta>")
    doc.saveIncr()
    doc.close()

    result = apply_redaction_task(
        source,
        redactions=[{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.2, "y1": 0.2}],
        strip_metadata=True,
        fill_color="#000000",
        original_filename="meta.pdf",
    )
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    assert not doc.metadata.get("title")
    assert not doc.metadata.get("author")
    doc.close()


def test_time_budget_returns_partial_instead_of_hanging(tmp_path, monkeypatch):
    import app.tasks.pdf.redact.engine as engine

    source = _pdf(tmp_path / "budget.pdf")
    ticks = iter([0.0, 10.0, 10.0, 10.0])
    monkeypatch.setattr(engine.time, "monotonic", lambda: next(ticks, 10.0))
    result = engine.detect_pii(
        source,
        categories=["email"],
        custom_terms=[],
        time_budget_sec=1,
    )
    assert result["timed_out"] is True
    assert result["truncated"] is True


def test_encrypted_pdf_is_422_and_source_cap(tmp_path, monkeypatch):
    source = _encrypted(tmp_path / "locked.pdf")
    with pytest.raises(InvalidRequest) as excinfo:
        detect_pii_task(source, categories=["email"], custom_terms=[])
    assert excinfo.value.http_status == 422
    assert excinfo.value.code == "ENCRYPTED_PDF"

    monkeypatch.setattr(settings, "max_source_pages", 1)
    source = _pdf(tmp_path / "two.pdf")
    # Reuse a 2-page document for the cap.
    doc = pymupdf.open(source)
    doc.new_page()
    doc.saveIncr()
    doc.close()
    with pytest.raises(InvalidRequest) as excinfo:
        detect_pii_task(source, categories=["email"], custom_terms=[])
    assert excinfo.value.http_status == 400


def test_redact_endpoints(client: TestClient, tmp_path):
    source = _pdf(tmp_path / "endpoint.pdf")

    response = client.post(
        "/api/v1/redact/detect-pii",
        files={"file": ("endpoint.pdf", open(source, "rb").read(), "application/pdf")},
        data={"categories": json.dumps(["email"]), "custom_terms": json.dumps(["SECRET_TOKEN"])},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["page_count"] == 1
    assert body["matches"]
    assert all("preview" in match and "rects" in match for match in body["matches"])

    redactions = _redactions_for(body["matches"], 1)
    response = client.post(
        "/api/v1/redact/apply",
        files={"file": ("endpoint.pdf", open(source, "rb").read(), "application/pdf")},
        data={
            "redactions": json.dumps(redactions),
            "strip_metadata": "true",
            "fill_color": "#000000",
        },
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    assert 'filename="redacted_endpoint.pdf"' in response.headers["content-disposition"]
    doc = pymupdf.open(stream=response.content, filetype="pdf")
    assert "SECRET_TOKEN" not in doc[0].get_text()
    doc.close()


@pytest.mark.parametrize(
    "redactions",
    ["", "[]", "not-json", json.dumps([{"page": 0, "x0": 0.8, "y0": 0.1, "x1": 0.2, "y1": 0.2}])],
)
def test_invalid_redactions_are_400(client: TestClient, tmp_path, redactions):
    source = _pdf(tmp_path / "bad-redaction.pdf")
    response = client.post(
        "/api/v1/redact/apply",
        files={"file": ("bad.pdf", open(source, "rb").read(), "application/pdf")},
        data={"redactions": redactions},
    )
    assert response.status_code in {400, 422}


def test_bad_magic_is_400(client: TestClient):
    response = client.post(
        "/api/v1/redact/detect-pii",
        files={"file": ("bad.pdf", b"not a pdf", "application/pdf")},
        data={"categories": json.dumps(["email"])},
    )
    assert response.status_code == 400
    assert "valid PDF" in response.json()["detail"]


def test_compile_custom_pattern_and_match_modes():
    # Default: case-insensitive literal substring (backward-compatible)
    page = _flat("Client designates John, john, and Sarah Johnson.")
    default_matches, _ = find_matches(page, [], ["John"])
    assert [page.text[m.start : m.end] for m in default_matches] == ["John", "john", "John"]

    # Whole word: isolates standalone 'John' / 'john' from 'Johnson'
    whole_matches, _ = find_matches(page, [], ["John"], whole_word=True)
    assert [page.text[m.start : m.end] for m in whole_matches] == ["John", "john"]

    # Case sensitive + whole word: matches only exact 'John'
    exact_matches, _ = find_matches(page, [], ["John"], whole_word=True, case_sensitive=True)
    assert [page.text[m.start : m.end] for m in exact_matches] == ["John"]

    # Case sensitive substring: matches 'John' in both 'John' and 'Johnson', skips 'john'
    case_matches, _ = find_matches(page, [], ["John"], case_sensitive=True)
    assert [page.text[m.start : m.end] for m in case_matches] == ["John", "John"]

    # Literal mode escapes regex metacharacters
    literal_pattern = compile_custom_pattern(r"a+b(1)", use_regex=False)
    assert literal_pattern.search("prefix a+b(1) suffix")
    assert not literal_pattern.search("aaab1")


def test_regex_match_mode_with_comma_quantifiers_and_zero_length_safety():
    page = _flat("IBAN: DE89 370400440532013000 and ID: ACCT-12345")
    matches, _ = find_matches(
        page,
        [],
        [r"DE\d{2}\s?\d{4,18}", r"ACCT-\d{3,6}"],
        whole_word=True,
        use_regex=True,
    )
    assert [page.text[m.start : m.end] for m in matches] == [
        "DE89 370400440532013000",
        "ACCT-12345",
    ]

    # Zero-length regex matches (e.g. anchors/boundaries) are safely skipped
    zero_matches, _ = find_matches(page, [], [r"^", r"\b", r""], use_regex=True)
    assert zero_matches == []


def test_regex_whole_word_boundaries():
    page = _flat("John, john, Johnson, foo_John, John_bar, and John")
    matches, _ = find_matches(page, [], [r"John"], whole_word=True, use_regex=True)
    assert [page.text[m.start : m.end] for m in matches] == ["John", "john", "John"]

    exact, _ = find_matches(
        page, [], [r"John"], whole_word=True, case_sensitive=True, use_regex=True
    )
    assert [page.text[m.start : m.end] for m in exact] == ["John", "John"]


def test_parse_categories_validates_regex_when_enabled():
    # Invalid regex is allowed as a literal when use_regex=False
    cats, terms = parse_categories("[]", json.dumps(["[unclosed"]), use_regex=False)
    assert cats == []
    assert terms == ["[unclosed"]

    # Invalid regex raises InvalidRequest (HTTP 400) when use_regex=True
    with pytest.raises(InvalidRequest) as excinfo:
        parse_categories("[]", json.dumps(["[unclosed"]), use_regex=True)
    assert excinfo.value.http_status == 400
    assert "Invalid regular expression" in str(excinfo.value)

    # Valid regex with comma quantifier passes
    _, regex_terms = parse_categories(
        "[]",
        json.dumps([r"DE\d{2}\s?\d{4,18}"]),
        whole_word=True,
        use_regex=True,
    )
    assert regex_terms == [r"DE\d{2}\s?\d{4,18}"]


def test_parse_categories_rejects_unsupported_pcre_regex_constructs():
    # RE2 does not support lookarounds or backreferences; refuse up front with HTTP 400.
    for pattern in (r"(?=(a+)+b)", r"(?<=foo)bar", r"(a)\1"):
        with pytest.raises(InvalidRequest) as excinfo:
            parse_categories("[]", json.dumps([pattern]), use_regex=True)
        assert excinfo.value.http_status == 400
        assert "Invalid regular expression" in str(excinfo.value)
        assert "not supported" in str(excinfo.value)

    # Ordinary quantified patterns stay allowed.
    for pattern in (r"(ab)+", r"\d{4}-\d{2}", r"a+", r"(?:ab|cd)+", r"DE\d{2}\s?\d{4,18}"):
        _, terms = parse_categories("[]", json.dumps([pattern]), use_regex=True)
        assert terms == [pattern]


def test_re2_executes_backtracking_shapes_in_linear_time():
    # Patterns that cause catastrophic backtracking in Python's re engine run in
    # guaranteed linear time under RE2.
    page = _flat("a" * 30 + "!")
    for pattern in (r"(a+)+$", r"(x+x+)+y", r"(\w+\s?)*$", r"(a|a)+b", r"a+a+a+a+a+b"):
        started = time.monotonic()
        matches, _ = find_matches(page, [], [pattern], use_regex=True)
        elapsed = time.monotonic() - started
        assert matches == []
        assert elapsed < 1.0, f"Pattern {pattern!r} took {elapsed:.2f}s"


def test_compile_custom_pattern_rejects_lookaround_directly():
    with pytest.raises(re2.error):
        compile_custom_pattern(r"(?=(a+)+b)", use_regex=True)
    # Literal mode never parses the term as a pattern.
    compile_custom_pattern(r"(?=(a+)+b)", use_regex=False)


def test_detect_pii_engine_maps_re2_error_to_invalid_request(tmp_path):
    import app.tasks.pdf.redact.engine as engine

    source = _pdf(tmp_path / "re2-err.pdf", text="a" * 30 + "!")
    for pattern in (r"(?=(a+)+b)", r"(a)\1"):
        with pytest.raises(InvalidRequest) as excinfo:
            engine.detect_pii(source, categories=[], custom_terms=[pattern], use_regex=True)
        assert excinfo.value.http_status == 400
        assert "Invalid regular expression" in str(excinfo.value)


def test_detect_pii_endpoint_redos_regression(client: TestClient, tmp_path):
    source = _pdf(tmp_path / "redos-probe.pdf", text="a" * 30 + "!")
    pdf_bytes = open(source, "rb").read()

    # Lookaround with nested quantifier is rejected up front with HTTP 400.
    lookaround_resp = client.post(
        "/api/v1/redact/detect-pii",
        files={"file": ("probe.pdf", pdf_bytes, "application/pdf")},
        data={
            "categories": "[]",
            "custom_terms": json.dumps([r"(?=(a+)+b)"]),
            "use_regex": "true",
        },
    )
    assert lookaround_resp.status_code == 400
    assert "Invalid regular expression" in lookaround_resp.json()["detail"]

    # Overlapping alternation and sequential quantifiers execute in linear time.
    for pattern in (r"(a|a)+b", r"a+a+a+a+a+b"):
        started = time.monotonic()
        resp = client.post(
            "/api/v1/redact/detect-pii",
            files={"file": ("probe.pdf", pdf_bytes, "application/pdf")},
            data={
                "categories": "[]",
                "custom_terms": json.dumps([pattern]),
                "use_regex": "true",
            },
        )
        elapsed = time.monotonic() - started
        assert resp.status_code == 200, resp.text
        assert resp.json()["matches"] == []
        assert elapsed < 2.0, f"Pattern {pattern!r} took {elapsed:.2f}s"


def test_detect_pii_endpoint_match_modes_and_invalid_regex_400(client: TestClient, tmp_path):
    source = _pdf(
        tmp_path / "modes.pdf",
        text="John meets john and Sarah Johnson. IBAN DE89 370400440532013000.",
    )
    pdf_bytes = open(source, "rb").read()

    # Invalid regex returns 400 even before touching the PDF
    bad_response = client.post(
        "/api/v1/redact/detect-pii",
        files={"file": ("modes.pdf", b"not-even-a-pdf", "application/pdf")},
        data={
            "categories": "[]",
            "custom_terms": json.dumps(["[unclosed"]),
            "use_regex": "true",
        },
    )
    assert bad_response.status_code == 400
    assert "Invalid regular expression" in bad_response.json()["detail"]

    # Default flags (omitted) remain case-insensitive substring -> 3 matches for 'John'
    default_resp = client.post(
        "/api/v1/redact/detect-pii",
        files={"file": ("modes.pdf", pdf_bytes, "application/pdf")},
        data={"categories": "[]", "custom_terms": json.dumps(["John"])},
    )
    assert default_resp.status_code == 200, default_resp.text
    assert len(default_resp.json()["matches"]) == 3

    # Whole word + case sensitive + regex -> 1 match for 'John' and 1 for IBAN
    strict_resp = client.post(
        "/api/v1/redact/detect-pii",
        files={"file": ("modes.pdf", pdf_bytes, "application/pdf")},
        data={
            "categories": "[]",
            "custom_terms": json.dumps(["John", r"DE\d{2}\s?\d{4,18}"]),
            "whole_word": "true",
            "case_sensitive": "true",
            "use_regex": "true",
        },
    )
    assert strict_resp.status_code == 200, strict_resp.text
    matches = strict_resp.json()["matches"]
    assert len(matches) == 2
    assert all(m["category"] == "custom" for m in matches)


def test_time_budget_stops_between_custom_patterns(tmp_path, monkeypatch):
    import app.tasks.pdf.redact.engine as engine

    source = _pdf(tmp_path / "multi-pattern.pdf", text="ALPHA_TOKEN BETA_TOKEN GAMMA_TOKEN")
    calls = {"n": 0}

    def fake_monotonic() -> float:
        calls["n"] += 1
        # Stay within budget for start + page entry + first custom pattern, then expire.
        return 0.0 if calls["n"] <= 4 else 10.0

    monkeypatch.setattr(engine.time, "monotonic", fake_monotonic)
    result = engine.detect_pii(
        source,
        categories=[],
        custom_terms=["ALPHA_TOKEN", "BETA_TOKEN", "GAMMA_TOKEN"],
        time_budget_sec=1.0,
    )
    assert result["timed_out"] is True
    assert result["truncated"] is True
