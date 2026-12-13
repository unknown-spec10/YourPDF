"""Detect a digital signature so tools can warn when they invalidate it.

Compressing or annotating a signed PDF silently breaks the signature: the bytes change, so the
cryptographic digest no longer matches. OCR refuses to do this (ocrmypdf stops), but every other
rewriting tool happily proceeded, and the user had no idea their signed document had just become
an unsigned one. Refusing outright would block legitimate work, so these tools warn instead and
still return the result.

Detection is deliberately cheap and structural — no certificate validation:

* an AcroForm with a signature field (``/FT /Sig``) or ``/SigFlags`` set, or
* the byte-range markers a signature dictionary always carries.

Anything unreadable counts as "not signed": a warning is advice, not a gate, so a false negative
costs a missed hint while a false positive would nag on every file.
"""

from __future__ import annotations

import contextlib
import io
import re

from pypdf import PdfReader
from pypdf.generic import IndirectObject

from app import notices

# ASCII only: HTTP header values are latin-1, and an em dash made the whole response 500.
NOTICE = notices.message_for(notices.SIGNATURES_INVALIDATED) or ""


def _field_is_signature(field: object) -> bool:
    try:
        resolved = field.get_object() if isinstance(field, IndirectObject) else field
        field_type = resolved.get("/FT")
        if field_type is not None and str(field_type) == "/Sig":
            return True
        kids = resolved.get("/Kids")
        if kids:
            return any(_field_is_signature(kid) for kid in kids)
    except Exception:
        return False
    return False


_SCAN_CHUNK_SIZE = 64 * 1024
_SCAN_OVERLAP = 32


def _reader_has_signature(reader: PdfReader | None) -> bool:
    if reader is None or getattr(reader, "is_encrypted", False):
        return False
    try:
        root = reader.trailer.get("/Root") or {}
        acroform = root.get("/AcroForm")
        if acroform is not None:
            form = acroform.get_object() if isinstance(acroform, IndirectObject) else acroform
            if form.get("/SigFlags"):
                return True
            fields = form.get("/Fields")
            if fields and any(_field_is_signature(field) for field in fields):
                return True
    except Exception:
        pass
    return False


def _stream_has_sig_markers(stream: io.BufferedIOBase | io.RawIOBase | io.BytesIO) -> bool:
    """Scan a binary stream in fixed 64 KiB chunks without loading the whole file into RAM."""
    has_byte_range = False
    has_type_sig = False
    tail = b""
    pos: int | None = None
    try:
        pos = stream.tell()
    except Exception:
        pos = None
    try:
        stream.seek(0)
        while True:
            chunk = stream.read(_SCAN_CHUNK_SIZE)
            if not chunk:
                break
            window = tail + chunk
            if not has_byte_range and b"/ByteRange" in window:
                has_byte_range = True
            if not has_type_sig and (b"/Type /Sig" in window or b"/Type/Sig" in window):
                has_type_sig = True
            if has_byte_range and has_type_sig:
                return True
            tail = window[-_SCAN_OVERLAP:]
    except Exception:
        return False
    finally:
        if pos is not None:
            try:
                stream.seek(pos)
            except Exception:
                pass
    return False


def _path_has_sig_markers(path: str) -> bool:
    try:
        with open(path, "rb") as handle:
            return _stream_has_sig_markers(handle)
    except Exception:
        return False


def _signed(reader: PdfReader | None, blob: bytes) -> bool:
    if _reader_has_signature(reader):
        return True
    # Fallback for writers that keep the signature outside an AcroForm.
    return b"/ByteRange" in blob and (b"/Type /Sig" in blob or b"/Type/Sig" in blob)


def _reader_for(source: io.BytesIO | io.BufferedIOBase) -> PdfReader | None:
    try:
        reader = PdfReader(source)
        # A locked document is refused elsewhere; do not guess about its contents.
        return None if reader.is_encrypted else reader
    except Exception:
        return None


def has_digital_signature_reader(reader: PdfReader | None, path: str | None = None) -> bool:
    """Detect a signature using an already-open ``PdfReader`` without reopening the PDF."""
    if _reader_has_signature(reader):
        return True
    stream = getattr(reader, "stream", None) if reader is not None else None
    if stream is not None and not getattr(stream, "closed", False):
        if _stream_has_sig_markers(stream):
            return True
        return False
    if path:
        return _path_has_sig_markers(path)
    return False


_XREF_REF_RE = re.compile(r"\b(\d+)\s+\d+\s+R\b")
_INLINE_FT_SIG_RE = re.compile(r"/FT\s*/Sig(?=[\s/<>\[\]()%]|$)")


def _parse_xref_number(value: str) -> int | None:
    match = _XREF_REF_RE.search(value)
    return int(match.group(1)) if match else None


def _pymupdf_resolve_array_text(doc: object, key_type: str, value: str) -> str | None:
    if key_type == "array":
        return value
    if key_type == "xref":
        ref = _parse_xref_number(value)
        if ref is not None and ref > 0:
            return str(doc.xref_object(ref, compressed=True))  # type: ignore[attr-defined]
    return None


