"""Parent-side orchestration for staged PDF repair.

No pikepdf import: stage 1 (libqpdf on adversarial input) runs in
``app.workers.pdf_repair_worker`` under the shared worker protocol/timeout; stage 2 is
Ghostscript via ``run_tool`` subprocess. This module only orchestrates, verifies page
counts for loss disclosure, and maps errors.
"""

from __future__ import annotations

import logging
import os
import subprocess
import uuid
from dataclasses import dataclass

from app import notices
from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature
from app.tasks.artifacts import run_worker_session
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename,
    resolve_path,
    run_tool,
)
from app.tasks.pdf.compress import _resolve_ghostscript_binary
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)

UNRECOVERABLE_REPAIR_DETAIL = (
    "This PDF is too damaged to repair. No readable pages could be recovered."
)

_REPAIR_WORKER = "app.workers.pdf_repair_worker"


@dataclass(frozen=True)
class RepairResult:
    output: FileArtifact
    download_name: str
    stage: str
    page_count: int
    notice_code: str | None = None
    signatures_invalidated: bool = False


def _input_page_count(path: str) -> int | None:
    """Best-effort readable page count of the damaged input (None when unreadable)."""
    try:
        from pypdf import PdfReader

        with PdfReader(path) as reader:
            return len(reader.pages)
    except Exception:
        return None


def _count_repaired_pages(output_path: str) -> int:
    """Verify a Ghostscript-rebuilt PDF the same way the worker verifies stage 1."""
    from pypdf import PdfReader

    if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        raise ValueError("Repaired output is missing or empty.")
    reader = PdfReader(output_path)
    if reader.is_encrypted:
        raise InvalidRequest(
            "This PDF is password-protected. Remove the password with the Unlock tool, "
            "then repair it.",
            status_code=422,
            code="ENCRYPTED_PDF",
        )
    page_count = len(reader.pages)
    if page_count < 1:
        raise ValueError("Repaired PDF has no readable pages.")
    validate_source_pages(page_count)
    _ = reader.pages[0].mediabox
    return page_count


def _repair_stage2_ghostscript(src_path: str, output_path: str) -> int:
    """Stage 2: deep page reconstruction via Ghostscript pdfwrite (subprocess)."""
    try:
        gs = _resolve_ghostscript_binary()
    except DomainError as e:
        raise InvalidRequest(UNRECOVERABLE_REPAIR_DETAIL, status_code=422) from e
    cmd = [
        gs,
        "-q",
        "-dNOPAUSE",
        "-dBATCH",
        "-dSAFER",
        "-sDEVICE=pdfwrite",
    ]
    if settings.max_source_pages > 0:
        cmd.append(f"-dLastPage={settings.max_source_pages + 1}")
    cmd.extend(
        [
            f"-sOutputFile={output_path}",
            src_path,
        ]
    )
    try:
        completed = run_tool(cmd, timeout=SUBPROCESS_TIMEOUT, check=False)
    except subprocess.TimeoutExpired:
        logger.warning("Ghostscript repair timed out for %s", src_path)
        raise InvalidRequest(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)

    if completed.returncode != 0:
        logger.info(
            "Ghostscript repair exited with code %s for %s (stderr omitted from HTTP response)",
            completed.returncode,
            src_path,
        )

    combined_output = f"{completed.stdout or ''}\n{completed.stderr or ''}".lower()
    if (
        "no pages will be processed" in combined_output
        or "couldn't initialise file" in combined_output
        or "couldn't initialize file" in combined_output
    ):
        raise ValueError("Ghostscript could not recover any pages from the input PDF.")

    return _count_repaired_pages(output_path)


def _run_repair_worker(request: dict):
    return run_worker_session(
        _REPAIR_WORKER,
        request,
        timeout_sec=settings.heavy_task_timeout_sec,
        worker=run_json_worker,
    )


def repair_pdf_task(
    file_path: str,
    mode: str = "auto",
    original_filename: str | None = None,
) -> RepairResult:
    """Repair a damaged PDF using Stage 1 (worker pikepdf) and Stage 2 (Ghostscript) fallback."""
    src_path = resolve_path(file_path)
    output_dir = ensure_tmp_dir()
    stage2_path = os.path.join(output_dir, f"repaired_s2_{uuid.uuid4()}.pdf")
    temp_paths = [src_path, stage2_path]
    keep_path: str | None = None

    try:
        mode_norm = (mode or "auto").strip().lower()
        if mode_norm not in {"auto", "deep"}:
            raise InvalidRequest("Repair mode must be 'auto' or 'deep'.")

        signatures_invalidated = has_digital_signature(src_path)
        download_name = output_filename("repaired", original_filename, extension=".pdf")
        input_pages = _input_page_count(src_path)
        if input_pages is not None:
            validate_source_pages(input_pages)

        if mode_norm == "auto":
            try:
                with _run_repair_worker(
                    {
                        "version": 1,
                        "op": "repair",
                        "input_path": src_path,
                        "max_pages": settings.max_source_pages,
                    }
                ) as session:
                    page_count = int(session.payload.get("page_count") or 0)
                    output = session.take_artifact(
                        "pdf",
                        download_name=download_name,
                        missing_error="The repair worker returned no PDF.",
                    )
                    lost_pages = input_pages is not None and page_count < input_pages
                    if lost_pages:
                        notice_code = notices.REPAIR_PARTIAL_LOSS
                    elif signatures_invalidated:
                        notice_code = notices.SIGNATURES_INVALIDATED
                    else:
                        notice_code = None
                    return RepairResult(
                        output=output,
                        download_name=download_name,
                        stage="pikepdf",
                        page_count=page_count,
                        notice_code=notice_code,
                        signatures_invalidated=signatures_invalidated,
                    )
            except DomainError as e:
                if getattr(e, "code", None) in {"ENCRYPTED_PDF", "SOURCE_BUDGET_EXCEEDED"}:
                    raise
                logger.info(
                    "Stage 1 pikepdf repair failed for %s; falling back to Ghostscript",
                    src_path,
                )
            except Exception:
                logger.info(
                    "Stage 1 pikepdf repair failed for %s; falling back to Ghostscript",
                    src_path,
                )
        else:
            with _run_repair_worker(
                {
                    "version": 1,
                    "op": "check_encrypted",
                    "input_path": src_path,
                    "max_pages": settings.max_source_pages,
                }
            ):
                pass

        try:
            page_count = _repair_stage2_ghostscript(src_path, stage2_path)
        except DomainError:
            raise
        except Exception:
            logger.info("Stage 2 Ghostscript repair could not recover %s", src_path)
            raise InvalidRequest(UNRECOVERABLE_REPAIR_DETAIL, status_code=422)

        keep_path = stage2_path
        lost_pages = input_pages is not None and page_count < input_pages
        if lost_pages:
            notice_code = notices.REPAIR_PARTIAL_LOSS
        elif signatures_invalidated:
            notice_code = notices.REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED
        else:
            notice_code = notices.REPAIR_DEEP_REBUILD
        return RepairResult(
            output=FileArtifact(path=stage2_path, download_name=download_name),
            download_name=download_name,
            stage="ghostscript",
            page_count=page_count,
            notice_code=notice_code,
            signatures_invalidated=signatures_invalidated,
        )
    finally:
        cleanup_paths(*(p for p in temp_paths if p != keep_path))
