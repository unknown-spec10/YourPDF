from __future__ import annotations

import io
import json
import time

import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image as PILImage
from pypdf import PdfReader, PdfWriter
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

from app.config import settings
from app.errors import InvalidRequest
from app.tasks.pdf.redact import apply_redaction_task, detect_pii_task, pii as pii_module
from app.tasks.pdf.redact.pii import (
    FlatPage,
    RegexCompileError,
    compile_custom_pattern,
    find_matches,
    flatten_dict,
    flatten_rawdict,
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


def test_flatten_dict_skips_non_text_empty_lines_and_reuses_span_box():
    raw = {
        "blocks": [
            {"type": 1, "lines": [{"spans": [{"text": "img", "bbox": (0, 0, 10, 10)}]}]},
            {
                "type": 0,
                "lines": [
                    {"spans": [{"text": "", "bbox": (0, 0, 10, 10)}]},
                    {
                        "spans": [
                            {"text": "ab", "bbox": [1, 2, 11, 12]},
                            {"text": "c", "bbox": ()},
                        ]
                    },
                    {"spans": [{"text": "d"}]},
                ],
            },
        ]
    }
    flat = flatten_dict(raw)
    assert flat.text == "abc\nd\n"
    assert flat.bboxes == [
        (1.0, 2.0, 11.0, 12.0),
        (1.0, 2.0, 11.0, 12.0),
        None,
        None,
        None,
        None,
    ]
    assert flat.bboxes[0] is flat.bboxes[1]
    assert flat.line_ids == [0, 0, 0, 0, 1, 1]


def test_flatten_rawdict_handles_multiline_non_text_missing_boxes_and_empty_chars():
    raw = {
        "blocks": [
            {
                "type": 1,
                "lines": [
                    {"spans": [{"chars": [{"c": "X", "bbox": (0, 0, 5, 5)}]}]},
                ],
            },
            {
                "type": 0,
                "lines": [
                    {"spans": [{"chars": [{"c": ""}, {"c": None}, {}]}]},
                    {
                        "spans": [
                            {
                                "chars": [
                                    {"c": "a", "bbox": (0, 0, 10, 10)},
                                    {"c": "", "bbox": (10, 0, 15, 10)},
                                    {"c": None, "bbox": (15, 0, 20, 10)},
                                    {"c": "b", "bbox": [10, 0, 20, 10]},
                                ]
                            },
                            {
                                "chars": [
                                    {"c": "c"},
                                    {"c": "d", "bbox": None},
                                ]
                            },
                        ]
                    },
                    {
                        "spans": [
                            {
                                "chars": [
                                    {"c": "e", "bbox": ()},
                                    {"c": "f", "bbox": []},
                                    {"c": "g", "bbox": (0, 12, 10, 22)},
                                ]
                            }
                        ]
                    },
                ],
            },
        ]
    }
    flat = flatten_rawdict(raw)
    assert flat.text == "abcd\nefg\n"
    assert flat.bboxes == [
        (0.0, 0.0, 10.0, 10.0),
        (10.0, 0.0, 20.0, 10.0),
        None,
        None,
        None,
        None,
        None,
        (0.0, 12.0, 10.0, 22.0),
        None,
    ]
    assert flat.line_ids == [0, 0, 0, 0, 0, 1, 1, 1, 1]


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


def _multipage_pdf(path, page_count: int) -> str:
    doc = pymupdf.open()
    for _ in range(page_count):
        doc.new_page(width=200, height=200)
    doc.save(path)
    doc.close()
    return str(path)


def test_apply_redaction_enforces_max_source_pages(tmp_path, monkeypatch):
    one_redaction = [{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.2, "y1": 0.2}]

    monkeypatch.setattr(settings, "max_source_pages", 2)
    oversized = _multipage_pdf(tmp_path / "three_over.pdf", 3)
    with pytest.raises(InvalidRequest) as excinfo:
        apply_redaction_task(
            oversized,
            redactions=one_redaction,
            strip_metadata=True,
            fill_color="#000000",
            original_filename="three.pdf",
        )
    assert excinfo.value.http_status == 400
    assert excinfo.value.code == "SOURCE_BUDGET_EXCEEDED"

    # At the configured limit: succeeds.
    monkeypatch.setattr(settings, "max_source_pages", 3)
    at_limit = _multipage_pdf(tmp_path / "three_ok.pdf", 3)
    result = apply_redaction_task(
        at_limit,
        redactions=one_redaction,
        strip_metadata=True,
        fill_color="#000000",
        original_filename="three.pdf",
    )
    out = pymupdf.open(stream=result.data, filetype="pdf")
    assert out.page_count == 3
    out.close()

    # Limit disabled (0): succeeds.
    monkeypatch.setattr(settings, "max_source_pages", 0)
    unlimited = _multipage_pdf(tmp_path / "three_unlimited.pdf", 3)
    result = apply_redaction_task(
        unlimited,
        redactions=one_redaction,
        strip_metadata=True,
        fill_color="#000000",
        original_filename="three.pdf",
    )
    out = pymupdf.open(stream=result.data, filetype="pdf")
    assert out.page_count == 3
    out.close()


def test_redact_apply_endpoint_enforces_max_source_pages(client: TestClient, tmp_path, monkeypatch):
    pdf_bytes = open(_multipage_pdf(tmp_path / "three_ep.pdf", 3), "rb").read()
    one_redaction = json.dumps([{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.2, "y1": 0.2}])

    monkeypatch.setattr(settings, "max_source_pages", 2)
    response = client.post(
        "/api/v1/redact/apply",
        files={"file": ("oversized.pdf", pdf_bytes, "application/pdf")},
        data={"redactions": one_redaction},
    )
    assert response.status_code == 400
    assert response.json().get("code") == "SOURCE_BUDGET_EXCEEDED"

    monkeypatch.setattr(settings, "max_source_pages", 3)
    response = client.post(
        "/api/v1/redact/apply",
        files={"file": ("within.pdf", pdf_bytes, "application/pdf")},
        data={"redactions": one_redaction},
    )
    assert response.status_code == 200, response.text

    monkeypatch.setattr(settings, "max_source_pages", 0)
    response = client.post(
        "/api/v1/redact/apply",
        files={"file": ("unlimited.pdf", pdf_bytes, "application/pdf")},
        data={"redactions": one_redaction},
    )
    assert response.status_code == 200, response.text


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
    with pytest.raises(RegexCompileError):
        compile_custom_pattern(r"(?=(a+)+b)", use_regex=True)
    # Literal mode never parses the term as a pattern.
    compile_custom_pattern(r"(?=(a+)+b)", use_regex=False)


def test_re2_ascii_semantics_are_explicit():
    # Accepted RE2 patterns differ from Python re on str: \w/\d are ASCII classes and $
    # is end-of-text only. These pins document the accepted semantics (also in the UI copy).
    page = _flat("café ١٢٣45")
    matches, _ = find_matches(page, [], [r"\w+"], use_regex=True)
    assert [page.text[m.start : m.end] for m in matches] == ["caf", "45"]

    page_nl = _flat("abc\n")
    matches_nl, _ = find_matches(page_nl, [], [r"abc$"], use_regex=True)
    assert matches_nl == []
    matches_end, _ = find_matches(_flat("abc"), [], [r"abc$"], use_regex=True)
    assert len(matches_end) == 1


def test_re2_whole_word_candidate_cap_counts_only_valid_matches():
    # 2100 boundary-invalid raw matches precede one valid match; with the default 2000
    # candidate cap the valid match must still be found (filter before cap).
    text = "xabc " * 2100 + "abc"
    page = _flat(text)
    matches, _ = find_matches(page, [], ["abc"], whole_word=True, use_regex=True)
    assert matches
    last = matches[-1]
    assert page.text[last.start : last.end] == "abc"
    assert last.start == len(text) - 3


def test_format_regex_error_notes_only_for_unsupported_constructs():
    with pytest.raises(InvalidRequest) as lookaround:
        parse_categories("[]", json.dumps([r"(?=x)a"]), use_regex=True)
    assert "lookarounds and atomic groups are not supported" in str(lookaround.value)

    with pytest.raises(InvalidRequest) as backref:
        parse_categories("[]", json.dumps([r"(a)\1"]), use_regex=True)
    assert "backreferences are not supported" in str(backref.value)

    # Other invalid escapes get no misleading suffix, still a 400.
    with pytest.raises(InvalidRequest) as bad_escape:
        parse_categories("[]", json.dumps([r"abc\Z"]), use_regex=True)
    assert "not supported" not in str(bad_escape.value)


def test_pii_module_does_not_import_re2_at_top_level():
    # The parent process imports pii via spec.py on every redact request; re2 must load
    # lazily on first regex compile, never at module import.
    assert not hasattr(pii_module, "re2")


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


def test_detect_pii_skips_page_is_scanned_on_digital_pages_and_keeps_scanned_pages(
    tmp_path, monkeypatch
):
    import app.tasks.pdf.redact.engine as engine

    source = tmp_path / "mixed.pdf"
    doc = pymupdf.open()
    # Page 0: digital page with PII
    p0 = doc.new_page(width=600, height=800)
    p0.insert_text((72, 72), "Contact alice@example.com for details.", fontsize=12)
    # Page 1: image-only scanned page (no text layer)
    p1 = doc.new_page(width=600, height=800)
    img = PILImage.new("RGB", (64, 64), (240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    p1.insert_image(pymupdf.Rect(50, 50, 250, 250), stream=buf.getvalue())
    # Page 2: OCR-layered page (invisible text, render_mode=3)
    p2 = doc.new_page(width=600, height=800)
    p2.insert_text((72, 72), "OCR bob@example.com", fontsize=12, render_mode=3)
    # Page 3: blank page (no text, no images)
    doc.new_page(width=600, height=800)
    doc.save(source)
    doc.close()

    checked_pages: list[int] = []
    original_page_is_scanned = engine.page_is_scanned

    def spy_page_is_scanned(page):
        checked_pages.append(page.number)
        return original_page_is_scanned(page)

    monkeypatch.setattr(engine, "page_is_scanned", spy_page_is_scanned)

    result = engine.detect_pii(str(source), categories=["email"], custom_terms=[])

    # Digital page 0 and OCR-layered page 2 both have plain text and must skip page_is_scanned.
    assert checked_pages == [1, 3]
    assert result["scanned_pages"] == [1, 3]
    assert sorted(m["page"] for m in result["matches"]) == [0, 2]


def test_page_text_flags_single_pass_early_return():
    from app.tasks.pdf.textlayer import page_text_flags

    class _CountingSpans:
        def __init__(self, items: list[dict]):
            self._items = items
            self.iterated = 0

        def __iter__(self):
            for item in self._items:
                self.iterated += 1
                yield item

    class _FakePage:
        def __init__(self, spans):
            self._spans = spans

        def get_texttrace(self):
            return self._spans

    spans = _CountingSpans([{"type": 0}, {"type": 3}, {"type": 0}, {"type": 3}])
    assert page_text_flags(_FakePage(spans)) == (True, True)
    assert spans.iterated == 2

    assert page_text_flags(_FakePage([])) == (False, False)
    assert page_text_flags(_FakePage([{"type": 0}])) == (True, False)
    assert page_text_flags(_FakePage([{"type": 3}])) == (False, True)


def test_find_matches_normalizes_once_for_credit_card_and_phone(monkeypatch):
    import app.tasks.pdf.redact.pii as pii

    calls = {"count": 0}
    original = pii.normalize_with_map

    def spy_normalize(text: str, drop: set[str]):
        calls["count"] += 1
        return original(text, drop)

    monkeypatch.setattr(pii, "normalize_with_map", spy_normalize)

    page = _flat("card 4111 1111 1111 1111 and phone +1 (555) 234-5678")
    matches, truncated = find_matches(page, ["credit_card", "phone"], [])
    assert not truncated
    assert calls["count"] == 1
    assert {m.category for m in matches} == {"credit_card", "phone"}

    calls["count"] = 0
    find_matches(page, ["email"], [])
    assert calls["count"] == 0


def test_bisect_overlaps_boundaries_and_search_order():
    from app.tasks.pdf.redact.pii import _overlaps

    occupied = [(10, 20), (30, 40)]
    # Adjacent intervals (prev_end == start or end == next_start) do not overlap.
    assert _overlaps(0, 10, occupied) is False
    assert _overlaps(20, 30, occupied) is False
    assert _overlaps(40, 50, occupied) is False
    # Partial, contained, enclosing, same-start, and exact-duplicate intervals overlap.
    assert _overlaps(5, 11, occupied) is True
    assert _overlaps(10, 15, occupied) is True
    assert _overlaps(10, 20, occupied) is True
    assert _overlaps(10, 25, occupied) is True
    assert _overlaps(12, 18, occupied) is True
    assert _overlaps(19, 31, occupied) is True

    # Adjacent custom terms (prev_end == start) are both kept; overlapping lower-priority
    # categories lose to higher-priority categories per SEARCH_ORDER. (The third term
    # duplicates AA's span and adds zero-width matches the overlap guard skips — the role a
    # lookahead term played before RE2, which rejects lookarounds.)
    page = _flat("AABB card 4111 1111 1111 1111 ssn 123-45-6789")
    matches, _ = find_matches(
        page,
        ["credit_card", "ssn", "phone"],
        ["AA", "BB", "AA|"],
        use_regex=True,
    )
    by_text = {(page.text[m.start : m.end], m.category) for m in matches}
    assert ("AA", "custom") in by_text
    assert ("BB", "custom") in by_text
    # Credit card and SSN win over phone per SEARCH_ORDER.
    assert ("4111 1111 1111 1111", "credit_card") in by_text
    assert ("123-45-6789", "ssn") in by_text
    assert all(m.category != "phone" for m in matches)


def test_detect_pii_probe_short_circuits_with_max_matches_one(tmp_path, monkeypatch):
    import app.tasks.pdf.redact.engine as engine
    import app.tasks.pdf.redact.pii as pii

    source = _pdf(
        tmp_path / "probe.pdf",
        text="a@example.com b@example.com 4111 1111 1111 1111 +1-555-234-5678",
    )
    recorded_calls: list[tuple[int, int, int]] = []
    original_find = pii.find_matches

    def spy_find(page, *args, **kwargs):
        recorded_calls.append((len(page.bboxes), len(page.line_ids), kwargs.get("max_matches", -1)))
        return original_find(page, *args, **kwargs)

    monkeypatch.setattr(pii, "find_matches", spy_find)

    result = engine.detect_pii(
        source,
        categories=["email", "credit_card", "phone"],
        custom_terms=[],
    )
    assert len(recorded_calls) == 2
    # First call is the probe: empty bboxes/line_ids and max_matches=1.
    assert recorded_calls[0] == (0, 0, 1)
    # Second call is the real pass with populated char boxes and full match budget.
    assert recorded_calls[1][0] > 0
    assert recorded_calls[1][1] > 0
    assert recorded_calls[1][2] == pii.MAX_PII_MATCHES
    assert len(result["matches"]) == 4


def test_detect_pii_get_text_clears_text_preserve_images(tmp_path, monkeypatch):
    import app.tasks.pdf.redact.engine as engine

    img = PILImage.new("RGB", (64, 64), (30, 120, 200))
    img_buf = io.BytesIO()
    img.save(img_buf, format="PNG")
    img_bytes = img_buf.getvalue()

    pdf_path = tmp_path / "mixed_density_images.pdf"
    doc = pymupdf.open()

    # Page 0: default (len(plain) <= 4000) -> rawdict branch.
    page0 = doc.new_page(width=595, height=842)
    page0.insert_image(pymupdf.Rect(50, 50, 200, 200), stream=img_bytes)
    page0.insert_text((50, 250), "Contact alice@example.com for details.", fontsize=12)

    # Page 1: dense (len(plain) > 4000) -> dict branch.
    page1 = doc.new_page(width=595, height=842)
    page1.insert_image(pymupdf.Rect(50, 50, 200, 200), stream=img_bytes)
    page1.insert_text((50, 240), "Contact bob@example.com for details.", fontsize=12)
    filler = " ".join(f"word{i:04d}" for i in range(520))
    page1.insert_textbox(pymupdf.Rect(50, 260, 545, 810), filler, fontsize=7)

    assert len(doc[0].get_text("text")) <= 4000
    assert len(doc[1].get_text("text")) > 4000
    doc.save(pdf_path)
    doc.close()

    orig_get_text = pymupdf.Page.get_text
    calls: list[tuple[int, str, int | None]] = []

    def spy_get_text(self, option="text", *args, **kwargs):
        calls.append((self.number, option, kwargs.get("flags")))
        return orig_get_text(self, option, *args, **kwargs)

    expected_dict_flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    expected_rawdict_flags = pymupdf.TEXTFLAGS_RAWDICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    monkeypatch.setattr(pymupdf.Page, "get_text", spy_get_text)

    result = engine.detect_pii(
        str(pdf_path),
        categories=["email"],
        custom_terms=[],
    )

    assert calls == [
        (0, "text", None),
        (0, "rawdict", expected_rawdict_flags),
        (1, "text", None),
        (1, "dict", expected_dict_flags),
    ]
    assert result["scanned_pages"] == []
    assert len(result["matches"]) == 2
    assert [m["page"] for m in result["matches"]] == [0, 1]
    for match in result["matches"]:
        assert match["category"] == "email"
        assert match["rects"]
        x0, y0, x1, y1 = match["bbox"]
        assert 0.0 <= x0 < x1 <= 1.0
        assert 0.0 <= y0 < y1 <= 1.0
