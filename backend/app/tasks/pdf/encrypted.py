"""The one "this PDF needs a password" signal.

Four modules declared their own ``EncryptedPdf``, and the parent process and the worker each
catch a *different* class — so a mismatch turns a user-facing 422 into an internal 500. One
class here, imported by every engine and by the worker protocol.
"""

from __future__ import annotations

from app.errors import InvalidRequest


class EncryptedPdf(Exception):
    """Raised when a document needs a password we were not given.

    Deliberately not a ``DomainError``: the worker's envelope maps it to ``kind="encrypted"``,
    which the runner turns into an actionable "unlock this PDF first" response.
    """


def open_unlocked(path_or_bytes):
    """Open with PyMuPDF, refusing a password-protected document.

    ``pymupdf`` is imported inside the function so the parent modules can import this file (for
    the exception class) without pulling the engine's native dependency into the request process.
    """
    import pymupdf

    doc = pymupdf.open(path_or_bytes)
    if doc.needs_pass and not doc.authenticate(""):
        doc.close()
        raise EncryptedPdf("Unlock this PDF before processing.")
    return doc


def require_pypdf_unlocked(file_path: str, message: str):
    """Parent-side counterpart of ``open_unlocked`` for pypdf-based tools.

    These tools run in request threads, not workers, so they cannot rely on the worker envelope
    to translate ``FileNotDecryptedError``. Refuse early with the same 422/code as the worker
    path, before any native converter sees a locked document. Unreadable bytes are refused here
    too: this is the first pypdf touch in most tools, and a bare ``PdfStreamError`` from it used
    to surface as a 500.

    Returns the already-opened ``PdfReader`` so callers can reuse it without a second parse.
    """
    from pypdf import PdfReader

    try:
        reader = PdfReader(file_path)
    except Exception:
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated.",
            status_code=422,
            code="CORRUPT_PDF",
        )
    if reader.is_encrypted:
        raise InvalidRequest(message, status_code=422, code="ENCRYPTED_PDF")
    return reader
