"""Parent-side orchestration for Edit PDF (AcroForm inspection and editing).

No PyMuPDF or engine import: document parsing, form inspection, annotation rendering,
and optional vector baking happen inside the isolated `pdf_edit_worker` process.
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
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class InspectFormsResult:
    page_count: int
    fields: list[dict]
    has_signatures: bool = False


class EditPdfResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        signatures_invalidated: bool = False,
        annotations_applied: int = 0,
        forms_updated: int = 0,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.signatures_invalidated = signatures_invalidated
        self.annotations_applied = annotations_applied
        self.forms_updated = forms_updated


def inspect_forms_task(file_path: str) -> InspectFormsResult:
    """Inspect AcroForm widgets in an uploaded PDF inside an isolated worker."""
    resolved = resolve_path(file_path)
    started = time.monotonic()
    try:
        with run_worker_session(
            "app.workers.pdf_edit_worker",
            {
                "version": 1,
                "mode": "inspect_forms",
                "input_path": resolved,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            payload = session.payload
            result = InspectFormsResult(
                page_count=int(payload.get("page_count", 0)),
                fields=list(payload.get("fields") or []),
                has_signatures=bool(payload.get("has_signatures")),
            )
            logger.info(
                "Edit inspect-forms task: pages=%s fields=%s elapsed_ms=%s",
                result.page_count,
                len(result.fields),
                int((time.monotonic() - started) * 1000),
            )
            return result
    finally:
        cleanup_paths(resolved)


def apply_pdf_edits_task(
    file_path: str,
    *,
    annotations: list[dict],
    form_updates: list[dict],
    asset_paths: list[str] | None = None,
    flatten_output: bool = False,
    original_filename: str | None = None,
) -> EditPdfResult:
    """Apply annotations and AcroForm field updates inside an isolated worker."""
    resolved = resolve_path(file_path)
    resolved_assets = [resolve_path(path) for path in (asset_paths or [])]
    try:
        with run_worker_session(
            "app.workers.pdf_edit_worker",
            {
                "version": 1,
                "mode": "apply",
                "input_path": resolved,
                "annotations": annotations,
                "form_updates": form_updates,
                "asset_paths": resolved_assets,
                "flatten_output": flatten_output,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            download_name = output_name("edited", original_filename, extension=".pdf")
            signatures_invalidated = bool(session.payload.get("signatures_invalidated"))
            annotations_applied = int(session.payload.get("annotations_applied", 0))
            forms_updated = int(session.payload.get("forms_updated", 0))
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The Edit PDF worker returned no PDF.",
            )
            return EditPdfResult(
                output,
                download_name=download_name,
                signatures_invalidated=signatures_invalidated,
                annotations_applied=annotations_applied,
                forms_updated=forms_updated,
            )
    finally:
        cleanup_paths(resolved, *resolved_assets)
