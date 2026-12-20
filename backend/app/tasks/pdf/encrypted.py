"""The one "this PDF needs a password" signal.

Four modules declared their own ``EncryptedPdf``, and the parent process and the worker each
catch a *different* class — so a mismatch turns a user-facing 422 into an internal 500. One
class here, imported by every engine and by the worker protocol.
"""

from __future__ import annotations

from app.errors import InvalidRequest

CORRUPT_PDF_MESSAGE = "This file could not be read as a PDF. It may be corrupt or truncated."

# Explicit parser/stream failure allowlists: generic module-prefix matching also caught
# password, encryption-permission, dependency and limit errors and mislabelled them as corrupt.
_CORRUPT_PDFMINER_ERRORS = frozenset(
    {
        "PDFSyntaxError",
        "PSEOF",
        "PDFNoValidXRef",
        "PDFTypeError",
        "PDFValueError",
        "PDFKeyError",
        "PDFObjectNotFound",
        "PDFFontError",
        "PDFUnicodeNotDefined",
        "PDFNotImplementedError",
    }
)
_CORRUPT_PYPDF_ERRORS = frozenset(
    {"ParseError", "PdfReadError", "PdfStreamError", "EmptyFileError"}
)
_CORRUPT_PDFPLUMBER_ERRORS = frozenset({"MalformedPDFException"})


class EncryptedPdf(Exception):
    """Raised when a document needs a password we were not given.

    Deliberately not a ``DomainError``: the worker's envelope maps it to ``kind="encrypted"``,
    which the runner turns into an actionable "unlock this PDF first" response.
    """

    def __init__(self, message: str = "", *, field: str | None = None) -> None:
        super().__init__(message)
        self.field = field


def is_corrupt_pdf_error(exc: BaseException) -> bool:
    """Return True when ``exc`` originates from a PDF stream or parser failure.

    Inspects exception MRO metadata without importing native PDF libraries at module level,
    so request-process callers stay lightweight and non-PDF internal errors stay distinct.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        mod = type(current).__module__ or ""
        name = type(current).__name__
        if mod.startswith("pdfminer.") and name in _CORRUPT_PDFMINER_ERRORS:
            return True
        if mod.startswith("pypdf.errors") and name in _CORRUPT_PYPDF_ERRORS:
            return True
        if mod.startswith("pdfplumber.utils.exceptions") and name in _CORRUPT_PDFPLUMBER_ERRORS:
            return True
        if mod in ("pymupdf", "fitz") and name in ("FileDataError", "EmptyFileError"):
            return True
        if mod == "zlib" and name == "error":
            return True
        current = current.__cause__ or current.__context__
    return False


def classify_pdf_error(
    exc: BaseException,
    *,
    corrupt_message: str = CORRUPT_PDF_MESSAGE,
    fallback_message: str,
) -> InvalidRequest:
    """Map PDF stream/parser failures to HTTP 422 ``CORRUPT_PDF``, keeping other failures 400."""
    if is_corrupt_pdf_error(exc):
        return InvalidRequest(corrupt_message, status_code=422, code="CORRUPT_PDF")
    return InvalidRequest(fallback_message)


def open_unlocked(
    path_or_bytes,
    *,
    field: str | None = None,
    label: str | None = None,
):
    """Open with PyMuPDF, refusing corrupt or password-protected documents.

    ``pymupdf`` is imported inside the function so the parent modules can import this file (for
    the exception class) without pulling the engine's native dependency into the request process.
    Multi-upload callers can attribute an error to a specific upload slot via ``field`` and
    ``label``; single-file callers keep the generic copy.
    """
    import pymupdf

    corrupt_message = (
        f"{label} could not be read as a PDF. It may be corrupt or truncated."
        if label
        else CORRUPT_PDF_MESSAGE
    )
    try:
        doc = pymupdf.open(path_or_bytes)
    except (pymupdf.FileDataError, RuntimeError, ValueError) as exc:
        raise InvalidRequest(
            corrupt_message,
            status_code=422,
            code="CORRUPT_PDF",
            field=field,
        ) from exc
    if doc.needs_pass and not doc.authenticate(""):
        doc.close()
        if label:
            raise EncryptedPdf(f"Unlock {label} before comparing it.", field=field)
        raise EncryptedPdf("Unlock this PDF before processing.", field=field)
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
            CORRUPT_PDF_MESSAGE,
            status_code=422,
            code="CORRUPT_PDF",
        )
    if reader.is_encrypted:
        raise InvalidRequest(message, status_code=422, code="ENCRYPTED_PDF")
    return reader