def _pymupdf_catalog_has_signature(doc: object) -> bool | None:
    """Inspect PyMuPDF catalog /AcroForm and /Perms xrefs directly.

    Returns ``True``/``False`` when the document supports PyMuPDF xref inspection,
    or ``None`` when ``doc`` lacks catalog/xref methods (e.g. a stub document).
    """
    pdf_catalog = getattr(doc, "pdf_catalog", None)
    xref_get_key = getattr(doc, "xref_get_key", None)
    xref_object = getattr(doc, "xref_object", None)
    if not (callable(pdf_catalog) and callable(xref_get_key) and callable(xref_object)):
        return None

    catalog_xref = pdf_catalog()
    if not isinstance(catalog_xref, int) or catalog_xref <= 0:
        return False

    for perm_key in ("Perms/DocMDP", "Perms/UR3"):
        perm_type, perm_val = xref_get_key(catalog_xref, perm_key)
        if perm_type == "null":
            continue
        if perm_type == "xref":
            ref = _parse_xref_number(perm_val)
            if ref is not None and ref > 0:
                resolved = str(xref_object(ref, compressed=True)).strip()
                if resolved and resolved != "null":
                    return True
        else:
            return True

    sigflags_type, sigflags_val = xref_get_key(catalog_xref, "AcroForm/SigFlags")
    if sigflags_type == "xref":
        ref = _parse_xref_number(sigflags_val)
        if ref is not None and ref > 0:
            sigflags_val = str(xref_object(ref, compressed=True)).strip()
            sigflags_type = "int"
    if sigflags_type in ("int", "float"):
        with contextlib.suppress(ValueError):
            if int(float(sigflags_val)) > 0:
                return True

    fields_type, fields_val = xref_get_key(catalog_xref, "AcroForm/Fields")
    fields_text = _pymupdf_resolve_array_text(doc, fields_type, fields_val)
    if not fields_text:
        return False
    if _INLINE_FT_SIG_RE.search(fields_text):
        return True

    visited: set[int] = set()
    pending: list[int] = [int(m.group(1)) for m in _XREF_REF_RE.finditer(fields_text)]

    while pending:
        field_xref = pending.pop()
        if field_xref <= 0 or field_xref in visited:
            continue
        visited.add(field_xref)

        ft_type, ft_val = xref_get_key(field_xref, "FT")
        if ft_type == "xref":
            ref = _parse_xref_number(ft_val)
            if ref is not None and ref > 0:
                ft_val = str(xref_object(ref, compressed=True)).strip()
                ft_type = "name"
        if ft_type == "name" and ft_val.strip() == "/Sig":
            return True

        kids_type, kids_val = xref_get_key(field_xref, "Kids")
        kids_text = _pymupdf_resolve_array_text(doc, kids_type, kids_val)
        if not kids_text:
            continue
        if _INLINE_FT_SIG_RE.search(kids_text):
            return True
        for match in _XREF_REF_RE.finditer(kids_text):
            kid_xref = int(match.group(1))
            if kid_xref > 0 and kid_xref not in visited:
                pending.append(kid_xref)

    return False


def has_digital_signature_pymupdf(doc: object, path: str | None = None) -> bool:
    """Detect a signature using an already-open PyMuPDF document."""
    catalog_checked = False
    try:
        get_sigflags = getattr(doc, "get_sigflags", None)
        if callable(get_sigflags) and int(get_sigflags() or 0) > 0:
            return True
        catalog_result = _pymupdf_catalog_has_signature(doc)
        if catalog_result is True:
            return True
        catalog_checked = catalog_result is False
        for page in doc:  # type: ignore[union-attr]
            for widget in page.widgets() or ():
                if getattr(widget, "field_type_string", "") == "Signature":
                    return True
                if getattr(widget, "field_type", None) == 6:  # PDF_WIDGET_TYPE_SIGNATURE
                    return True
        if catalog_checked:
            # The catalog says no AcroForm signature, but writers can keep the signature
            # outside an AcroForm (detached /ByteRange + /Type /Sig, incl. encrypted files):
            # the chunked marker scan still applies. It is the one fallback that does not
            # reopen the file with PdfReader, preserving the no-reopen win.
            return _path_has_sig_markers(path) if path else False
    except Exception:
        pass
    if path:
        return has_digital_signature(path)
    return False


def has_digital_signature_bytes(data: bytes) -> bool:
    """True when these PDF bytes carry a signature field or signature data."""
    return _signed(_reader_for(io.BytesIO(data)), data)


def has_digital_signature(path: str) -> bool:
    """True when the PDF at ``path`` carries a signature field or signature data.

    Opens the file once and streams in 64 KiB chunks rather than calling ``handle.read()``.
    """
    from app.tasks.common import resolve_path

    try:
        resolved = resolve_path(path)
        with open(resolved, "rb") as handle:
            reader = _reader_for(handle)
            if _reader_has_signature(reader):
                return True
            return _stream_has_sig_markers(handle)
    except Exception:
        return False


def _headers(signed: bool) -> dict[str, str]:
    return notices.headers(notices.SIGNATURES_INVALIDATED) if signed else {}


def signature_headers_for(signed: bool) -> dict[str, str]:
    """Headers telling the client its signed input was rewritten by this operation."""
    return _headers(signed)


def signature_headers_bytes(data: bytes) -> dict[str, str]:
    """Same, for endpoints that hold the upload in memory rather than on disk."""
    return _headers(has_digital_signature_bytes(data))
