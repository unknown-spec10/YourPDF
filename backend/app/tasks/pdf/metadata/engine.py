"""PyMuPDF metadata inspection, editing, and scrubbing engine.

Imported only inside the child worker process (`app.workers.pdf_metadata_worker`).
"""

from __future__ import annotations

import io
import logging
import re

import pymupdf
from lxml import etree

from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.metadata.spec import pdf_date_to_iso8601

logger = logging.getLogger(__name__)

__all__ = ["EncryptedPdf", "inspect_metadata", "apply_metadata"]

_STANDARD_PDF_INFO_KEYS: frozenset[str] = frozenset(
    {
        "Title",
        "Author",
        "Subject",
        "Keywords",
        "Creator",
        "Producer",
        "CreationDate",
        "ModDate",
        "Trapped",
    }
)

_API_TO_PYMUPDF_KEYS: tuple[tuple[str, str], ...] = (
    ("title", "title"),
    ("author", "author"),
    ("subject", "subject"),
    ("keywords", "keywords"),
    ("creator", "creator"),
    ("producer", "producer"),
    ("creation_date", "creationDate"),
    ("mod_date", "modDate"),
)

_XREF_NUM_RE = re.compile(r"^(\d+)\s+\d+\s+R$")


def _info_xref(doc: pymupdf.Document) -> int | None:
    key_type, key_val = doc.xref_get_key(-1, "Info")
    if key_type != "xref":
        return None
    match = _XREF_NUM_RE.match(key_val.strip())
    if not match:
        return None
    xref = int(match.group(1))
    return xref if xref > 0 else None


def _ensure_info_xref(doc: pymupdf.Document) -> int:
    existing = _info_xref(doc)
    if existing is not None:
        return existing
    new_xref = doc.get_new_xref()
    doc.update_object(new_xref, "<<>>")
    doc.xref_set_key(-1, "Info", f"{new_xref} 0 R")
    return new_xref


def _read_custom_fields(doc: pymupdf.Document) -> dict[str, str]:
    info_xref = _info_xref(doc)
    if info_xref is None:
        return {}
    custom: dict[str, str] = {}
    for key in doc.xref_get_keys(info_xref):
        if key in _STANDARD_PDF_INFO_KEYS:
            continue
        val_type, val = doc.xref_get_key(info_xref, key)
        if val_type == "null":
            continue
        custom[key] = str(val)
    return custom


_JS_ACTION_RE = re.compile(r"/S\s*/JavaScript(?![A-Za-z])|/JS\s*[\(<]")


def _object_has_javascript(doc: pymupdf.Document, xref: int) -> bool:
    """True when the object definition itself contains a JavaScript action."""
    try:
        return bool(_JS_ACTION_RE.search(doc.xref_object(xref, compressed=False)))
    except Exception:
        return False


def _count_javascript(doc: pymupdf.Document) -> int:
    """Count objects carrying a JavaScript action (own dict or inline nested action).

    Scans serialized object definitions, so actions nested inside annotation/page/field
    ``/A`` or ``/AA`` dictionaries are counted — not just top-level ``/JS`` keys.
    """
    return sum(1 for xref in range(1, doc.xref_length()) if _object_has_javascript(doc, xref))


def _strip_javascript_actions(doc: pymupdf.Document) -> None:
    """Remove JavaScript actions ``doc.scrub(javascript=True)`` leaves behind.

    Walks every xref: neutralizes JS actions on the action objects themselves and
    nulls container keys (``/A``, ``/AA``, ``/OpenAction``) that reference or inline
    a JavaScript action, which also severs ``/Next`` chains hanging off them.
    """
    catalog = doc.pdf_catalog()
    if isinstance(catalog, int) and catalog > 0:
        oa_type, oa_val = doc.xref_get_key(catalog, "OpenAction")
        if oa_type == "xref":
            match = _XREF_NUM_RE.match(oa_val.strip())
            if match and _object_has_javascript(doc, int(match.group(1))):
                doc.xref_set_key(catalog, "OpenAction", "null")
        elif oa_type == "dict" and _JS_ACTION_RE.search(oa_val):
            doc.xref_set_key(catalog, "OpenAction", "null")

        names_js_type, _ = doc.xref_get_key(catalog, "Names/JavaScript")
        if names_js_type != "null":
            doc.xref_set_key(catalog, "Names/JavaScript", "null")

    for xref in range(1, doc.xref_length()):
        try:
            if _object_has_javascript(doc, xref):
                js_type, _ = doc.xref_get_key(xref, "JS")
                s_type, s_val = doc.xref_get_key(xref, "S")
                if js_type != "null":
                    doc.xref_set_key(xref, "JS", "null")
                if s_type == "name" and s_val.strip() == "/JavaScript":
                    doc.xref_set_key(xref, "S", "null")
            for key in ("A", "AA", "OpenAction"):
                key_type, key_val = doc.xref_get_key(xref, key)
                if key_type == "xref":
                    match = _XREF_NUM_RE.match(key_val.strip())
                    if match and _object_has_javascript(doc, int(match.group(1))):
                        doc.xref_set_key(xref, key, "null")
                elif key_type == "dict" and _JS_ACTION_RE.search(key_val):
                    doc.xref_set_key(xref, key, "null")
        except Exception:
            continue


