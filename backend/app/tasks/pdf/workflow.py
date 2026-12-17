"""Custom PDF workflows: the parent side.

The parent never runs a PDF task itself — the chain lives in ``workflow_engine`` and runs in
``workflow_worker``, so the whole chain shares one killable timeout (504) and the runner cleans
its temp root even when a native tool ignores termination. This module only spawns the worker
and names the result.
"""

from __future__ import annotations

import logging

from app.config import settings
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.enhance_scan.spec import ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


class WorkflowResult(ArtifactResultBase):
    pass


def workflow_task(
    file_paths: list[str],
    *,
    steps: list[dict],
    original_filename: str | None = None,
    asset_paths: dict[str, str] | None = None,
) -> WorkflowResult:
    resolved = [resolve_path(path) for path in file_paths]
    resolved_assets = {str(key): resolve_path(path) for key, path in (asset_paths or {}).items()}
    timeout = settings.workflow_timeout_sec or settings.heavy_task_timeout_sec
    # Scan cleanup plus OCR is two passes over the document. The default 60-second chain
    # deadline is too tight; Cloud Run's own request timeout is 900 seconds.
    if any(
        step.get("tool") == "ocr" and bool((step.get("options") or {}).get("preprocess"))
        for step in steps
        if isinstance(step, dict)
    ):
        timeout = max(timeout, ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC)
    try:
        payload: dict[str, object] = {
            "version": 1,
            "input_paths": resolved,
            "steps": steps,
        }
        if resolved_assets:
            payload["assets"] = resolved_assets
        with run_worker_session(
            "app.workers.workflow_worker",
            payload,
            timeout_sec=timeout,
            worker=run_json_worker,
        ) as session:
            download_name = output_name("workflow", original_filename, extension=".pdf")
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The workflow worker returned no PDF.",
            )
            return WorkflowResult(output, download_name=download_name)
    finally:
        cleanup_paths(*resolved, *resolved_assets.values())


__all__ = ["EncryptedPdf", "WorkflowResult", "workflow_task"]
