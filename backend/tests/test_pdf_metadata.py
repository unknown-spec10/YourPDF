"""Tests for PDF metadata inspection, editing, and sanitization."""

from __future__ import annotations

import io
import json

import pymupdf
import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.notices import CODE_HEADER, NOTICE_HEADER, SIGNATURES_INVALIDATED
from app.tasks.pdf.metadata.spec import (
    MAX_CUSTOM_ENTRIES,
    MAX_CUSTOM_KEY_LENGTH,
    MAX_CUSTOM_VALUE_LENGTH,
    parse_metadata_request,
)


def _rich_pdf_bytes() -> bytes:
    """Create a PDF with standard Info, custom keys, XMP, JS, embedded file, and thumbnail."""
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Confidential Board Report")

    doc.set_metadata(
        {
            "title": "Q3 Board Review",
            "author": "J. Vance",
            "subject": "Quarterly Performance",
            "keywords": "draft, q3, internal",
            "creator": "Word for Mac",
            "producer": "Quartz PDFContext",
            "creationDate": "D:20261012091422Z",
            "modDate": "D:20261014164005Z",
        }
    )

    info_type, info_val = doc.xref_get_key(-1, "Info")
    assert info_type == "xref"
    info_xref = int(info_val.split()[0])
    doc.xref_set_key(info_xref, "Department", pymupdf.get_pdf_str("Corporate Finance"))
    doc.xref_set_key(info_xref, "DocumentID", pymupdf.get_pdf_str("FIN-2026-089"))

    doc.set_xml_metadata(
        '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">'
        "<dc:title>Q3 Board Review</dc:title>"
        "</rdf:Description>"
        "</rdf:RDF>"
        "</x:xmpmeta>"
        '<?xpacket end="w"?>'
    )

    doc.embfile_add("attachment.txt", b"secret attachment payload")

    # Add a document-level JavaScript action via OpenAction.
    js_xref = doc.get_new_xref()
    doc.update_object(js_xref, "<</S /JavaScript /JS (app.alert('hi');)>>")
    doc.xref_set_key(doc.pdf_catalog(), "OpenAction", f"{js_xref} 0 R")

    # Add a page thumbnail XObject.
    thumb_xref = doc.get_new_xref()
    doc.update_object(
        thumb_xref,
        "<</Type /XObject /Subtype /Image /Width 1 /Height 1 "
        "/ColorSpace /DeviceGray /BitsPerComponent 8>>",
    )
    doc.update_stream(thumb_xref, b"\x80")
    doc.xref_set_key(page.xref, "Thumb", f"{thumb_xref} 0 R")

    buf = io.BytesIO()
    doc.save(buf)
    doc.close()
    return buf.getvalue()


def _encrypted_pdf_bytes() -> bytes:
    raw = _rich_pdf_bytes()
    reader = PdfReader(io.BytesIO(raw))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt("secret-pass")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _signed_pdf_bytes() -> bytes:
    """Create a PDF carrying a structural AcroForm signature field."""
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Signed contract")
    doc.set_metadata({"title": "Signed Contract", "author": "Legal"})

    sig_xref = doc.get_new_xref()
    doc.update_object(
        sig_xref,
        "<</Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0]>>",
    )
    acro_xref = doc.get_new_xref()
    doc.update_object(acro_xref, f"<</Fields [{sig_xref} 0 R] /SigFlags 3>>")
    doc.xref_set_key(doc.pdf_catalog(), "AcroForm", f"{acro_xref} 0 R")

    buf = io.BytesIO()
    doc.save(buf)
    doc.close()
    return buf.getvalue()


# --- spec validation tests ----------------------------------------------------------------


def test_spec_rejects_invalid_mode():
    with pytest.raises(InvalidRequest, match="Invalid mode"):
        parse_metadata_request(mode="delete-all")


