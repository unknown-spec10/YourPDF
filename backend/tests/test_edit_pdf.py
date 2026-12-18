"""Tests for the Edit PDF endpoints, manifest spec, and PyMuPDF worker."""

from __future__ import annotations

import io
import json
from pathlib import Path

import pymupdf
import pytest
from PIL import Image

from app import notices
from app.errors import InvalidRequest
from app.storage import tmp_root
from app.tasks.pdf.edit.spec import (
    MAX_ANNOTATIONS,
    MAX_EDIT_ASSETS,
    MAX_FORM_UPDATES,
    parse_annotations,
    parse_form_updates,
)


def _make_acroform_pdf(*, rotation: int = 0, readonly_field: bool = False) -> bytes:
    """Create a 2-page PDF with text, checkbox, dropdown, and radio AcroForm widgets."""
    doc = pymupdf.open()
    page1 = doc.new_page(width=612, height=792)
    page1.insert_text((72, 72), "Service Agreement - Clause 1: Standard terms apply.", fontsize=12)

    text_widget = pymupdf.Widget()
    text_widget.field_name = "client_name"
    text_widget.field_label = "Client Name"
    text_widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    text_widget.rect = pymupdf.Rect(72, 110, 280, 136)
    text_widget.field_value = "Initial Corp"
    page1.add_widget(text_widget)

    if readonly_field:
        locked_widget = pymupdf.Widget()
        locked_widget.field_name = "locked_field"
        locked_widget.field_label = "Locked Field"
        locked_widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        locked_widget.rect = pymupdf.Rect(72, 260, 280, 286)
        locked_widget.field_value = "Fixed"
        locked_widget.field_flags = pymupdf.PDF_FIELD_IS_READ_ONLY
        page1.add_widget(locked_widget)

    cb_widget = pymupdf.Widget()
    cb_widget.field_name = "agree_terms"
    cb_widget.field_label = "Agree to Terms"
    cb_widget.field_type = pymupdf.PDF_WIDGET_TYPE_CHECKBOX
    cb_widget.rect = pymupdf.Rect(72, 160, 90, 178)
    cb_widget.field_value = False
    page1.add_widget(cb_widget)

    dd_widget = pymupdf.Widget()
    dd_widget.field_name = "plan_tier"
    dd_widget.field_label = "Plan Tier"
    dd_widget.field_type = pymupdf.PDF_WIDGET_TYPE_COMBOBOX
    dd_widget.rect = pymupdf.Rect(72, 200, 240, 224)
    dd_widget.choice_values = ["Starter", "Pro", "Enterprise"]
    dd_widget.field_value = "Starter"
    page1.add_widget(dd_widget)

    if rotation:
        page1.set_rotation(rotation)

    page2 = doc.new_page(width=612, height=792)
    page2.insert_text((72, 72), "Page 2 signature block", fontsize=12)

    # Refresh handle after adding second page (PyMuPDF 1.28+ invalidates earlier handles).
    p2 = doc[1]
    notes_widget = pymupdf.Widget()
    notes_widget.field_name = "reviewer_notes"
    notes_widget.field_label = "Reviewer Notes"
    notes_widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    notes_widget.field_flags = pymupdf.PDF_TX_FIELD_IS_MULTILINE
    notes_widget.rect = pymupdf.Rect(72, 120, 400, 200)
    notes_widget.field_value = ""
    p2.add_widget(notes_widget)

    data = doc.tobytes()
    doc.close()
    return data


def _make_plain_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 72), "Plain contract page with no form fields.", fontsize=12)
    data = doc.tobytes()
    doc.close()
    return data


def _make_repeated_field_pdf() -> bytes:
    """Create a 2-page PDF with the same logical field name repeated on both pages."""
    doc = pymupdf.open()
    doc.new_page(width=612, height=792)
    doc.new_page(width=612, height=792)
    for page_index in range(2):
        page = doc[page_index]
        widget = pymupdf.Widget()
        widget.field_name = "shared_field"
        widget.field_label = "Shared Field"
        widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        widget.rect = pymupdf.Rect(72, 110, 280, 136)
        widget.field_value = "Old"
        page.add_widget(widget)
    data = doc.tobytes()
    doc.close()
    return data


def _make_encrypted_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 72), "Secret content", fontsize=12)
    data = doc.tobytes(
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        user_pw="secret-user",
        owner_pw="secret-owner",
    )
    doc.close()
    return data


def _make_signed_pdf() -> bytes:
    """Create a PDF with a ByteRange signature dictionary so signature detection triggers."""
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 72), "Signed document", fontsize=12)
    sig_widget = pymupdf.Widget()
    sig_widget.field_name = "Signature1"
    sig_widget.field_type = pymupdf.PDF_WIDGET_TYPE_SIGNATURE
    sig_widget.rect = pymupdf.Rect(72, 200, 240, 260)
    page.add_widget(sig_widget)
    # Attach a minimal /V << /Type /Sig /ByteRange [0 1 2 3] >> reference.
    sig_xref = doc.get_new_xref()
    doc.update_object(sig_xref, "<< /Type /Sig /Filter /Adobe.PPKLite /ByteRange [0 1 2 3] >>")
    for w in page.widgets():
        doc.xref_set_key(w.xref, "V", f"{sig_xref} 0 R")
    data = doc.tobytes()
    doc.close()
    return data


# --- Spec validation tests ----------------------------------------------------------------


