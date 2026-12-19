"""Parent-side bookmark task exports (no PyMuPDF import)."""

from app.tasks.pdf.bookmarks.task import (
    BookmarkApplyResult,
    BookmarkInspectResult,
    apply_bookmarks_task,
    inspect_bookmarks_task,
)

__all__ = [
    "BookmarkApplyResult",
    "BookmarkInspectResult",
    "apply_bookmarks_task",
    "inspect_bookmarks_task",
]
