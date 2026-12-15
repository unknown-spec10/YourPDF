"""Flatten interactive PDF form fields and annotations into static page content."""

from app.tasks.pdf.flatten.task import FlattenResult, flatten_pdf_task

__all__ = [
    "FlattenResult",
    "flatten_pdf_task",
]
