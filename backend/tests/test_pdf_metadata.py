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


def _all_pdf_bytes_including_streams(raw: bytes) -> bytes:
    """Return raw PDF bytes concatenated with all decompressed xref streams."""
    parts = [raw]
    doc = pymupdf.open(stream=raw, filetype="pdf")
    try:
        for xref in range(1, doc.xref_length()):
            try:
                stream = doc.xref_stream(xref)
                if stream:
                    parts.append(stream)
            except Exception:
                continue
    finally:
        doc.close()
    return b"\n".join(parts)


def test_apply_metadata_edit_uses_light_save_flags_and_preserves_updates(tmp_path, monkeypatch):
    from app.tasks.pdf.metadata.engine import apply_metadata

    src = tmp_path / "rich.pdf"
    src.write_bytes(_rich_pdf_bytes())

    recorded_kwargs: list[dict] = []
    orig_save = pymupdf.Document.save

    def spy_save(self, *args, **kwargs):
        recorded_kwargs.append(dict(kwargs))
        return orig_save(self, *args, **kwargs)

    monkeypatch.setattr(pymupdf.Document, "save", spy_save)

    in_memory_bytes = apply_metadata(
        str(src),
        mode="edit",
        standard_fields={"title": "Edited Title", "author": "Alex Rivera"},
        custom_fields={"Department": "Updated Finance"},
        clear_xmp=False,
    )
    assert isinstance(in_memory_bytes, bytes)

    out_path = tmp_path / "edited.pdf"
    result = apply_metadata(
        str(src),
        mode="edit",
        standard_fields={"title": "Cleared XMP Title"},
        custom_fields={"Department": "Cleared XMP Dept"},
        clear_xmp=True,
        output_path=str(out_path),
    )
    assert result == {"signatures_invalidated": False}

    expected_edit_kwargs = {
        "garbage": 1,
        "deflate": True,
        "deflate_images": False,
        "clean": False,
    }
    assert recorded_kwargs == [expected_edit_kwargs, expected_edit_kwargs]
    for kwargs in recorded_kwargs:
        assert kwargs["clean"] is False
        assert kwargs["deflate_images"] is False
        assert kwargs["garbage"] != 4

    doc = pymupdf.open(stream=in_memory_bytes, filetype="pdf")
    try:
        assert doc.metadata["title"] == "Edited Title"
        assert doc.metadata["author"] == "Alex Rivera"
        xmp = doc.get_xml_metadata() or ""
        assert "Edited Title" in xmp
        assert "Alex Rivera" in xmp
        assert ">Q3 Board Review<" not in xmp
    finally:
        doc.close()

    cleared_raw = out_path.read_bytes()
    doc_cleared = pymupdf.open(stream=cleared_raw, filetype="pdf")
    try:
        assert doc_cleared.metadata["title"] == "Cleared XMP Title"
        assert (doc_cleared.get_xml_metadata() or "").strip() == ""
    finally:
        doc_cleared.close()
    assert b"<dc:title>Q3 Board Review</dc:title>" not in _all_pdf_bytes_including_streams(
        cleared_raw
    )


def test_apply_metadata_scrub_uses_scrub_save_flags_and_purges_raw_bytes(tmp_path, monkeypatch):
    from app.tasks.pdf.metadata.engine import apply_metadata

    rich_src = tmp_path / "rich.pdf"
    rich_src.write_bytes(_rich_pdf_bytes())
    nested_src = tmp_path / "nested.pdf"
    nested_src.write_bytes(_nested_js_pdf_bytes())

    recorded_kwargs: list[dict] = []
    orig_save = pymupdf.Document.save

    def spy_save(self, *args, **kwargs):
        recorded_kwargs.append(dict(kwargs))
        return orig_save(self, *args, **kwargs)

    monkeypatch.setattr(pymupdf.Document, "save", spy_save)

    scrubbed_path = tmp_path / "scrubbed.pdf"
    result = apply_metadata(
        str(rich_src),
        mode="scrub",
        standard_fields={},
        custom_fields={},
        output_path=str(scrubbed_path),
    )
    assert result == {"signatures_invalidated": False}

    scrubbed_nested = apply_metadata(
        str(nested_src),
        mode="scrub",
        standard_fields={},
        custom_fields={},
    )
    assert isinstance(scrubbed_nested, bytes)

    expected_scrub_kwargs = {
        "garbage": 4,
        "deflate": True,
        "deflate_images": False,
        "clean": True,
    }
    assert recorded_kwargs == [expected_scrub_kwargs, expected_scrub_kwargs]

    scrubbed_haystack = _all_pdf_bytes_including_streams(scrubbed_path.read_bytes())
    for forbidden in (
        b"secret attachment payload",
        b"attachment.txt",
        b"/JavaScript",
        b"app.alert",
        b"Q3 Board Review",
        b"J. Vance",
        b"Quarterly Performance",
        b"Corporate Finance",
        b"FIN-2026-089",
        b"x:xmpmeta",
    ):
        assert forbidden not in scrubbed_haystack, (
            f"Found residual payload {forbidden!r} after scrub"
        )

    nested_haystack = _all_pdf_bytes_including_streams(scrubbed_nested)
    for forbidden in (b"/JavaScript", b"app.alert"):
        assert forbidden not in nested_haystack, f"Found residual JS {forbidden!r} after scrub"


def test_metadata_engine_and_routes_return_422_corrupt_pdf_on_damaged_file(tmp_path, client):
    from app.tasks.pdf.metadata.engine import apply_metadata, inspect_metadata

    corrupt_bytes = b"%PDF-1.4\ntruncated-or-corrupt-body"
    corrupt_path = tmp_path / "damaged.pdf"
    corrupt_path.write_bytes(corrupt_bytes)

    with pytest.raises(InvalidRequest) as inspect_exc:
        inspect_metadata(str(corrupt_path))
    assert inspect_exc.value.http_status == 422
    assert inspect_exc.value.code == "CORRUPT_PDF"

    with pytest.raises(InvalidRequest) as apply_exc:
        apply_metadata(
            str(corrupt_path),
            mode="scrub",
            standard_fields={},
            custom_fields={},
        )
    assert apply_exc.value.http_status == 422
    assert apply_exc.value.code == "CORRUPT_PDF"

    inspect_res = client.post(
        "/api/v1/metadata/inspect",
        files={"file": ("damaged.pdf", corrupt_bytes, "application/pdf")},
    )
    assert inspect_res.status_code == 422, inspect_res.text
    assert inspect_res.json()["code"] == "CORRUPT_PDF"

    apply_res = client.post(
        "/api/v1/metadata/apply",
        files={"file": ("damaged.pdf", corrupt_bytes, "application/pdf")},
        data={"mode": "scrub"},
    )
    assert apply_res.status_code == 422, apply_res.text
    assert apply_res.json()["code"] == "CORRUPT_PDF"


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

    # Negative offsets format correctly, and sub-minute ISO offsets are rejected rather than
    # silently rounded into the PDF D: value.
    neg_spec = parse_metadata_request(
        mode="edit",
        standard_fields=json.dumps({"mod_date": "2026-10-14T16:40:05-05:30"}),
    )
    assert neg_spec.standard_fields["mod_date"] == "D:20261014164005-05'30'"

    with pytest.raises(InvalidRequest, match="Invalid modification date"):
        parse_metadata_request(
            mode="edit",
            standard_fields=json.dumps({"mod_date": "2026-10-14T16:40:05+05:30:30"}),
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