def test_spec_rejects_unknown_standard_field():
    with pytest.raises(InvalidRequest, match="Unknown standard metadata field"):
        parse_metadata_request(mode="edit", standard_fields=json.dumps({"not_a_field": "x"}))


def test_spec_enforces_custom_entry_count_cap():
    too_many = {f"Key{i}": "val" for i in range(MAX_CUSTOM_ENTRIES + 1)}
    with pytest.raises(InvalidRequest, match=f"At most {MAX_CUSTOM_ENTRIES}"):
        parse_metadata_request(mode="edit", custom_fields=json.dumps(too_many))


def test_spec_enforces_custom_key_length_cap():
    long_key = "K" * (MAX_CUSTOM_KEY_LENGTH + 1)
    with pytest.raises(InvalidRequest, match=str(MAX_CUSTOM_KEY_LENGTH)):
        parse_metadata_request(mode="edit", custom_fields=json.dumps({long_key: "val"}))


def test_spec_enforces_custom_value_length_cap():
    long_val = "V" * (MAX_CUSTOM_VALUE_LENGTH + 1)
    with pytest.raises(InvalidRequest, match=str(MAX_CUSTOM_VALUE_LENGTH)):
        parse_metadata_request(mode="edit", custom_fields=json.dumps({"Dept": long_val}))


def test_spec_rejects_reserved_and_invalid_custom_keys():
    with pytest.raises(InvalidRequest, match="conflicts with a standard"):
        parse_metadata_request(mode="edit", custom_fields=json.dumps({"Author": "override"}))
    with pytest.raises(InvalidRequest, match="invalid characters"):
        parse_metadata_request(mode="edit", custom_fields=json.dumps({"Bad Key": "value"}))


# --- endpoint integration tests -----------------------------------------------------------


def test_inspect_metadata_returns_standard_custom_xmp_and_active_content(client):
    response = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("report.pdf", _rich_pdf_bytes(), "application/pdf")},
    )
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["num_pages"] == 1
    assert body["title"] == "Q3 Board Review"
    assert body["author"] == "J. Vance"
    assert body["subject"] == "Quarterly Performance"
    assert body["keywords"] == "draft, q3, internal"
    assert body["creator"] == "Word for Mac"
    assert body["producer"] == "Quartz PDFContext"
    assert body["creation_date"] == "D:20261012091422Z"
    assert body["mod_date"] == "D:20261014164005Z"
    assert body["custom"] == {
        "Department": "Corporate Finance",
        "DocumentID": "FIN-2026-089",
    }
    assert body["has_xmp"] is True
    assert body["javascript"] >= 1
    assert body["embedded_files"] == 1
    assert body["thumbnails"] == 1
    assert body["has_signatures"] is False


def test_edit_metadata_updates_standard_custom_and_optionally_clears_xmp(client):
    updated_standard = {
        "title": "Q3 2026 Board Financial Review",
        "author": "Alex Rivera",
        "subject": "Quarterly Performance",
        "keywords": "finance, board, confidential",
        "creator": "Word for Mac",
        "producer": "Quartz PDFContext",
        "creation_date": "D:20261012091422Z",
        "mod_date": "D:20261015100000Z",
    }
    updated_custom = {
        "Department": "Executive Finance",
        "TrackingCode": "EXEC-42",
    }

    apply_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("report.pdf", _rich_pdf_bytes(), "application/pdf")},
        data={
            "mode": "edit",
            "standard_fields": json.dumps(updated_standard),
            "custom_fields": json.dumps(updated_custom),
            "clear_xmp": "true",
        },
    )
    assert apply_res.status_code == 200, apply_res.text
    assert "content-length" not in apply_res.headers
    assert 'filename="metadata_report.pdf"' in apply_res.headers.get("content-disposition", "")

    reinspect = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("metadata_report.pdf", apply_res.content, "application/pdf")},
    )
    assert reinspect.status_code == 200, reinspect.text
    body = reinspect.json()
    assert body["title"] == "Q3 2026 Board Financial Review"
    assert body["author"] == "Alex Rivera"
    assert body["keywords"] == "finance, board, confidential"
    assert body["custom"] == updated_custom
    assert "DocumentID" not in body["custom"]
    assert body["has_xmp"] is False


