"""PDF to PowerPoint (.pptx) conversion package.

Re-exports only the parent-side task so importing this package in the request
process never loads PyMuPDF or python-pptx.
"""

from __future__ import annotations

from app.tasks.pdf.presentation.task import PdfToPptxResult, pdf_to_pptx_task

__all__ = ["PdfToPptxResult", "pdf_to_pptx_task"]
