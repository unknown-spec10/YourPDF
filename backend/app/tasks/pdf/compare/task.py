"""Parent-side orchestration for PDF comparison.

No PyMuPDF, NumPy or engine import: both documents are opened, checked and rendered in the
spawned worker. This module only prepares the request and maps the worker's result.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.config import settings
from app.tasks.common import FileArtifact, cleanup_paths, output_filename, resolve_path
from app.workers.runner import run_json_worker


@dataclass(frozen=True)
class CompareTextResult:
    body: dict
    timed_out: bool


class CompareVisualResult:
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        changed_percent: float = 0.0,
        download_name: str = "",
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data = data
        self.artifact = artifact
        self.changed_percent = changed_percent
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


def compare_text_task(
    file_a: str,
    file_b: str,
    *,
    page_offset: int = 0,
    page_limit: int = 50,
) -> CompareTextResult:
    resolved_a = resolve_path(file_a)
    resolved_b = resolve_path(file_b)
    try:
        run = run_json_worker(
            "app.workers.pdf_compare_worker",
            {
                "version": 1,
                "mode": "text",
                "input_path_a": resolved_a,
                "input_path_b": resolved_b,
                "page_offset": page_offset,
                "page_limit": page_limit,
                "max_pages": settings.max_source_pages,
                # Leave the runner a few seconds to write the result before its hard kill.
                "time_budget_sec": max(5, settings.heavy_task_timeout_sec - 5),
            },
            timeout_sec=settings.heavy_task_timeout_sec,
        )
        payload = dict(run.payload)
        for key in ("version", "ok", "artifacts", "error"):
            payload.pop(key, None)
        return CompareTextResult(
            body=payload,
            timed_out=bool(payload.get("timed_out")),
        )
    finally:
        cleanup_paths(resolved_a, resolved_b)


def compare_visual_task(
    file_a: str,
    file_b: str,
    *,
    page_a: int,
    page_b: int,
    original_filename: str | None = None,
) -> CompareVisualResult:
    resolved_a = resolve_path(file_a)
    resolved_b = resolve_path(file_b)
    run = None
    keep_run = False
    try:
        run = run_json_worker(
            "app.workers.pdf_compare_worker",
            {
                "version": 1,
                "mode": "visual",
                "input_path_a": resolved_a,
                "input_path_b": resolved_b,
                "page_a": page_a,
                "page_b": page_b,
                "dpi": 150,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
        )
        # Keep the documented `<operation>_<stem>` shape; the pages are part of the
        # operation name rather than a suffix appended after the extension.
        download_name = output_filename(
            f"compared_p{page_a + 1}p{page_b + 1}", original_filename, extension=".png"
        )
        changed_percent = float(run.payload.get("changed_percent", 0.0))
        file_paths = getattr(run, "file_paths", None)
        png_path = file_paths.get("png") if file_paths else None
        if png_path is not None:
            work_dir = getattr(run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            keep_run = True
            return CompareVisualResult(
                artifact=FileArtifact(
                    path=str(png_path),
                    download_name=download_name,
                    cleanup_paths=cleanup,
                ),
                changed_percent=changed_percent,
                download_name=download_name,
            )

        png = run.files.get("png")
        if not png:
            raise RuntimeError("The compare worker returned no diff image.")
        return CompareVisualResult(
            data=png,
            changed_percent=changed_percent,
            download_name=download_name,
        )
    finally:
        cleanup_paths(resolved_a, resolved_b)
        if run is not None and not keep_run and hasattr(run, "cleanup"):
            run.cleanup()
