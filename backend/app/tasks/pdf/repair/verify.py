"""Shared repaired-PDF verification (pikepdf-free).

Imported by both ``app.tasks.pdf.repair.engine`` (Stage 1 inside the worker) and
``app.tasks.pdf.repair.task`` (Stage 2 Ghostscript rebuild in the parent process).
"""

from __future__ import annotations

import os

from app.errors import InvalidRequest
from app.limits import validate_source_pages

ENCRYPTED_REPAIR_DETAIL = (
    "This PDF is password-protected. Remove the password with the Unlock tool, then repair it."
)


def verify_repaired_pdf(output_path: str, max_pages: int | None = None) -> int:
    """Verify the repaired PDF is readable by pypdf, has >=1 page, and fits MAX_SOURCE_PAGES."""
    from pypdf import PdfReader

    if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        raise ValueError("Repaired output is missing or empty.")

    reader = PdfReader(output_path)
    if reader.is_encrypted:
        raise InvalidRequest(
            ENCRYPTED_REPAIR_DETAIL,
            status_code=422,
            code="ENCRYPTED_PDF",
        )

    page_count = len(reader.pages)
    if page_count < 1:
        raise ValueError("Repaired PDF has no readable pages.")

    validate_source_pages(page_count, limit=max_pages)

    # Touch the first page object/mediabox to ensure the page tree is actually readable.
    _ = reader.pages[0].mediabox
    return page_count
