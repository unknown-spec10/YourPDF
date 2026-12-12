"""Parent-side orchestration for PDF → Markdown.

The parent never parses the PDF: encryption, page parsing and the source-page cap happen in
the PyMuPDF worker. That keeps this task importable without loading a second PDF stack and
avoids double-parsing a 30 MB upload with pypdf first.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

from app.config import settings
from app.tasks.common import FileArtifact, cleanup_paths, output_filename as output_name, resolve_path
from app.workers.runner import run_json_worker


class PdfToMarkdownResult:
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
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data = data
        self.artifact = artifact
        self.download_name = download_name or (artifact.download_name if artifact else "")
        self.content_type = content_type
        self.markdown = markdown
        self.page_count = page_count
        self.word_count = word_count
        self.scanned_pages = list(scanned_pages) if scanned_pages is not None else []
        self.warnings = list(warnings) if warnings is not None else []
        self.images_truncated = images_truncated

    @property
    def output(self) -> FileArtifact | bytes | str:
        if self.artifact is not None:
            return self.artifact
        return self._data if self._data is not None else b""

    @property
    def data(self) -> bytes | str:
        if self._data is not None:
            return self._data
        if self.artifact is not None:
            return self.artifact.read_bytes()
        return b""


def pdf_to_markdown_task(
    file_path: str,
    *,
    pages: str = "all",
    include_images: bool = False,
    page_separators: bool = True,
    original_filename: str | None = None,
) -> PdfToMarkdownResult:
    resolved = resolve_path(file_path)
    run = None
    keep_run = False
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
        file_paths = getattr(run, "file_paths", None)
        zip_path = file_paths.get("zip") if file_paths else None
        if zip_path is not None:
            download_name = output_name(
                "markdown", original_filename, extension=".zip"
            )
            work_dir = getattr(run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            keep_run = True
            return PdfToMarkdownResult(
                artifact=FileArtifact(
                    path=str(zip_path),
                    download_name=download_name,
                    cleanup_paths=cleanup,
                ),
                download_name=download_name,
                content_type="application/zip",
                markdown=None,
                page_count=int(payload.get("page_count", 0)),
                word_count=int(payload.get("word_count", 0)),
                scanned_pages=list(payload.get("scanned_pages") or []),
                warnings=list(payload.get("warnings") or []),
                images_truncated=bool(payload.get("images_truncated")),
            )

        if file_paths is None:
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

        md_path = file_paths.get("markdown") if file_paths else None
        if md_path is not None:
            markdown = md_path.read_text(encoding="utf-8", errors="replace")
        else:
            markdown_bytes = run.files.get("markdown", b"")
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
        if run is not None and not keep_run and hasattr(run, "cleanup"):
            run.cleanup()
