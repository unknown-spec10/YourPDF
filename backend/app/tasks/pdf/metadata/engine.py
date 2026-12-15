"""PyMuPDF metadata inspection, editing, and scrubbing engine.

Imported only inside the child worker process (`app.workers.pdf_metadata_worker`).
"""

from __future__ import annotations

import io
import logging
import re

import pymupdf

from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked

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


def _count_javascript(doc: pymupdf.Document) -> int:
    """Count JavaScript action objects referenced anywhere in the document."""
    count = 0
    xref_len = doc.xref_length()
    for xref in range(1, xref_len):
        try:
            js_type, _ = doc.xref_get_key(xref, "JS")
            if js_type != "null":
                count += 1
                continue
            s_type, s_val = doc.xref_get_key(xref, "S")
            if s_type == "name" and s_val.strip() == "/JavaScript":
                count += 1
        except Exception:
            continue
    return count


def _strip_javascript_actions(doc: pymupdf.Document) -> None:
    """Remove leftover empty JavaScript action objects after ``doc.scrub(javascript=True)``."""
    catalog = doc.pdf_catalog()
    if isinstance(catalog, int) and catalog > 0:
        oa_type, oa_val = doc.xref_get_key(catalog, "OpenAction")
        if oa_type == "xref":
            match = _XREF_NUM_RE.match(oa_val.strip())
            if match:
                oa_xref = int(match.group(1))
                s_type, s_val = doc.xref_get_key(oa_xref, "S")
                js_type, _ = doc.xref_get_key(oa_xref, "JS")
                if (s_type == "name" and s_val.strip() == "/JavaScript") or js_type != "null":
                    doc.xref_set_key(catalog, "OpenAction", "null")
        elif oa_type == "dict" and ("/JavaScript" in oa_val or "/JS" in oa_val):
            doc.xref_set_key(catalog, "OpenAction", "null")

        names_js_type, _ = doc.xref_get_key(catalog, "Names/JavaScript")
        if names_js_type != "null":
            doc.xref_set_key(catalog, "Names/JavaScript", "null")

    for xref in range(1, doc.xref_length()):
        try:
            js_type, _ = doc.xref_get_key(xref, "JS")
            s_type, s_val = doc.xref_get_key(xref, "S")
            if js_type != "null" or (s_type == "name" and s_val.strip() == "/JavaScript"):
                if js_type != "null":
                    doc.xref_set_key(xref, "JS", "null")
                if s_type == "name" and s_val.strip() == "/JavaScript":
                    doc.xref_set_key(xref, "S", "null")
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
            updated_meta: dict[str, str] = {}
            for api_key, pymupdf_key in _API_TO_PYMUPDF_KEYS:
                if api_key in standard_fields:
                    updated_meta[pymupdf_key] = standard_fields[api_key]
                else:
                    updated_meta[pymupdf_key] = str(existing_meta.get(pymupdf_key) or "")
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

        if output_path is not None:
            doc.save(
                output_path,
                garbage=4,
                deflate=True,
                deflate_images=True,
                clean=True,
            )
            return {"signatures_invalidated": signatures_invalidated}

        output = io.BytesIO()
        doc.save(
            output,
            garbage=4,
            deflate=True,
            deflate_images=True,
            clean=True,
        )
        return output.getvalue()
    finally:
        doc.close()
