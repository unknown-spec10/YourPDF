"""Parent-side scan cleanup orchestration.

The router/OCR task calls this module; it never imports PyMuPDF, NumPy or OpenCV. The child
worker owns the engine and returns one finished PDF plus page metrics.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from app.config import settings
from app.tasks.common import cleanup_paths, resolve_path
from app.tasks.pdf.enhance_scan.spec import (
    ENHANCE_TIME_BUDGET_SEC,
    MAX_ENHANCE_PIXELS,
    MAX_SCANNED_PAGES,
    EnhanceOptions,
)
from app.workers.runner import run_json_worker


@dataclass(frozen=True)
class EnhanceScanResult:
    data: bytes
    mode: str
    pages_processed: int
    pages_skipped_digital: int
    max_deskew_deg: float
    signatures_invalidated: bool


def enhance_scan_task(
    file_path: str,
    *,
    options: EnhanceOptions,
    keep_input: bool = False,
    time_budget_sec: int = ENHANCE_TIME_BUDGET_SEC,
) -> EnhanceScanResult:
    """Run the cleanup worker and return the enhanced PDF bytes.

    ``keep_input`` is used by the OCR wrapper, which still owns the original upload and deletes
    it after OCR; direct callers can leave it false.
    """
    resolved = resolve_path(file_path)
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
        data = run.files.get("file")
        if not data:
            raise RuntimeError("The scan cleanup worker returned no PDF.")
        payload = run.payload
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


__all__ = ["EnhanceScanResult", "enhance_scan_task"]