def test_parse_annotations_validates_bounds_and_geometry():
    with pytest.raises(InvalidRequest, match="JSON array"):
        parse_annotations("{not-json")
    with pytest.raises(InvalidRequest, match="JSON array"):
        parse_annotations("{}")
    with pytest.raises(InvalidRequest, match=str(MAX_ANNOTATIONS)):
        too_many = [
            {"type": "sticky_note", "page": 0, "x": 0.5, "y": 0.5, "text": "x"}
            for _ in range(MAX_ANNOTATIONS + 1)
        ]
        parse_annotations(json.dumps(too_many))
    with pytest.raises(InvalidRequest, match="hex color"):
        parse_annotations(
            json.dumps([{"type": "sticky_note", "page": 0, "x": 0.5, "y": 0.5, "color": "red"}])
        )
    with pytest.raises(InvalidRequest, match="x0 < x1"):
        parse_annotations(
            json.dumps([{"type": "rect", "page": 0, "x0": 0.5, "y0": 0.2, "x1": 0.5, "y1": 0.4}])
        )
    with pytest.raises(InvalidRequest, match="must differ"):
        parse_annotations(
            json.dumps([{"type": "arrow", "page": 0, "x0": 0.3, "y0": 0.3, "x1": 0.3, "y1": 0.3}])
        )


def test_parse_form_updates_validates_bounds():
    with pytest.raises(InvalidRequest, match=str(MAX_FORM_UPDATES)):
        too_many = [{"field_name": f"f{i}", "value": "v"} for i in range(MAX_FORM_UPDATES + 1)]
        parse_form_updates(json.dumps(too_many))
    with pytest.raises(InvalidRequest, match="field_name"):
        parse_form_updates(json.dumps([{"field_name": "", "value": "x"}]))
    with pytest.raises(InvalidRequest, match="field_name"):
        parse_form_updates(json.dumps([{"field_name": "   ", "value": "x"}]))

    stripped = parse_form_updates(json.dumps([{"field_name": "  client_name  ", "value": "x"}]))
    assert stripped == [{"field_name": "client_name", "page": None, "value": "x"}]

    with pytest.raises(InvalidRequest, match="strings"):
        parse_form_updates(json.dumps([{"field_name": "f", "value": ["ok", 2]}]))
    with pytest.raises(InvalidRequest, match="strings"):
        parse_form_updates(json.dumps([{"field_name": "f", "value": [["nested"]]}]))


def test_parse_manifests_convert_recursion_and_overflow_to_400(monkeypatch):
    def raise_recursion(_raw):
        raise RecursionError("manifest nested too deeply")

    monkeypatch.setattr("app.tasks.pdf.edit.spec.json.loads", raise_recursion)
    with pytest.raises(InvalidRequest, match="JSON array"):
        parse_annotations("[{}]")
    monkeypatch.undo()

    huge = json.dumps([{"type": "sticky_note", "page": 0, "x": 0.5, "y": 0.5, "opacity": 10**400}])
    with pytest.raises(InvalidRequest, match="must be a number"):
        parse_annotations(huge)


# --- HTTP endpoint tests ------------------------------------------------------------------


def test_inspect_forms_detects_acroform_widgets(client):
    pdf_bytes = _make_acroform_pdf()
    resp = client.post(
        "/api/v1/edit/inspect-forms",
        files={"file": ("contract.pdf", pdf_bytes, "application/pdf")},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["page_count"] == 2
    assert body["has_signatures"] is False

    by_name = {f["field_name"]: f for f in body["fields"]}
    assert set(by_name.keys()) == {"client_name", "agree_terms", "plan_tier", "reviewer_notes"}

    assert by_name["client_name"]["field_type"] == "text"
    assert by_name["client_name"]["value"] == "Initial Corp"
    assert by_name["client_name"]["page"] == 0
    rect = by_name["client_name"]["rect"]
    assert 0.0 <= rect["x0"] < rect["x1"] <= 1.0
    assert 0.0 <= rect["y0"] < rect["y1"] <= 1.0

    assert by_name["agree_terms"]["field_type"] == "checkbox"
    assert by_name["agree_terms"]["value"] is False

    assert by_name["plan_tier"]["field_type"] == "dropdown"
    assert by_name["plan_tier"]["options"] == ["Starter", "Pro", "Enterprise"]
    assert by_name["plan_tier"]["value"] == "Starter"

    assert by_name["reviewer_notes"]["field_type"] == "text"
    assert by_name["reviewer_notes"]["multiline"] is True
    assert by_name["reviewer_notes"]["page"] == 1


def test_inspect_forms_plain_and_encrypted_pdfs(client):
    plain = client.post(
        "/api/v1/edit/inspect-forms",
        files={"file": ("plain.pdf", _make_plain_pdf(), "application/pdf")},
    )
    assert plain.status_code == 200
    assert plain.json()["fields"] == []

    enc = client.post(
        "/api/v1/edit/inspect-forms",
        files={"file": ("locked.pdf", _make_encrypted_pdf(), "application/pdf")},
    )
    assert enc.status_code == 422
    assert enc.json()["code"] == "ENCRYPTED_PDF"


def test_apply_annotations_and_form_updates_persist(client):
    pdf_bytes = _make_acroform_pdf()
    annotations = [
        {
            "type": "highlight",
            "page": 0,
            "color": "#f5c842",
            "opacity": 0.45,
            "rects": [{"x0": 0.1, "y0": 0.08, "x1": 0.6, "y1": 0.11}],
        },
        {
            "type": "sticky_note",
            "page": 0,
            "color": "#d46537",
            "opacity": 1.0,
            "x": 0.72,
            "y": 0.12,
            "text": "Confirm renewal term before signing",
        },
        {
            "type": "rect",
            "page": 0,
            "color": "#38bdf8",
            "opacity": 0.9,
            "stroke_width": 2,
            "x0": 0.1,
            "y0": 0.35,
            "x1": 0.45,
            "y1": 0.48,
        },
        {
            "type": "arrow",
            "page": 0,
            "color": "#34a88f",
            "opacity": 1.0,
            "stroke_width": 2,
            "x0": 0.5,
            "y0": 0.4,
            "x1": 0.7,
            "y1": 0.5,
        },
        {
            "type": "ink",
            "page": 1,
            "color": "#27272a",
            "opacity": 1.0,
            "stroke_width": 3,
            "strokes": [[[0.15, 0.5], [0.25, 0.55], [0.35, 0.52]]],
        },
        {
            "type": "textbox",
            "page": 1,
            "color": "#d46537",
            "opacity": 1.0,
            "x0": 0.15,
            "y0": 0.6,
            "x1": 0.55,
            "y1": 0.68,
            "text": "Approved by Legal",
            "font_size": 14,
        },
    ]
    form_updates = [
        {"field_name": "client_name", "page": 0, "value": "Acme Corp"},
        {"field_name": "agree_terms", "page": 0, "value": True},
        {"field_name": "plan_tier", "page": 0, "value": "Enterprise"},
        {"field_name": "reviewer_notes", "page": 1, "value": "Ready to sign"},
    ]

    resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("Vendor_Agreement.pdf", pdf_bytes, "application/pdf")},
        data={
            "annotations": json.dumps(annotations),
            "form_updates": json.dumps(form_updates),
            "flatten_output": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    assert "edited_Vendor_Agreement.pdf" in resp.headers.get("content-disposition", "")

    out = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        assert out.page_count == 2
        p0 = out[0]
        p1 = out[1]
        p1_annots = list(p0.annots() or [])
        p2_annots = list(p1.annots() or [])
        assert len(p1_annots) == 4
        assert len(p2_annots) == 2

        p1_types = {a.type[1] for a in p1_annots}
        assert {"Highlight", "Text", "Square", "Line"} <= p1_types
        p2_types = {a.type[1] for a in p2_annots}
        assert {"Ink", "FreeText"} <= p2_types

        widgets = {w.field_name: w for w in [*(p0.widgets() or []), *(p1.widgets() or [])]}
        assert widgets["client_name"].field_value == "Acme Corp"
        assert bool(widgets["agree_terms"].field_value) is True
        assert widgets["plan_tier"].field_value == "Enterprise"
        assert widgets["reviewer_notes"].field_value == "Ready to sign"
    finally:
        out.close()


def test_apply_with_flatten_output_bakes_annots_and_widgets(client):
    pdf_bytes = _make_acroform_pdf()
    resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("form.pdf", pdf_bytes, "application/pdf")},
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "highlight",
                        "page": 0,
                        "color": "#f5c842",
                        "opacity": 0.45,
                        "rects": [{"x0": 0.1, "y0": 0.08, "x1": 0.5, "y1": 0.11}],
                    }
                ]
            ),
            "form_updates": json.dumps(
                [{"field_name": "client_name", "page": 0, "value": "Baked LLC"}]
            ),
            "flatten_output": "true",
        },
    )
    assert resp.status_code == 200, resp.text

    out = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        assert list(out[0].annots() or []) == []
        assert list(out[0].widgets() or []) == []
        assert list(out[1].widgets() or []) == []
    finally:
        out.close()


