"""Child entrypoint for PDF bookmark inspection and editing.

PyMuPDF stays inside this process.
"""

from __future__ import annotations

from pathlib import Path

from app.errors import DomainError
from app.tasks.pdf.bookmarks.engine import apply_bookmarks, inspect_bookmarks
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    mode = request.get("mode")
    if mode == "inspect":
        return inspect_bookmarks(
            str(request["input_path"]),
            max_pages=int(request.get("max_pages", 300) or 0),
        )

    if mode == "apply":
        out_path = output_dir / "bookmarks.pdf"
        raw_bookmarks = request.get("bookmarks")
        bookmarks = list(raw_bookmarks) if isinstance(raw_bookmarks, list) else []
        meta = apply_bookmarks(
            str(request["input_path"]),
            bookmarks=bookmarks,
            max_pages=int(request.get("max_pages", 300) or 0),
            output_path=str(out_path),
        )
        signatures_invalidated = (
            bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
        )
        return {
            "artifacts": {"pdf": "bookmarks.pdf"},
            "signatures_invalidated": signatures_invalidated,
        }

    raise DomainError("Unknown bookmarks worker mode.")


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
