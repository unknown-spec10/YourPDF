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
from app.tasks.common import FileArtifact, cleanup_paths, resolve_path
from app.tasks.common import output_filename as output_name
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.enhance_scan.spec import ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


class WorkflowResult:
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


def workflow_task(
    file_paths: list[str],
    *,
    steps: list[dict],
    original_filename: str | None = None,
) -> WorkflowResult:
    resolved = [resolve_path(path) for path in file_paths]
    timeout = settings.workflow_timeout_sec or settings.heavy_task_timeout_sec
    # Scan cleanup plus OCR is two passes over the document. The default 60-second chain
    # deadline is too tight; Cloud Run's own request timeout is 900 seconds.
    if any(
        step.get("tool") == "ocr"
        and bool((step.get("options") or {}).get("preprocess"))
        for step in steps
        if isinstance(step, dict)
    ):
        timeout = max(timeout, ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC)
    run = None
    keep_run = False
    try:
        run = run_json_worker(
            "app.workers.workflow_worker",
            {
                "version": 1,
                "input_paths": resolved,
                "steps": steps,
            },
            timeout_sec=timeout,
        )
        download_name = output_name("workflow", original_filename, extension=".pdf")
        run_paths = getattr(run, "file_paths", None)
        pdf_path = run_paths.get("pdf") if run_paths else None
        if pdf_path is not None:
            work_dir = getattr(run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            keep_run = True
            return WorkflowResult(
                artifact=FileArtifact(
                    path=str(pdf_path),
                    download_name=download_name,
                    cleanup_paths=cleanup,
                ),
                download_name=download_name,
            )

        pdf = run.files.get("pdf")
        if not pdf:
            raise RuntimeError("The workflow worker returned no PDF.")
        return WorkflowResult(
            data=pdf,
            download_name=download_name,
        )
    finally:
        cleanup_paths(*resolved)
        if run is not None and not keep_run and hasattr(run, "cleanup"):
            run.cleanup()


__all__ = ["EncryptedPdf", "WorkflowResult", "workflow_task"]