def _count_thumbnails(doc: pymupdf.Document) -> int:
    count = 0
    for page in doc:
        try:
            thumb_type, _ = doc.xref_get_key(page.xref, "Thumb")
            if thumb_type != "null":
                count += 1
        except Exception:
            continue
    return count


_XMP_NS = {
    "dc": "http://purl.org/dc/elements/1.1/",
    "pdf": "http://ns.adobe.com/pdf/1.1/",
    "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "xmp": "http://ns.adobe.com/xap/1.0/",
}
_XMP_SIMPLE_KEYS: tuple[tuple[str, str], ...] = (
    ("keywords", "Keywords"),
    ("creator", "CreatorTool"),
    ("producer", "Producer"),
)


def _sync_xmp_metadata(doc: pymupdf.Document, values: dict[str, str]) -> None:
    """Mirror edited standard fields into existing XMP so XMP-preferring readers agree.

    Only runs when the document already has XMP; titles/descriptions use rdf:Alt,
    creator uses rdf:Seq, and keywords/creator-tool/producer/dates are plain elements.
    Values are assigned as element text, so lxml handles XML escaping.
    """
    raw = doc.get_xml_metadata() or ""
    match = re.search(r"<rdf:RDF\b.*?</rdf:RDF>", raw, re.S)
    if match is None:
        return
    parser = etree.XMLParser(
        resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False
    )
    try:
        rdf = etree.fromstring(match.group(0).encode("utf-8"), parser=parser)
    except (etree.XMLSyntaxError, ValueError):
        return

    desc = rdf.find("rdf:Description", _XMP_NS)
    if desc is None:
        desc = etree.SubElement(rdf, f"{{{_XMP_NS['rdf']}}}Description")
        desc.set(f"{{{_XMP_NS['rdf']}}}about", "")

    def set_list_item(ns_key: str, tag: str, container_tag: str, text: str) -> None:
        container = desc.find(f"{{{_XMP_NS[ns_key]}}}{tag}")
        if container is None:
            container = etree.SubElement(desc, f"{{{_XMP_NS[ns_key]}}}{tag}")
        # Some producers store a plain-text value directly (no rdf:Alt/Seq child);
        # clear it so the stale value cannot shadow the synced list item.
        container.text = None
        inner = container.find(f"{{{_XMP_NS['rdf']}}}{container_tag}")
        if inner is None:
            inner = etree.SubElement(container, f"{{{_XMP_NS['rdf']}}}{container_tag}")
        item = inner.find(f"{{{_XMP_NS['rdf']}}}li")
        if item is None:
            item = etree.SubElement(inner, f"{{{_XMP_NS['rdf']}}}li")
        item.text = text

    if "title" in values:
        set_list_item("dc", "title", "Alt", values["title"])
    if "author" in values:
        set_list_item("dc", "creator", "Seq", values["author"])
    if "subject" in values:
        set_list_item("dc", "description", "Alt", values["subject"])
    for api_key, tag in _XMP_SIMPLE_KEYS:
        if api_key in values:
            elem = desc.find(f"{{{_XMP_NS['pdf']}}}{tag}")
            if elem is None:
                elem = etree.SubElement(desc, f"{{{_XMP_NS['pdf']}}}{tag}")
            elem.text = values[api_key]
    for api_key, tag in (("creation_date", "CreateDate"), ("mod_date", "ModifyDate")):
        if api_key in values:
            elem = desc.find(f"{{{_XMP_NS['xmp']}}}{tag}")
            if elem is None:
                elem = etree.SubElement(desc, f"{{{_XMP_NS['xmp']}}}{tag}")
            elem.text = pdf_date_to_iso8601(values[api_key])

    new_rdf = etree.tostring(rdf, encoding="unicode")
    doc.set_xml_metadata(raw[: match.start()] + new_rdf + raw[match.end() :])