def test_scrub_metadata_strips_info_xmp_js_embedded_files_and_thumbnails(client):
    scrub_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("contract.pdf", _rich_pdf_bytes(), "application/pdf")},
        data={"mode": "scrub"},
    )
    assert scrub_res.status_code == 200, scrub_res.text
    assert "content-length" not in scrub_res.headers
    assert 'filename="scrubbed_contract.pdf"' in scrub_res.headers.get("content-disposition", "")

    reinspect = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("scrubbed_contract.pdf", scrub_res.content, "application/pdf")},
    )
    assert reinspect.status_code == 200, reinspect.text
    body = reinspect.json()
    assert body["num_pages"] == 1
    assert body["title"] == ""
    assert body["author"] == ""
    assert body["subject"] == ""
    assert body["keywords"] == ""
    assert body["creator"] == ""
    assert body["producer"] == ""
    assert body["creation_date"] == ""
    assert body["mod_date"] == ""
    assert body["custom"] == {}
    assert body["has_xmp"] is False
    assert body["javascript"] == 0
    assert body["embedded_files"] == 0
    assert body["thumbnails"] == 0


def test_encrypted_pdf_returns_encrypted_pdf_error_code(client):
    encrypted = _encrypted_pdf_bytes()

    inspect_res = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("locked.pdf", encrypted, "application/pdf")},
    )
    assert inspect_res.status_code == 422, inspect_res.text
    assert inspect_res.json().get("code") == "ENCRYPTED_PDF"

    apply_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("locked.pdf", encrypted, "application/pdf")},
        data={"mode": "scrub"},
    )
    assert apply_res.status_code == 422, apply_res.text
    assert apply_res.json().get("code") == "ENCRYPTED_PDF"


def test_signed_pdf_emits_signature_invalidation_headers(client):
    signed = _signed_pdf_bytes()

    inspect_res = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("signed.pdf", signed, "application/pdf")},
    )
    assert inspect_res.status_code == 200, inspect_res.text
    assert inspect_res.json()["has_signatures"] is True

    apply_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("signed.pdf", signed, "application/pdf")},
        data={"mode": "scrub"},
    )
    assert apply_res.status_code == 200, apply_res.text
    assert apply_res.headers.get(CODE_HEADER.lower()) == SIGNATURES_INVALIDATED
    assert apply_res.headers.get(NOTICE_HEADER.lower())


def _nested_js_pdf_bytes() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=400, height=400)
    page.insert_text((72, 100), "hello")
    annot = page.add_text_annot((100, 100), "note")
    js_xref = doc.get_new_xref()
    doc.update_object(js_xref, "<</S /JavaScript /JS (app.alert('annot');)>>")
    doc.xref_set_key(annot.xref, "A", f"{js_xref} 0 R")
    doc.xref_set_key(page.xref, "AA", "<</O <</S /JavaScript /JS (app.alert('page');)>>>>")
    buf = io.BytesIO()
    doc.save(buf)
    doc.close()
    return buf.getvalue()


def test_inspect_counts_and_scrub_removes_nested_javascript_actions(client):
    raw = _nested_js_pdf_bytes()
    inspect_res = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("nested.pdf", raw, "application/pdf")},
    )
    assert inspect_res.status_code == 200, inspect_res.text
    assert inspect_res.json()["javascript"] >= 2

    scrub_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("nested.pdf", raw, "application/pdf")},
        data={"mode": "scrub"},
    )
    assert scrub_res.status_code == 200, scrub_res.text

    reinspect = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("scrubbed_nested.pdf", scrub_res.content, "application/pdf")},
    )
    assert reinspect.status_code == 200, reinspect.text
    assert reinspect.json()["javascript"] == 0


