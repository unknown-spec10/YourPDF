"""PDF embedded image extraction package.

Re-exports only the parent-side task and result type so importing this package in the
request process never loads PyMuPDF.
"""

from __future__ import annotations

from app.tasks.pdf.extract_images.task import ExtractPdfImagesResult, extract_pdf_images_task

__all__ = ["ExtractPdfImagesResult", "extract_pdf_images_task"]
