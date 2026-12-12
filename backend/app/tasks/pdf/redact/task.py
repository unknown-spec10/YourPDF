"""Parent-side orchestration for PII detection and redaction.

No PyMuPDF or engine import: parsing, encryption, page caps and redaction happen in the
spawned worker.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

from app.config import settings
from app.tasks.common import FileArtifact, cleanup_paths, output_filename as output_name, resolve_path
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


class RedactionResult:
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        warnings: list[str] | None = None,
        signatures_invalidated: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data = data
        self.artifact = artifact
        self.download_name = download_name or (artifact.download_name if artifact else "")
        self.warnings = list(warnings) if warnings is not None else []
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
    run = None
    keep_run = False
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
        download_name = output_name(
            "redacted", original_filename, extension=".pdf"
        )
        warnings = list(run.payload.get("warnings") or [])
        signatures_invalidated = bool(run.payload.get("signatures_invalidated"))

        file_paths = getattr(run, "file_paths", None)
        pdf_path = file_paths.get("pdf") if file_paths else None
        if pdf_path is not None:
            work_dir = getattr(run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            keep_run = True
            return RedactionResult(
                artifact=FileArtifact(
                    path=str(pdf_path),
                    download_name=download_name,
                    cleanup_paths=cleanup,
                ),
                download_name=download_name,
                warnings=warnings,
                signatures_invalidated=signatures_invalidated,
            )

        pdf = run.files.get("pdf")
        if not pdf:
            raise RuntimeError("The redaction worker returned no PDF.")
        return RedactionResult(
            data=pdf,
            download_name=download_name,
            warnings=warnings,
            signatures_invalidated=signatures_invalidated,
        )
    finally:
        cleanup_paths(resolved)
        if run is not None and not keep_run and hasattr(run, "cleanup"):
            run.cleanup()