def test_edit_syncs_xmp_when_not_clearing(client):
    updated_standard = {
        "title": "Synced Title & <Co>",
        "author": "Alex Rivera",
        "subject": "Quarterly Performance",
        "keywords": "finance, board, confidential",
        "creator": "Word for Mac",
        "producer": "Quartz PDFContext",
        "creation_date": "D:20261012091422Z",
        "mod_date": "D:20261015100000Z",
    }
    apply_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("report.pdf", _rich_pdf_bytes(), "application/pdf")},
        data={
            "mode": "edit",
            "standard_fields": json.dumps(updated_standard),
            "custom_fields": json.dumps({}),
            "clear_xmp": "false",
        },
    )
    assert apply_res.status_code == 200, apply_res.text

    doc = pymupdf.open(stream=apply_res.content, filetype="pdf")
    try:
        xmp = doc.get_xml_metadata() or ""
    finally:
        doc.close()
    # XMP readers must see the edited title (XML-escaped), not the stale dc:title.
    assert "Synced Title &amp; &lt;Co&gt;" in xmp
    assert ">Q3 Board Review<" not in xmp
    assert "Alex Rivera" in xmp
    assert "2026-10-12T09:14:22Z" in xmp
    assert "2026-10-15T10:00:00Z" in xmp


def test_spec_validates_and_normalizes_dates():
    spec = parse_metadata_request(
        mode="edit",
        standard_fields=json.dumps(
            {
                "creation_date": "2026-10-12T09:14:22Z",
                "mod_date": "2026-10-14T16:40:05+05:30",
            }
        ),
    )
    assert spec.standard_fields["creation_date"] == "D:20261012091422Z"
    assert spec.standard_fields["mod_date"] == "D:20261014164005+05'30'"

    empty_spec = parse_metadata_request(
        mode="edit",
        standard_fields=json.dumps({"creation_date": "", "mod_date": "   "}),
    )
    assert empty_spec.standard_fields["creation_date"] == ""
    assert empty_spec.standard_fields["mod_date"] == ""

    with pytest.raises(InvalidRequest, match="Invalid creation date"):
        parse_metadata_request(
            mode="edit",
            standard_fields=json.dumps({"creation_date": "not-a-date"}),
        )

    with pytest.raises(InvalidRequest, match="Invalid modification date"):
        parse_metadata_request(
            mode="edit",
            standard_fields=json.dumps({"mod_date": "D:20261399"}),
        )


def test_spec_custom_key_errors_avoid_pdf_jargon():
    with pytest.raises(InvalidRequest) as bad_char_exc:
        parse_metadata_request(mode="edit", custom_fields=json.dumps({"Bad/Key": "v"}))
    assert "delimiter" not in str(bad_char_exc.value).lower()

    with pytest.raises(InvalidRequest) as reserved_exc:
        parse_metadata_request(mode="edit", custom_fields=json.dumps({"Title": "v"}))
    assert "pdf info" not in str(reserved_exc.value).lower()


def test_edit_preserves_unedited_legacy_date_when_other_fields_change(client):
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Legacy date doc")
    doc.set_metadata({"author": "Original Author", "creationDate": "October 2020 (legacy)"})
    buf = io.BytesIO()
    doc.save(buf)
    doc.close()

    apply_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("legacy.pdf", buf.getvalue(), "application/pdf")},
        data={
            "mode": "edit",
            "standard_fields": json.dumps({"author": "Updated Author"}),
            "custom_fields": json.dumps({}),
            "clear_xmp": "false",
        },
    )
    assert apply_res.status_code == 200, apply_res.text

    reinspect = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("metadata_legacy.pdf", apply_res.content, "application/pdf")},
    )
    assert reinspect.status_code == 200, reinspect.text
    body = reinspect.json()
    assert body["author"] == "Updated Author"
    assert body["creation_date"] == "October 2020 (legacy)"
