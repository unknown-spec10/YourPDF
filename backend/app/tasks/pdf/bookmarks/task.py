"""Parent-side orchestration for PDF bookmark inspection and editing.

No PyMuPDF or engine import: parsing, encryption checks, and outline mutation
happen inside the spawned worker process.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass

from app.config import settings
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.bookmarks.spec import BookmarkEntry
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class BookmarkInspectResult:
    num_pages: int
    has_signatures: bool
    bookmarks: list[dict[str, int | str]]
    detected_headings: list[dict[str, int | str]]


class BookmarkApplyResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        signatures_invalidated: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.signatures_invalidated = signatures_invalidated


def _coerce_bookmark_list(raw: object) -> list[dict[str, int | str]]:
    if not isinstance(raw, list):
        return []
    result: list[dict[str, int | str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        result.append(
            {
                "level": int(item.get("level", 1)),
                "title": str(item.get("title") or ""),
                "page": int(item.get("page", 1)),
            }
        )
    return result


def inspect_bookmarks_task(file_path: str) -> BookmarkInspectResult:
    resolved = resolve_path(file_path)
    started = time.monotonic()
    try:
        with run_worker_session(
            "app.workers.pdf_bookmarks_worker",
            {
                "version": 1,
                "mode": "inspect",
                "input_path": resolved,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            payload = session.payload
            result = BookmarkInspectResult(
                num_pages=int(payload.get("num_pages", 0)),
                has_signatures=bool(payload.get("has_signatures")),
                bookmarks=_coerce_bookmark_list(payload.get("bookmarks")),
                detected_headings=_coerce_bookmark_list(payload.get("detected_headings")),
            )
            logger.info(
                "Bookmarks inspect task: pages=%s bookmarks=%s headings=%s signed=%s elapsed_ms=%s",
                result.num_pages,
                len(result.bookmarks),
                len(result.detected_headings),
                result.has_signatures,
                int((time.monotonic() - started) * 1000),
            )
            return result
    finally:
        cleanup_paths(resolved)


def apply_bookmarks_task(
    file_path: str,
    *,
    bookmarks: list[BookmarkEntry],
    original_filename: str | None = None,
) -> BookmarkApplyResult:
    resolved = resolve_path(file_path)
    try:
        with run_worker_session(
            "app.workers.pdf_bookmarks_worker",
            {
                "version": 1,
                "mode": "apply",
                "input_path": resolved,
                "bookmarks": [entry.to_dict() for entry in bookmarks],
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            download_name = output_name("bookmarked", original_filename, extension=".pdf")
            signatures_invalidated = bool(session.payload.get("signatures_invalidated"))
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The bookmarks worker returned no PDF.",
            )
            return BookmarkApplyResult(
                output,
                download_name=download_name,
                signatures_invalidated=signatures_invalidated,
            )
    finally:
        cleanup_paths(resolved)
