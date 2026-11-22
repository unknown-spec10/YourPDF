"""The one "this PDF needs a password" signal.

Four modules declared their own ``EncryptedPdf``, and the parent process and the worker each
catch a *different* class — so a mismatch turns a user-facing 422 into an internal 500. One
class here, imported by every engine and by the worker protocol.
"""

from __future__ import annotations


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
