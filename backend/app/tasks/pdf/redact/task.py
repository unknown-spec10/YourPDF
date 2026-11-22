"""Parent-side orchestration for PII detection and redaction.

No PyMuPDF or engine import: parsing, encryption, page caps and redaction happen in the
spawned worker.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

from app.config import settings
from app.tasks.common import cleanup_paths, output_filename as output_name, resolve_path
from app.workers.runner import run_json_worker
from app.tasks.pdf.redact.pii import MAX_PII_MATCHES

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PiiDetectionResult:
    page_count: int
    scanned_pages: list[int]
    matches: list[dict]
    truncated: bool
    timed_out: bool = False


@dataclass(frozen=True)
class RedactionResult:
    data: bytes
    download_name: str
    warnings: list[str] = field(default_factory=list)


def detect_pii_task(
    file_path: str,
    *,
    categories: list[str],
    custom_terms: list[str],
) -> PiiDetectionResult:
    resolved = resolve_path(file_path)
    started = time.monotonic()
    try:
        run = run_json_worker(
            "app.workers.pdf_redact_worker",
            {
                "version": 1,
                "mode": "detect",
                "input_path": resolved,
                "categories": categories,
                "custom_terms": custom_terms,
                "max_pages": settings.max_source_pages,
                "max_matches": MAX_PII_MATCHES,
                # Leave the runner a few seconds to write the result before its hard kill.
                "time_budget_sec": max(5, settings.heavy_task_timeout_sec - 5),
            },
            timeout_sec=settings.heavy_task_timeout_sec,
        )
        payload = run.payload
        result = PiiDetectionResult(
            page_count=int(payload.get("page_count", 0)),
            scanned_pages=list(payload.get("scanned_pages") or []),
            matches=list(payload.get("matches") or []),
            truncated=bool(payload.get("truncated")),
            timed_out=bool(payload.get("timed_out")),
        )
        logger.info(
            "PII detect task: pages=%s matches=%s elapsed_ms=%s timed_out=%s truncated=%s",
            result.page_count,
            len(result.matches),
            int((time.monotonic() - started) * 1000),
            result.timed_out,
            result.truncated,
        )
        return result
    finally:
        cleanup_paths(resolved)


def apply_redaction_task(
    file_path: str,
    *,
    redactions: list[dict],
    strip_metadata: bool,
    fill_color: str,
    original_filename: str | None = None,
) -> RedactionResult:
    resolved = resolve_path(file_path)
    try:
        run = run_json_worker(
            "app.workers.pdf_redact_worker",
            {
                "version": 1,
                "mode": "apply",
                "input_path": resolved,
                "redactions": redactions,
                "strip_metadata": strip_metadata,
                "fill_color": fill_color,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
        )
        pdf = run.files.get("pdf")
        if not pdf:
            raise RuntimeError("The redaction worker returned no PDF.")
        return RedactionResult(
            data=pdf,
            download_name=output_name(
                "redacted", original_filename, extension=".pdf"
            ),
            warnings=list(run.payload.get("warnings") or []),
        )
    finally:
        cleanup_paths(resolved)
