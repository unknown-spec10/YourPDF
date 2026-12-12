"""Parent-side orchestration for Markdown/HTML → PDF.

No WeasyPrint or render import: the native HTML/CSS stack runs in the spawned worker so a
malformed document cannot take down the request process and a timeout can kill the tree.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.config import settings
from app.tasks.common import FileArtifact, output_filename as output_name
from app.workers.runner import run_json_worker


class WebToPdfResult:
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data = data
        self.artifact = artifact
        self.download_name = download_name or (artifact.download_name if artifact else "")

    @property
    def output(self) -> FileArtifact | bytes:
        if self.artifact is not None:
            return self.artifact
        return self._data if self._data is not None else b""

    @property
    def data(self) -> bytes:
        if self._data is not None:
            return self._data
        if self.artifact is not None:
            return self.artifact.read_bytes()
        return b""


def _run(
    mode: str,
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    allow_remote_images: bool,
    original_filename: str | None,
) -> WebToPdfResult:
    run = None
    keep_run = False
    try:
        run = run_json_worker(
            "app.workers.html_pdf_worker",
            {
                "version": 1,
                "mode": mode,
                "content": content,
                "page_size": page_size,
                "orientation": orientation,
                "margins": margins,
                "preset": preset,
                "allow_remote_images": allow_remote_images,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
        )
        download_name = output_name(
            "converted", original_filename, extension=".pdf"
        )
        file_paths = getattr(run, "file_paths", None)
        pdf_path = file_paths.get("pdf") if file_paths else None
        if pdf_path is not None:
            work_dir = getattr(run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            keep_run = True
            return WebToPdfResult(
                artifact=FileArtifact(
                    path=str(pdf_path),
                    download_name=download_name,
                    cleanup_paths=cleanup,
                ),
                download_name=download_name,
            )

        pdf = run.files.get("pdf")
        if not pdf:
            raise RuntimeError("The HTML/PDF worker returned no PDF.")
        return WebToPdfResult(
            data=pdf,
            download_name=download_name,
        )
    finally:
        if run is not None and not keep_run and hasattr(run, "cleanup"):
            run.cleanup()


def markdown_to_pdf_task(
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    allow_remote_images: bool,
    original_filename: str | None = None,
) -> WebToPdfResult:
    return _run(
        "markdown",
        content,
        page_size=page_size,
        orientation=orientation,
        margins=margins,
        preset=preset,
        allow_remote_images=allow_remote_images,
        original_filename=original_filename,
    )


def html_to_pdf_task(
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    allow_remote_images: bool,
    original_filename: str | None = None,
) -> WebToPdfResult:
    return _run(
        "html",
        content,
        page_size=page_size,
        orientation=orientation,
        margins=margins,
        preset="github",
        allow_remote_images=allow_remote_images,
        original_filename=original_filename,
    )