def test_inspect_forms_rotated_page_normalizes_widget_to_displayed_frame(client):
    pdf_bytes = _make_acroform_pdf(rotation=90)
    resp = client.post(
        "/api/v1/edit/inspect-forms",
        files={"file": ("rotated.pdf", pdf_bytes, "application/pdf")},
    )
    assert resp.status_code == 200, resp.text
    fields = {f["field_name"]: f for f in resp.json()["fields"]}
    rect = fields["client_name"]["rect"]
    # Unrotated widget rect (72,110,280,136) on a 612x792 page rotated 90 renders as
    # (656,72,682,280) in the 792x612 displayed page.
    assert rect["x0"] == pytest.approx(656 / 792, abs=0.002)
    assert rect["y0"] == pytest.approx(72 / 612, abs=0.002)
    assert rect["x1"] == pytest.approx(682 / 792, abs=0.002)
    assert rect["y1"] == pytest.approx(280 / 612, abs=0.002)


def test_apply_rotated_page_succeeds(client):
    pdf_bytes = _make_acroform_pdf(rotation=90)
    annotation = {
        "type": "rect",
        "page": 0,
        "color": "#d46537",
        "x0": 0.2,
        "y0": 0.2,
        "x1": 0.4,
        "y1": 0.4,
    }
    resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("rotated.pdf", pdf_bytes, "application/pdf")},
        data={
            "annotations": json.dumps([annotation]),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    out = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        page = out[0]
        annots = list(page.annots() or [])
        assert len(annots) == 1
        displayed = pymupdf.Rect(
            0.2 * page.rect.width,
            0.2 * page.rect.height,
            0.4 * page.rect.width,
            0.4 * page.rect.height,
        )
        expected = displayed * page.derotation_matrix
        actual = annots[0].rect
        assert actual.x0 == pytest.approx(expected.x0, abs=1.5)
        assert actual.y0 == pytest.approx(expected.y0, abs=1.5)
        assert actual.x1 == pytest.approx(expected.x1, abs=1.5)
        assert actual.y1 == pytest.approx(expected.y1, abs=1.5)
    finally:
        out.close()


def test_apply_form_update_updates_all_repeated_widgets_by_name(client):
    resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("repeat.pdf", _make_repeated_field_pdf(), "application/pdf")},
        data={
            "annotations": "[]",
            "form_updates": json.dumps(
                [{"field_name": "shared_field", "page": 0, "value": "Updated"}]
            ),
            "flatten_output": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    out = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        values = [
            widget.field_value
            for page_index in range(out.page_count)
            for widget in (out[page_index].widgets() or [])
            if widget.field_name == "shared_field"
        ]
        assert values == ["Updated", "Updated"]
    finally:
        out.close()


def test_apply_rejects_unknown_and_readonly_form_fields(client):
    pdf_bytes = _make_acroform_pdf(readonly_field=True)
    for update, needle in (
        ({"field_name": "missing_field", "value": "x"}, "not found"),
        ({"field_name": "locked_field", "value": "Changed"}, "read-only"),
        ({"field_name": "client_name", "value": ["a", "b"]}, "single value"),
    ):
        resp = client.post(
            "/api/v1/edit/apply",
            files={"file": ("form.pdf", pdf_bytes, "application/pdf")},
            data={
                "annotations": "[]",
                "form_updates": json.dumps([update]),
                "flatten_output": "false",
            },
        )
        assert resp.status_code == 400, resp.text
        assert needle in resp.json()["detail"]


def test_edit_endpoints_enforce_source_page_cap(client, monkeypatch):
    from app.config import settings

    doc = pymupdf.open()
    for _ in range(3):
        doc.new_page(width=612, height=792)
    pdf_bytes = doc.tobytes()
    doc.close()
    monkeypatch.setattr(settings, "max_source_pages", 2)

    inspect_resp = client.post(
        "/api/v1/edit/inspect-forms",
        files={"file": ("long.pdf", pdf_bytes, "application/pdf")},
    )
    assert inspect_resp.status_code == 400

    apply_resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("long.pdf", pdf_bytes, "application/pdf")},
        data={
            "annotations": "[]",
            "form_updates": "[]",
            "flatten_output": "true",
        },
    )
    assert apply_resp.status_code == 400


