"""Parent-side scan cleanup orchestration.

The router/OCR task calls this module; it never imports PyMuPDF, NumPy or OpenCV. The child
worker owns the engine and returns one finished PDF plus page metrics.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from app.config import settings
from app.tasks.common import FileArtifact, cleanup_paths, resolve_path
from app.tasks.pdf.enhance_scan.spec import (
    ENHANCE_TIME_BUDGET_SEC,
    MAX_ENHANCE_PIXELS,
    MAX_SCANNED_PAGES,
    EnhanceOptions,
)
from app.workers.runner import run_json_worker


class EnhanceScanResult:
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        mode: str = "ocr_clean",
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data = data
        self.artifact = artifact
        self.mode = mode
        self.pages_processed = pages_processed
        self.pages_skipped_digital = pages_skipped_digital
        self.max_deskew_deg = max_deskew_deg
        self.signatures_invalidated = signatures_invalidated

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

    def cleanup(self) -> None:
        if self.artifact is not None:
            self.artifact.cleanup()


def enhance_scan_task(
    file_path: str,
    *,
    options: EnhanceOptions,
    keep_input: bool = False,
    time_budget_sec: int = ENHANCE_TIME_BUDGET_SEC,
) -> EnhanceScanResult:
    """Run the cleanup worker and return a file-backed enhanced PDF result.

    ``keep_input`` is used by the OCR wrapper, which still owns the original upload and deletes
    it after OCR; direct callers can leave it false.
    """
    resolved = resolve_path(file_path)
    run = None
    keep_run = False
    try:
        request = {
            "version": 1,
            "input_path": resolved,
            "output_format": "pdf",
            "options": asdict(options),
            "time_budget_sec": time_budget_sec,
            "max_scanned_pages": MAX_SCANNED_PAGES,
            "max_page_pixels": MAX_ENHANCE_PIXELS,
        }
        run = run_json_worker(
            "app.workers.pdf_enhance_scan_worker",
            request,
            timeout_sec=settings.heavy_task_timeout_sec,
            prefix="enhance_",
        )
        payload = run.payload
        file_paths = getattr(run, "file_paths", None)
        file_artifact_path = file_paths.get("file") if file_paths else None
        if file_artifact_path is not None:
            work_dir = getattr(run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            keep_run = True
            return EnhanceScanResult(
                artifact=FileArtifact(
                    path=str(file_artifact_path),
                    download_name="enhanced.pdf",
                    cleanup_paths=cleanup,
                ),
                mode=str(payload.get("mode") or options.mode),
                pages_processed=int(payload.get("pages_processed") or 0),
                pages_skipped_digital=int(payload.get("pages_skipped_digital") or 0),
                max_deskew_deg=float(payload.get("max_deskew_deg") or 0.0),
                signatures_invalidated=bool(payload.get("signatures_invalidated")),
            )

        data = run.files.get("file")
        if not data:
            raise RuntimeError("The scan cleanup worker returned no PDF.")
        return EnhanceScanResult(
            data=data,
            mode=str(payload.get("mode") or options.mode),
            pages_processed=int(payload.get("pages_processed") or 0),
            pages_skipped_digital=int(payload.get("pages_skipped_digital") or 0),
            max_deskew_deg=float(payload.get("max_deskew_deg") or 0.0),
            signatures_invalidated=bool(payload.get("signatures_invalidated")),
        )
    finally:
        if not keep_input:
            cleanup_paths(resolved)
        if run is not None and not keep_run and hasattr(run, "cleanup"):
            run.cleanup()


__all__ = ["EnhanceScanResult", "enhance_scan_task"]
