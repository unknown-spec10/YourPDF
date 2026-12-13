"""Parent-side orchestration for PDF → Markdown.

The parent never parses the PDF: encryption, page parsing and the source-page cap happen in
the PyMuPDF worker. That keeps this task importable without loading a second PDF stack and
avoids double-parsing a 30 MB upload with pypdf first.
"""

from __future__ import annotations

from typing import Literal

from app.config import settings
from app.limits import MAX_EXTRACTED_BYTES, MAX_EXTRACTED_IMAGES
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.workers.runner import run_json_worker


class PdfToMarkdownResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | str | FileArtifact | None = None,
        download_name: str = "",
        content_type: Literal["application/json", "application/zip"] = "application/json",
        markdown: str | None = None,
        page_count: int = 0,
        word_count: int = 0,
        scanned_pages: list[int] | None = None,
        warnings: list[str] | None = None,
        images_truncated: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.content_type = content_type
        self.markdown = markdown
        self.page_count = page_count
        self.word_count = word_count
        self.scanned_pages = list(scanned_pages) if scanned_pages is not None else []
        self.warnings = list(warnings) if warnings is not None else []
        self.images_truncated = images_truncated


def pdf_to_markdown_task(
    file_path: str,
    *,
    pages: str = "all",
    include_images: bool = False,
    page_separators: bool = True,
    original_filename: str | None = None,
    max_bytes: int = MAX_EXTRACTED_BYTES,
) -> PdfToMarkdownResult:
    resolved = resolve_path(file_path)
    try:
        with run_worker_session(
            "app.workers.pdf_markdown_worker",
            {
                "version": 1,
                "input_path": resolved,
                "pages": pages or "all",
                "include_images": include_images,
                "page_separators": page_separators,
                "max_pages": settings.max_source_pages,
                "max_images": MAX_EXTRACTED_IMAGES,
                "max_bytes": max_bytes,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            payload = session.payload
            common_meta = {
                "page_count": int(payload.get("page_count", 0)),
                "word_count": int(payload.get("word_count", 0)),
                "scanned_pages": list(payload.get("scanned_pages") or []),
                "warnings": list(payload.get("warnings") or []),
                "images_truncated": bool(payload.get("images_truncated")),
            }

            zip_download_name = output_name("markdown", original_filename, extension=".zip")
            zip_output = session.take_artifact("zip", download_name=zip_download_name)
            if zip_output is not None:
                return PdfToMarkdownResult(
                    zip_output,
                    download_name=zip_download_name,
                    content_type="application/zip",
                    markdown=None,
                    **common_meta,
                )

            markdown = session.read_text("markdown")
            markdown = markdown.replace("\r\n", "\n").replace("\r", "\n")
            return PdfToMarkdownResult(
                data=markdown,
                download_name=output_name("markdown", original_filename, extension=".md"),
                content_type="application/json",
                markdown=markdown,
                **common_meta,
            )
    finally:
        cleanup_paths(resolved)