def test_apply_emits_signature_invalidation_headers(client):
    signed_bytes = _make_signed_pdf()
    resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("signed.pdf", signed_bytes, "application/pdf")},
        data={
            "annotations": json.dumps(
                [{"type": "sticky_note", "page": 0, "x": 0.5, "y": 0.5, "text": "Note"}]
            ),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers.get("x-job-code") == notices.SIGNATURES_INVALIDATED
    assert resp.headers.get("x-job-notice")


def test_apply_rejects_out_of_range_page_and_empty_edits_and_encrypted(client):
    pdf_bytes = _make_plain_pdf()

    empty_resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("plain.pdf", pdf_bytes, "application/pdf")},
        data={"annotations": "[]", "form_updates": "[]", "flatten_output": "false"},
    )
    assert empty_resp.status_code == 400

    oob_resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("plain.pdf", pdf_bytes, "application/pdf")},
        data={
            "annotations": json.dumps(
                [{"type": "sticky_note", "page": 5, "x": 0.2, "y": 0.2, "text": "Oops"}]
            ),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert oob_resp.status_code == 400
    assert "outside this document" in oob_resp.json()["detail"]

    enc_resp = client.post(
        "/api/v1/edit/apply",
        files={"file": ("locked.pdf", _make_encrypted_pdf(), "application/pdf")},
        data={
            "annotations": json.dumps(
                [{"type": "sticky_note", "page": 0, "x": 0.2, "y": 0.2, "text": "Note"}]
            ),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert enc_resp.status_code == 422
    assert enc_resp.json()["code"] == "ENCRYPTED_PDF"


def _make_test_image(fmt: str = "PNG", color: tuple[int, int, int] = (210, 45, 35)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (80, 40), color).save(buf, format=fmt)
    return buf.getvalue()


def _make_quadrant_image() -> bytes:
    """Asymmetric four-quadrant PNG: top-left red, top-right blue, bottom-left green, bottom-right yellow."""
    image = Image.new("RGB", (40, 40))
    colors = {
        (0, 0): (220, 40, 40),
        (1, 0): (35, 80, 220),
        (0, 1): (40, 180, 70),
        (1, 1): (235, 190, 40),
    }
    for (qx, qy), color in colors.items():
        for x in range(qx * 20, (qx + 1) * 20):
            for y in range(qy * 20, (qy + 1) * 20):
                image.putpixel((x, y), color)
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def _make_semitransparent_image() -> bytes:
    """RGBA PNG: left half semi-transparent red, right half fully transparent."""
    image = Image.new("RGBA", (40, 40), (0, 0, 0, 0))
    for x in range(20):
        for y in range(40):
            image.putpixel((x, y), (220, 30, 30, 128))
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def test_parse_annotations_validates_image_annotations():
    valid = parse_annotations(
        json.dumps(
            [
                {
                    "type": "image",
                    "page": 0,
                    "x0": 0.1,
                    "y0": 0.1,
                    "x1": 0.4,
                    "y1": 0.3,
                    "asset_index": 0,
                }
            ]
        ),
        asset_count=1,
    )
    assert len(valid) == 1
    assert valid[0]["type"] == "image"
    assert valid[0]["asset_index"] == 0

    with pytest.raises(InvalidRequest, match="out of range"):
        parse_annotations(
            json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.4,
                        "y1": 0.3,
                        "asset_index": 0,
                    }
                ]
            ),
            asset_count=0,
        )

    with pytest.raises(InvalidRequest, match="out of range"):
        parse_annotations(
            json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.4,
                        "y1": 0.3,
                        "asset_index": 2,
                    }
                ]
            ),
            asset_count=1,
        )

    with pytest.raises(InvalidRequest, match="non-negative integer"):
        parse_annotations(
            json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.4,
                        "y1": 0.3,
                        "asset_index": True,
                    }
                ]
            ),
            asset_count=2,
        )

    with pytest.raises(InvalidRequest, match="x0 < x1"):
        parse_annotations(
            json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.5,
                        "y0": 0.1,
                        "x1": 0.5,
                        "y1": 0.3,
                        "asset_index": 0,
                    }
                ]
            ),
            asset_count=1,
        )


