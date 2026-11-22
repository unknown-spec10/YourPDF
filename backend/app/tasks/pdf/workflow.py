"""Custom PDF workflows: the parent side.

The parent never runs a PDF task itself — the chain lives in ``workflow_engine`` and runs in
``workflow_worker``, so the whole chain shares one killable timeout (504) and the runner cleans
its temp root even when a native tool ignores termination. This module only spawns the worker
and names the result.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

from app.config import settings
from app.tasks.common import cleanup_paths, resolve_path
from app.tasks.common import output_filename as output_name
from app.tasks.pdf.encrypted import EncryptedPdf
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class WorkflowResult:
    data: bytes
    download_name: str


def workflow_task(
    file_paths: list[str],
    *,
    steps: list[dict],
    original_filename: str | None = None,
) -> WorkflowResult:
    resolved = [resolve_path(path) for path in file_paths]
    try:
        run = run_json_worker(
            "app.workers.workflow_worker",
            {
                "version": 1,
                "input_paths": resolved,
                "steps": steps,
            },
            timeout_sec=settings.workflow_timeout_sec or settings.heavy_task_timeout_sec,
        )
        pdf = run.files.get("pdf")
        if not pdf:
            raise RuntimeError("The workflow worker returned no PDF.")
        return WorkflowResult(
            data=pdf,
            download_name=output_name("workflow", original_filename, extension=".pdf"),
        )
    finally:
        cleanup_paths(*resolved)


__all__ = ["EncryptedPdf", "WorkflowResult", "workflow_task"]
