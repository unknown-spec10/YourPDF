"""Edit PDF: AcroForm inspection, native annotations, and form filling."""

from app.tasks.pdf.edit.task import (
    EditPdfResult,
    InspectFormsResult,
    apply_pdf_edits_task,
    inspect_forms_task,
)

__all__ = [
    "EditPdfResult",
    "InspectFormsResult",
    "apply_pdf_edits_task",
    "inspect_forms_task",
]