def test_apply_image_whiteout_and_filled_rect_persist(client):
    pdf_bytes = _make_plain_pdf()
    png_bytes = _make_test_image("PNG", (220, 40, 40))
    jpg_bytes = _make_test_image("JPEG", (35, 140, 220))

    annotations = [
        {
            "type": "image",
            "page": 0,
            "color": "#ffffff",
            "opacity": 1.0,
            "x0": 0.65,
            "y0": 0.05,
            "x1": 0.90,
            "y1": 0.15,
            "asset_index": 0,
        },
        {
            "type": "image",
            "page": 0,
            "color": "#ffffff",
            "opacity": 0.6,
            "x0": 0.65,
            "y0": 0.20,
            "x1": 0.90,
            "y1": 0.30,
            "asset_index": 1,
        },
        {
            "type": "rect",
            "page": 0,
            "color": "#ffffff",
            "fill_color": "#ffffff",
            "opacity": 1.0,
            "stroke_width": 1,
            "x0": 0.10,
            "y0": 0.07,
            "x1": 0.55,
            "y1": 0.12,
        },
        {
            "type": "rect",
            "page": 0,
            "color": "#38bdf8",
            "fill_color": "#f5c842",
            "opacity": 0.8,
            "stroke_width": 2,
            "x0": 0.10,
            "y0": 0.40,
            "x1": 0.45,
            "y1": 0.52,
        },
    ]

    tmp_dir = Path(tmp_root())
    before_tmp = set(tmp_dir.iterdir()) if tmp_dir.exists() else set()
    resp = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("report.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("logo.png", png_bytes, "image/png")),
            ("assets", ("photo.jpg", jpg_bytes, "image/jpeg")),
        ],
        data={
            "annotations": json.dumps(annotations),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    after_tmp = set(tmp_dir.iterdir()) if tmp_dir.exists() else set()
    assert after_tmp == before_tmp

    out = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        page = out[0]
        images = page.get_images(full=True)
        assert len(images) == 2

        annots = list(page.annots() or [])
        assert len(annots) == 2
        whiteout_annot = annots[0]
        assert whiteout_annot.colors["fill"] == pytest.approx((1.0, 1.0, 1.0), abs=0.01)
        assert whiteout_annot.colors["stroke"] == pytest.approx((1.0, 1.0, 1.0), abs=0.01)

        filled_annot = annots[1]
        assert filled_annot.colors["fill"] == pytest.approx(
            (0xF5 / 255.0, 0xC8 / 255.0, 0x42 / 255.0), abs=0.01
        )
    finally:
        out.close()


def test_apply_image_and_whiteout_on_rotated_and_flattened_page(client):
    pdf_bytes = _make_acroform_pdf(rotation=90)
    png_bytes = _make_test_image("PNG", (220, 30, 30))

    annotations = [
        {
            "type": "image",
            "page": 0,
            "color": "#ffffff",
            "opacity": 1.0,
            "x0": 0.1,
            "y0": 0.1,
            "x1": 0.3,
            "y1": 0.3,
            "asset_index": 0,
        },
        {
            "type": "rect",
            "page": 0,
            "color": "#ffffff",
            "fill_color": "#ffffff",
            "opacity": 1.0,
            "stroke_width": 1,
            "x0": 0.4,
            "y0": 0.4,
            "x1": 0.7,
            "y1": 0.5,
        },
    ]

    resp = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("rotated.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("badge.png", png_bytes, "image/png")),
        ],
        data={
            "annotations": json.dumps(annotations),
            "form_updates": "[]",
            "flatten_output": "true",
        },
    )
    assert resp.status_code == 200, resp.text

    out = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        page = out[0]
        assert list(page.annots() or []) == []
        assert len(page.get_images(full=True)) >= 1
        pix = page.get_pixmap(dpi=72)
        rendered = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        # Sample center of [0.1..0.3, 0.1..0.3] in displayed coordinates -> should be red
        r, g, b = rendered.getpixel((int(rendered.width * 0.2), int(rendered.height * 0.2)))
        assert r > 180 and g < 80 and b < 80
    finally:
        out.close()


@pytest.mark.parametrize("rotation", [90, 180, 270])
@pytest.mark.parametrize("flatten_output", ["false", "true"])
def test_apply_image_preserves_upright_orientation_on_rotated_pages(
    client, rotation, flatten_output
):
    doc = pymupdf.open(stream=_make_plain_pdf(), filetype="pdf")
    try:
        doc[0].set_rotation(rotation)
        pdf_bytes = doc.tobytes()
    finally:
        doc.close()

    rect = {"x0": 0.4, "y0": 0.55, "x1": 0.9, "y1": 0.8}
    response = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("rotated.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("quadrants.png", _make_quadrant_image(), "image/png")),
        ],
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "color": "#ffffff",
                        "opacity": 1.0,
                        **rect,
                        "asset_index": 0,
                    }
                ]
            ),
            "form_updates": "[]",
            "flatten_output": flatten_output,
        },
    )
    assert response.status_code == 200, response.text

    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        page = out[0]
        assert page.rotation == rotation
        pix = page.get_pixmap(dpi=72)
        rendered = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

        def sample(fx: float, fy: float) -> tuple[int, int, int]:
            nx = rect["x0"] + (rect["x1"] - rect["x0"]) * fx
            ny = rect["y0"] + (rect["y1"] - rect["y0"]) * fy
            return tuple(rendered.getpixel((int(nx * rendered.width), int(ny * rendered.height))))[
                :3
            ]

        expected = {
            (0.2, 0.2): (220, 40, 40),
            (0.8, 0.2): (35, 80, 220),
            (0.2, 0.8): (40, 180, 70),
            (0.8, 0.8): (235, 190, 40),
        }
        for (fx, fy), color in expected.items():
            actual = sample(fx, fy)
            assert all(abs(a - b) <= 30 for a, b in zip(actual, color)), (
                rotation,
                flatten_output,
                (fx, fy),
                actual,
                color,
            )
    finally:
        out.close()


