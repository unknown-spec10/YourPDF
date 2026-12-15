"""PyMuPDF flatten engine. Imported only in child worker processes and tests."""

from __future__ import annotations

import io
import logging

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked

logger = logging.getLogger(__name__)

__all__ = ["EncryptedPdf", "flatten_pdf"]


def flatten_pdf(
    input_path: str,
    *,
    flatten_forms: bool = True,
    flatten_annotations: bool = True,
    max_pages: int = 300,
    output_path: str | None = None,
) -> bytes | dict:
    """Bake form widgets and/or annotations into static vector page content."""
    if not flatten_forms and not flatten_annotations:
        raise InvalidRequest("Select at least one option to flatten (form fields or annotations).")

    try:
        doc = open_unlocked(input_path)
    except EncryptedPdf:
        raise
    except (pymupdf.FileDataError, RuntimeError, ValueError) as exc:
        logger.warning("Flatten failed to open PDF: %s", type(exc).__name__)
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        ) from exc

    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(doc, input_path)

        doc.bake(annots=flatten_annotations, widgets=flatten_forms)

        if output_path is not None:
            doc.save(
                output_path,
                garbage=4,
                deflate=True,
                clean=True,
            )
            return {"signatures_invalidated": signatures_invalidated}

        output = io.BytesIO()
        doc.save(
            output,
            garbage=4,
            deflate=True,
            clean=True,
        )
        return output.getvalue()
    finally:
        doc.close()
