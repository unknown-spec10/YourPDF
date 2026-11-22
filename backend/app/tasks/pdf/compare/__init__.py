"""Compare PDFs: page alignment, word diff, and pixel diff."""

from app.tasks.pdf.compare.task import (
    CompareTextResult,
    CompareVisualResult,
    compare_text_task,
    compare_visual_task,
)

__all__ = [
    "CompareTextResult",
    "CompareVisualResult",
    "compare_text_task",
    "compare_visual_task",
]