def test_apply_image_opacity_multiplies_source_alpha(client):
    rect = {"x0": 0.2, "y0": 0.2, "x1": 0.8, "y1": 0.5}
    response = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("plain.pdf", _make_plain_pdf(), "application/pdf")),
            ("assets", ("alpha.png", _make_semitransparent_image(), "image/png")),
        ],
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "color": "#ffffff",
                        "opacity": 0.5,
                        **rect,
                        "asset_index": 0,
                    }
                ]
            ),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert response.status_code == 200, response.text

    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        pix = out[0].get_pixmap(dpi=72)
        rendered = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

        # Left half: source alpha 128/255 further scaled by annotation opacity 0.5.
        alpha = (128 / 255.0) * 0.5
        expected_red = (
            round(220 * alpha + 255 * (1 - alpha)),
            round(30 * alpha + 255 * (1 - alpha)),
            round(30 * alpha + 255 * (1 - alpha)),
        )
        px = int((rect["x0"] + (rect["x1"] - rect["x0"]) * 0.25) * rendered.width)
        py = int((rect["y0"] + (rect["y1"] - rect["y0"]) * 0.5) * rendered.height)
        actual = rendered.getpixel((px, py))
        assert all(abs(a - b) <= 12 for a, b in zip(actual, expected_red)), (actual, expected_red)

        # Right half: source alpha 0 stays fully transparent even after opacity scaling.
        tx = int((rect["x0"] + (rect["x1"] - rect["x0"]) * 0.75) * rendered.width)
        transparent = rendered.getpixel((tx, py))
        assert all(channel >= 245 for channel in transparent), transparent
    finally:
        out.close()


def test_apply_rejects_invalid_assets_and_cleans_up_temp_files(client, monkeypatch):
    from app.config import settings

    pdf_bytes = _make_plain_pdf()
    png_bytes = _make_test_image("PNG")
    tmp_dir = Path(tmp_root())
    before_tmp = set(tmp_dir.iterdir()) if tmp_dir.exists() else set()

    # Invalid image bytes with .png extension
    bad_img_resp = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("plain.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("fake.png", b"not a real png file", "image/png")),
        ],
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.3,
                        "y1": 0.3,
                        "asset_index": 0,
                    }
                ]
            ),
            "form_updates": "[]",
        },
    )
    assert bad_img_resp.status_code == 400

    # Unsupported extension
    bad_ext_resp = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("plain.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("anim.gif", png_bytes, "image/gif")),
        ],
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.3,
                        "y1": 0.3,
                        "asset_index": 0,
                    }
                ]
            ),
            "form_updates": "[]",
        },
    )
    assert bad_ext_resp.status_code == 400

    # Out-of-range asset_index
    oob_asset_resp = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("plain.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("logo.png", png_bytes, "image/png")),
        ],
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.3,
                        "y1": 0.3,
                        "asset_index": 5,
                    }
                ]
            ),
            "form_updates": "[]",
        },
    )
    assert oob_asset_resp.status_code == 400
    assert "out of range" in oob_asset_resp.json()["detail"]

    # Too many assets (> 20)
    too_many_files = [("file", ("plain.pdf", pdf_bytes, "application/pdf"))] + [
        ("assets", (f"img_{i}.png", png_bytes, "image/png")) for i in range(MAX_EDIT_ASSETS + 1)
    ]
    too_many_resp = client.post(
        "/api/v1/edit/apply",
        files=too_many_files,
        data={"annotations": "[]", "form_updates": "[]", "flatten_output": "true"},
    )
    assert too_many_resp.status_code == 400
    assert str(MAX_EDIT_ASSETS) in too_many_resp.json()["detail"]

    # Aggregate upload limit exceeded
    monkeypatch.setattr(settings, "max_total_upload_mb", 0.0001)
    agg_resp = client.post(
        "/api/v1/edit/apply",
        files=[
            ("file", ("plain.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("logo.png", png_bytes, "image/png")),
        ],
        data={
            "annotations": json.dumps(
                [
                    {
                        "type": "image",
                        "page": 0,
                        "x0": 0.1,
                        "y0": 0.1,
                        "x1": 0.3,
                        "y1": 0.3,
                        "asset_index": 0,
                    }
                ]
            ),
            "form_updates": "[]",
        },
    )
    assert agg_resp.status_code == 413

    after_tmp = set(tmp_dir.iterdir()) if tmp_dir.exists() else set()
    assert after_tmp == before_tmp


def test_apply_edits_light_save_preserves_existing_links_comments_and_annotations(tmp_path):
    from app.tasks.pdf.edit.engine import apply_edits

    doc = pymupdf.open()
    try:
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 72), "Existing content with link and comment", fontsize=12)
        page.insert_link(
            {
                "kind": pymupdf.LINK_URI,
                "from": pymupdf.Rect(72, 90, 200, 110),
                "uri": "https://example.com/reference",
            }
        )
        existing_note = page.add_text_annot(pymupdf.Point(300, 120), "Existing reviewer note")
        existing_note.update()
        src = tmp_path / "existing.pdf"
        doc.save(str(src))
    finally:
        doc.close()

    out_path = tmp_path / "edited-existing.pdf"
    result = apply_edits(
        str(src),
        annotations=[
            {
                "type": "rect",
                "page": 0,
                "color": "#d46537",
                "x0": 0.1,
                "y0": 0.1,
                "x1": 0.2,
                "y1": 0.2,
            }
        ],
        form_updates=[],
        flatten_output=False,
        output_path=str(out_path),
    )
    assert result["annotations_applied"] == 1

    out = pymupdf.open(str(out_path))
    try:
        page = out[0]
        links = list(page.get_links() or [])
        assert any(link.get("uri") == "https://example.com/reference" for link in links)
        annots = list(page.annots() or [])
        contents = {a.info.get("content", "") for a in annots}
        assert "Existing reviewer note" in contents
        assert len(annots) >= 2
        assert "Existing content with link and comment" in page.get_text("text")
    finally:
        out.close()


