"""Staged PDF repair: lossless pikepdf rebuild with Ghostscript deep-rebuild fallback."""

from __future__ import annotations

import logging
import os
import subprocess
import uuid
from dataclasses import dataclass

from app import notices
from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature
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

logger = logging.getLogger(__name__)

ENCRYPTED_REPAIR_DETAIL = (
    "This PDF is password-protected. Remove the password with the Unlock tool, then repair it."
)
UNRECOVERABLE_REPAIR_DETAIL = (
    "This PDF is too damaged to repair. No readable pages could be recovered."
)


@dataclass(frozen=True)
class RepairResult:
    output: FileArtifact
    download_name: str
    stage: str
    page_count: int
    notice_code: str | None = None
    signatures_invalidated: bool = False


def _verify_repaired_pdf(output_path: str) -> int:
    """Verify the repaired PDF is readable by pypdf, has >=1 page, and fits MAX_SOURCE_PAGES."""
    from pypdf import PdfReader

    if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        raise ValueError("Repaired output is missing or empty.")

    reader = PdfReader(output_path)
    if reader.is_encrypted:
        raise InvalidRequest(
            ENCRYPTED_REPAIR_DETAIL,
            status_code=422,
            code="ENCRYPTED_PDF",
        )

    page_count = len(reader.pages)
    if page_count < 1:
        raise ValueError("Repaired PDF has no readable pages.")

    validate_source_pages(page_count)

    # Touch the first page object/mediabox to ensure the page tree is actually readable.
    _ = reader.pages[0].mediabox
    return page_count


def _check_not_encrypted(src_path: str) -> None:
    """Refuse password-protected PDFs before attempting deep rebuild."""
    import pikepdf

    try:
        with pikepdf.open(src_path) as pdf:
            if pdf.is_encrypted:
                raise InvalidRequest(
                    ENCRYPTED_REPAIR_DETAIL,
                    status_code=422,
                    code="ENCRYPTED_PDF",
                )
    except pikepdf.PasswordError:
        raise InvalidRequest(
            ENCRYPTED_REPAIR_DETAIL,
            status_code=422,
            code="ENCRYPTED_PDF",
        )
    except DomainError:
        raise
    except Exception:
        # Other parse errors are expected for damaged PDFs and will be handled by Stage 2.
        return


def _repair_stage1_pikepdf(src_path: str, output_path: str) -> int:
    """Stage 1: rebuild cross-reference tables and trailers in-process via pikepdf (libqpdf)."""
    import pikepdf

    try:
        with pikepdf.open(src_path) as pdf:
            if pdf.is_encrypted:
                raise InvalidRequest(
                    ENCRYPTED_REPAIR_DETAIL,
                    status_code=422,
                    code="ENCRYPTED_PDF",
                )
            pdf.save(output_path)
    except pikepdf.PasswordError:
        raise InvalidRequest(
            ENCRYPTED_REPAIR_DETAIL,
            status_code=422,
            code="ENCRYPTED_PDF",
        )

    return _verify_repaired_pdf(output_path)


def _repair_stage2_ghostscript(src_path: str, output_path: str) -> int:
    """Stage 2: deep page reconstruction via Ghostscript pdfwrite."""
    gs = _resolve_ghostscript_binary()
    cmd = [
        gs,
        "-q",
        "-dNOPAUSE",
        "-dBATCH",
        "-dSAFER",
        "-sDEVICE=pdfwrite",
        f"-sOutputFile={output_path}",
        src_path,
    ]
    try:
        completed = run_tool(cmd, timeout=SUBPROCESS_TIMEOUT, check=False)
    except subprocess.TimeoutExpired:
        logger.warning("Ghostscript repair timed out for %s", src_path)
        raise InvalidRequest(SUBPROCESS_TIMEOUT_MESSAGE)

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

    return _verify_repaired_pdf(output_path)


def repair_pdf_task(
    file_path: str,
    mode: str = "auto",
    original_filename: str | None = None,
) -> RepairResult:
    """Repair a damaged PDF using Stage 1 (pikepdf) and Stage 2 (Ghostscript) fallback."""
    src_path = resolve_path(file_path)
    output_dir = ensure_tmp_dir()
    stage1_path = os.path.join(output_dir, f"repaired_s1_{uuid.uuid4()}.pdf")
    stage2_path = os.path.join(output_dir, f"repaired_s2_{uuid.uuid4()}.pdf")
    temp_paths = [src_path, stage1_path, stage2_path]
    keep_path: str | None = None

    try:
        mode_norm = (mode or "auto").strip().lower()
        if mode_norm not in {"auto", "deep"}:
            raise InvalidRequest("Repair mode must be 'auto' or 'deep'.")

        signatures_invalidated = has_digital_signature(src_path)
        download_name = output_filename("repaired", original_filename, extension=".pdf")

        if mode_norm == "auto":
            try:
                page_count = _repair_stage1_pikepdf(src_path, stage1_path)
                keep_path = stage1_path
                notice_code = notices.SIGNATURES_INVALIDATED if signatures_invalidated else None
                return RepairResult(
                    output=FileArtifact(path=stage1_path, download_name=download_name),
                    download_name=download_name,
                    stage="pikepdf",
                    page_count=page_count,
                    notice_code=notice_code,
                    signatures_invalidated=signatures_invalidated,
                )
            except DomainError:
                raise
            except Exception:
                logger.info(
                    "Stage 1 pikepdf repair failed for %s; falling back to Ghostscript",
                    src_path,
                )
        else:
            _check_not_encrypted(src_path)

        try:
            page_count = _repair_stage2_ghostscript(src_path, stage2_path)
        except DomainError:
            raise
        except Exception:
            logger.info("Stage 2 Ghostscript repair could not recover %s", src_path)
            raise InvalidRequest(UNRECOVERABLE_REPAIR_DETAIL, status_code=422)

        keep_path = stage2_path
        notice_code = (
            notices.REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED
            if signatures_invalidated
            else notices.REPAIR_DEEP_REBUILD
        )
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