def inspect_metadata(input_path: str, *, max_pages: int = 300) -> dict:
    doc = open_unlocked(input_path)
    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        raw_meta = doc.metadata or {}

        standard: dict[str, str] = {
            api_key: str(raw_meta.get(pymupdf_key) or "")
            for api_key, pymupdf_key in _API_TO_PYMUPDF_KEYS
        }
        custom = _read_custom_fields(doc)
        has_xmp = bool((doc.get_xml_metadata() or "").strip())
        javascript = _count_javascript(doc)
        embedded_files = int(doc.embfile_count() or 0)
        thumbnails = _count_thumbnails(doc)
        has_signatures = has_digital_signature_pymupdf(doc, path=input_path)
        pdf_version = str(raw_meta.get("format") or "PDF")

        return {
            "num_pages": doc.page_count,
            "pdf_version": pdf_version,
            **standard,
            "custom": custom,
            "has_xmp": has_xmp,
            "javascript": javascript,
            "embedded_files": embedded_files,
            "thumbnails": thumbnails,
            "has_signatures": has_signatures,
        }
    finally:
        doc.close()


def apply_metadata(
    input_path: str,
    *,
    mode: str,
    standard_fields: dict[str, str],
    custom_fields: dict[str, str],
    clear_xmp: bool = False,
    max_pages: int = 300,
    output_path: str | None = None,
) -> dict | bytes:
    doc = open_unlocked(input_path)
    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(doc, path=input_path)

        if mode == "scrub":
            doc.scrub(
                metadata=True,
                xml_metadata=True,
                javascript=True,
                embedded_files=True,
                thumbnails=True,
                hidden_text=False,
                remove_links=False,
                reset_fields=False,
                redactions=False,
            )
            _strip_javascript_actions(doc)
            doc.set_metadata({})
            doc.del_xml_metadata()
        else:
            existing_meta = doc.metadata or {}
            merged_standard: dict[str, str] = {
                api_key: (
                    standard_fields[api_key]
                    if api_key in standard_fields
                    else str(existing_meta.get(pymupdf_key) or "")
                )
                for api_key, pymupdf_key in _API_TO_PYMUPDF_KEYS
            }
            updated_meta = {
                pymupdf_key: merged_standard[api_key]
                for api_key, pymupdf_key in _API_TO_PYMUPDF_KEYS
            }
            doc.set_metadata(updated_meta)

            # Synchronize custom keys on the /Info dictionary.
            existing_info = _info_xref(doc)
            if existing_info is not None:
                for key in list(doc.xref_get_keys(existing_info)):
                    if key not in _STANDARD_PDF_INFO_KEYS and key not in custom_fields:
                        doc.xref_set_key(existing_info, key, "null")

            if custom_fields:
                info_xref = _ensure_info_xref(doc)
                for key, value in custom_fields.items():
                    doc.xref_set_key(info_xref, key, pymupdf.get_pdf_str(value))

            if clear_xmp:
                doc.del_xml_metadata()
            else:
                _sync_xmp_metadata(doc, merged_standard)

        # Scrub keeps full structural cleanup (garbage=4, clean=True) and lighter edit mode
        # skips clean/page-content rewriting. Image streams are not re-deflated in either mode
        # (deflate_images=False): a small metadata edit or scrub can grow PDFs with
        # uncompressed images, an accepted trade-off for speed.
        save_kwargs = (
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": False,
                "clean": True,
            }
            if mode == "scrub"
            else {
                "garbage": 1,
                "deflate": True,
                "deflate_images": False,
                "clean": False,
            }
        )

        if output_path is not None:
            doc.save(output_path, **save_kwargs)
            return {"signatures_invalidated": signatures_invalidated}

        output = io.BytesIO()
        doc.save(output, **save_kwargs)
        return output.getvalue()
    finally:
        doc.close()