def test_apply_edits_uses_light_save_flags_and_preserves_updates(tmp_path, monkeypatch):
    from app.tasks.pdf.edit.engine import apply_edits

    src = tmp_path / "form.pdf"
    src.write_bytes(_make_acroform_pdf())

    recorded_kwargs: list[dict] = []
    orig_save = pymupdf.Document.save

    def spy_save(self, *args, **kwargs):
        recorded_kwargs.append(dict(kwargs))
        return orig_save(self, *args, **kwargs)

    monkeypatch.setattr(pymupdf.Document, "save", spy_save)

    annotations = parse_annotations(
        json.dumps(
            [
                {
                    "type": "sticky_note",
                    "page": 0,
                    "x": 0.5,
                    "y": 0.5,
                    "text": "Light save note",
                }
            ]
        )
    )
    form_updates = parse_form_updates(
        json.dumps(
            [
                {"field_name": "client_name", "value": "Acme Light LLC"},
                {"field_name": "agree_terms", "value": True},
            ]
        )
    )

    in_memory_bytes = apply_edits(
        str(src),
        annotations=annotations,
        form_updates=form_updates,
        flatten_output=False,
    )
    assert isinstance(in_memory_bytes, bytes)

    out_path = tmp_path / "baked.pdf"
    result = apply_edits(
        str(src),
        annotations=annotations,
        form_updates=form_updates,
        flatten_output=True,
        output_path=str(out_path),
    )
    assert result == {
        "signatures_invalidated": False,
        "annotations_applied": 1,
        "forms_updated": 2,
    }

    expected_kwargs = {
        "garbage": 1,
        "deflate": True,
        "deflate_images": False,
        "clean": False,
    }
    assert recorded_kwargs == [expected_kwargs, expected_kwargs]

    mem_doc = pymupdf.open(stream=in_memory_bytes, filetype="pdf")
    try:
        p0 = mem_doc[0]
        widgets_by_name = {w.field_name: w.field_value for w in (p0.widgets() or [])}
        assert widgets_by_name["client_name"] == "Acme Light LLC"
        assert widgets_by_name["agree_terms"] in (True, "Yes", "On")
        annot_texts = [a.info.get("content", "") for a in (p0.annots() or [])]
        assert any("Light save note" in text for text in annot_texts)
    finally:
        mem_doc.close()

    baked_doc = pymupdf.open(str(out_path))
    try:
        p0 = baked_doc[0]
        assert list(p0.widgets() or []) == []
        assert list(p0.annots() or []) == []
        text = p0.get_text("text")
        assert "Acme Light LLC" in text
        assert "Service Agreement" in text
    finally:
        baked_doc.close()


def test_apply_edits_bounds_and_caches_semitransparent_image_decodes(tmp_path, monkeypatch):
    from app.tasks.image_decode import DEFAULT_MAX_OVERLAY_DECODE_SIDE, decode_bounded_rgba_png
    from app.tasks.pdf.edit import engine

    src = tmp_path / "plain.pdf"
    src.write_bytes(_make_plain_pdf())

    large_img = tmp_path / "large.png"
    Image.new("RGB", (3000, 1500), (200, 40, 40)).save(large_img, format="PNG")

    decode_calls: list[tuple[str, float | None]] = []

    def spy_decode(image_path: str, *args, **kwargs):
        decode_calls.append((image_path, kwargs.get("opacity")))
        return decode_bounded_rgba_png(image_path, *args, **kwargs)

    monkeypatch.setattr(engine, "decode_bounded_rgba_png", spy_decode)

    annotations = [
        {
            "type": "image",
            "page": 0,
            "color": "#000000",
            "opacity": 0.5,
            "x0": 0.1 + 0.05 * i,
            "y0": 0.1,
            "x1": 0.3 + 0.05 * i,
            "y1": 0.3,
            "asset_index": 0,
        }
        for i in range(5)
    ]

    out_bytes = engine.apply_edits(
        str(src),
        annotations=annotations,
        form_updates=[],
        asset_paths=[str(large_img)],
    )
    assert isinstance(out_bytes, bytes)
    assert decode_calls == [(str(large_img), 0.5)]

    out = pymupdf.open(stream=out_bytes, filetype="pdf")
    try:
        images = out[0].get_images(full=True)
        assert len(images) >= 1
        max_dim = max(max(im[2], im[3]) for im in images)
        assert max_dim <= DEFAULT_MAX_OVERLAY_DECODE_SIDE
        # Aspect ratio 2:1 preserved when downscaling 3000x1500 -> 2000x1000.
        assert (images[0][2], images[0][3]) == (2000, 1000)
    finally:
        out.close()


