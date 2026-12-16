"""PyMuPDF flatten engine. Imported only in child worker processes and tests."""

from __future__ import annotations

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.pymupdf_io import save_document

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

    doc = open_unlocked(input_path)

    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(doc, input_path)

        doc.bake(annots=flatten_annotations, widgets=flatten_forms)

        return save_document(
            doc,
            output_path=output_path,
            signatures_invalidated=signatures_invalidated,
            deflate_images=False,
        )
    finally:
        doc.close()
