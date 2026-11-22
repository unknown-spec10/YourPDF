"""Parent-side orchestration for PDF → Markdown.

The parent never parses the PDF: encryption, page parsing and the source-page cap happen in
the PyMuPDF worker. That keeps this task importable without loading a second PDF stack and
avoids double-parsing a 30 MB upload with pypdf first.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

from app.config import settings
from app.tasks.common import cleanup_paths, output_filename as output_name, resolve_path
from app.workers.runner import run_json_worker


@dataclass(frozen=True)
class PdfToMarkdownResult:
    data: bytes | str
    download_name: str
    content_type: Literal["application/json", "application/zip"]
    markdown: str | None
    page_count: int
    word_count: int
    scanned_pages: list[int] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    images_truncated: bool = False


def pdf_to_markdown_task(
    file_path: str,
    *,
    pages: str = "all",
    include_images: bool = False,
    page_separators: bool = True,
    original_filename: str | None = None,
) -> PdfToMarkdownResult:
    resolved = resolve_path(file_path)
    try:
        run = run_json_worker(
            "app.workers.pdf_markdown_worker",
            {
                "version": 1,
                "input_path": resolved,
                "pages": pages or "all",
                "include_images": include_images,
                "page_separators": page_separators,
                "max_pages": settings.max_source_pages,
                "max_images": 200,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
        )

        payload = run.payload
        markdown_bytes = run.files.get("markdown", b"")
        zip_bytes = run.files.get("zip")

        if zip_bytes:
            return PdfToMarkdownResult(
                data=zip_bytes,
                download_name=output_name(
                    "markdown", original_filename, extension=".zip"
                ),
                content_type="application/zip",
                markdown=None,
                page_count=int(payload.get("page_count", 0)),
                word_count=int(payload.get("word_count", 0)),
                scanned_pages=list(payload.get("scanned_pages") or []),
                warnings=list(payload.get("warnings") or []),
                images_truncated=bool(payload.get("images_truncated")),
            )

        markdown = markdown_bytes.decode("utf-8", errors="replace")
        markdown = markdown.replace("\r\n", "\n").replace("\r", "\n")
        return PdfToMarkdownResult(
            data=markdown,
            download_name=output_name(
                "markdown", original_filename, extension=".md"
            ),
            content_type="application/json",
            markdown=markdown,
            page_count=int(payload.get("page_count", 0)),
            word_count=int(payload.get("word_count", 0)),
            scanned_pages=list(payload.get("scanned_pages") or []),
            warnings=list(payload.get("warnings") or []),
            images_truncated=bool(payload.get("images_truncated")),
        )
    finally:
        cleanup_paths(resolved)