def test_apply_edits_cache_distinguishes_distinct_opacities_for_same_asset(tmp_path, monkeypatch):
    from app.tasks.image_decode import decode_bounded_rgba_png
    from app.tasks.pdf.edit import engine

    src = tmp_path / "plain.pdf"
    src.write_bytes(_make_plain_pdf())

    img_path = tmp_path / "solid.png"
    Image.new("RGB", (40, 40), (220, 30, 30)).save(img_path, format="PNG")

    decode_calls: list[float | None] = []

    def spy_decode(image_path: str, *args, **kwargs):
        decode_calls.append(kwargs.get("opacity"))
        return decode_bounded_rgba_png(image_path, *args, **kwargs)

    monkeypatch.setattr(engine, "decode_bounded_rgba_png", spy_decode)

    annotations = [
        {
            "type": "image",
            "page": 0,
            "color": "#000000",
            "opacity": 0.25,
            "x0": 0.1,
            "y0": 0.1,
            "x1": 0.3,
            "y1": 0.3,
            "asset_index": 0,
        },
        {
            "type": "image",
            "page": 0,
            "color": "#000000",
            "opacity": 0.25,
            "x0": 0.1,
            "y0": 0.4,
            "x1": 0.3,
            "y1": 0.6,
            "asset_index": 0,
        },
        {
            "type": "image",
            "page": 0,
            "color": "#000000",
            "opacity": 0.75,
            "x0": 0.5,
            "y0": 0.1,
            "x1": 0.7,
            "y1": 0.3,
            "asset_index": 0,
        },
    ]

    out_bytes = engine.apply_edits(
        str(src),
        annotations=annotations,
        form_updates=[],
        asset_paths=[str(img_path)],
    )
    assert decode_calls == [0.25, 0.75]

    out = pymupdf.open(stream=out_bytes, filetype="pdf")
    try:
        pix = out[0].get_pixmap(dpi=72)
        rendered = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        light_px = rendered.getpixel((int(rendered.width * 0.2), int(rendered.height * 0.2)))
        dark_px = rendered.getpixel((int(rendered.width * 0.6), int(rendered.height * 0.2)))
        # Higher opacity red blends further away from white (lower G/B channels).
        assert dark_px[1] < light_px[1] - 40
    finally:
        out.close()


def test_apply_edits_image_decode_cache_is_bounded(tmp_path, monkeypatch):
    from app.tasks.image_decode import decode_bounded_rgba_png
    from app.tasks.pdf.edit import engine

    src = tmp_path / "plain.pdf"
    src.write_bytes(_make_plain_pdf())
    img_path = tmp_path / "solid.png"
    Image.new("RGB", (40, 40), (220, 30, 30)).save(img_path, format="PNG")

    decode_calls: list[float | None] = []

    def spy_decode(image_path: str, *args, **kwargs):
        decode_calls.append(kwargs.get("opacity"))
        return decode_bounded_rgba_png(image_path, *args, **kwargs)

    monkeypatch.setattr(engine, "decode_bounded_rgba_png", spy_decode)
    monkeypatch.setattr(engine, "_IMAGE_CACHE_MAX_ENTRIES", 2)
    monkeypatch.setattr(engine, "_IMAGE_CACHE_MAX_BYTES", 16 * 1024 * 1024)

    annotations = [
        {
            "type": "image",
            "page": 0,
            "color": "#000000",
            "opacity": opacity,
            "x0": 0.1,
            "y0": 0.1 + 0.2 * index,
            "x1": 0.3,
            "y1": 0.25 + 0.2 * index,
            "asset_index": 0,
        }
        for index, opacity in enumerate([0.1, 0.2, 0.3, 0.1])
    ]
    out_bytes = engine.apply_edits(
        str(src),
        annotations=annotations,
        form_updates=[],
        asset_paths=[str(img_path)],
    )
    assert isinstance(out_bytes, bytes)
    # With room for two entries, the first opacity is evicted and decoded again.
    assert decode_calls == [0.1, 0.2, 0.3, 0.1]

    decode_calls.clear()
    monkeypatch.setattr(engine, "_IMAGE_CACHE_MAX_ENTRIES", 8)
    monkeypatch.setattr(engine, "_IMAGE_CACHE_MAX_BYTES", 1)
    repeated = [annotations[0], annotations[0]]
    engine.apply_edits(
        str(src),
        annotations=repeated,
        form_updates=[],
        asset_paths=[str(img_path)],
    )
    # Streams larger than the byte budget are not retained, so both occurrences decode.
    assert decode_calls == [0.1, 0.1]


def test_apply_edits_invalid_semitransparent_asset_raises_invalid_request(tmp_path):
    from app.tasks.pdf.edit.engine import apply_edits

    src = tmp_path / "plain.pdf"
    src.write_bytes(_make_plain_pdf())
    corrupt = tmp_path / "corrupt.png"
    corrupt.write_bytes(b"not-a-valid-png")

    with pytest.raises(InvalidRequest) as exc_info:
        apply_edits(
            str(src),
            annotations=[
                {
                    "type": "image",
                    "page": 0,
                    "color": "#000000",
                    "opacity": 0.5,
                    "x0": 0.1,
                    "y0": 0.1,
                    "x1": 0.3,
                    "y1": 0.3,
                    "asset_index": 0,
                }
            ],
            form_updates=[],
            asset_paths=[str(corrupt)],
        )
    assert exc_info.value.http_status == 400


def test_http_edit_apply_bounds_oversized_repeated_semitransparent_image(client):
    pdf_bytes = _make_plain_pdf()
    buf = io.BytesIO()
    Image.new("RGB", (4000, 4000), (20, 90, 180)).save(buf, format="PNG")
    large_png = buf.getvalue()

    annots = [
        {
            "type": "image",
            "page": 0,
            "x0": 0.1,
            "y0": 0.1,
            "x1": 0.5,
            "y1": 0.5,
            "asset_index": 0,
            "opacity": 0.5,
            "color": "#000000",
        }
        for _ in range(15)
    ]

    resp = client.post(
        "/api/edit/apply",
        files=[
            ("file", ("plain.pdf", pdf_bytes, "application/pdf")),
            ("assets", ("large.png", large_png, "image/png")),
        ],
        data={
            "annotations": json.dumps(annots),
            "form_updates": "[]",
            "flatten_output": "false",
        },
    )
    assert resp.status_code == 200, resp.text

    out_doc = pymupdf.open(stream=resp.content, filetype="pdf")
    try:
        images = out_doc[0].get_images(full=True)
        assert len(images) >= 1
        max_dim = max(max(im[2], im[3]) for im in images)
        assert max_dim <= 2000
    finally:
        out_doc.close()
