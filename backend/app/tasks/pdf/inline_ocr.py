"""Shared inline OCR validation, scan-cleanup pipeline, and telemetry base class."""

from __future__ import annotations

import logging
import os
import subprocess
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import TypedDict

from pypdf import PdfReader

from app.errors import DomainError, InvalidRequest
from app.limits import validate_render_budget
from app.tasks.artifacts import ArtifactResultBase
from app.tasks.common import SUBPROCESS_TIMEOUT, FileArtifact, cleanup_paths, write_bytes
from app.tasks.pdf import ocr as ocr_tasks
from app.tasks.pdf.ocr_languages import validate_doc_ocr_preprocess, validate_ocr_language

logger = logging.getLogger(__name__)

DOC_OCR_MODES: frozenset[str] = frozenset({"auto", "always", "off"})


def validate_doc_ocr_options(
    preprocess: bool,
    ocr_mode: str | None,
    language: str | None = "eng",
) -> tuple[str, str]:
    """Normalize and validate document-converter OCR options; return ``(ocr_mode, language)``."""
    resolved_ocr_mode = (ocr_mode or "").strip().lower() or "auto"
    if resolved_ocr_mode not in DOC_OCR_MODES:
        raise InvalidRequest("Invalid OCR mode. Choose auto, always, or off.")
    validate_doc_ocr_preprocess(preprocess, resolved_ocr_mode)
    # Language is meaningless with OCR off: don't 400 a request that never reads it.
    resolved_language = validate_ocr_language(language) if resolved_ocr_mode != "off" else "eng"
    return resolved_ocr_mode, resolved_language


class InlineOcrTelemetryKwargs(TypedDict, total=False):
    """Typed keyword arguments forwarded from converter result subclasses to InlineOcrResultBase."""

    ocr_applied: bool
    cleanup_applied: bool
    enhance_mode: str | None
    pages_processed: int
    pages_skipped_digital: int
    max_deskew_deg: float
    signatures_invalidated: bool
    cleanup_skipped: bool


class InlineOcrResultBase(ArtifactResultBase):
    """Base result class owning shared inline OCR and scan-cleanup telemetry attributes."""

    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        *,
        artifact: FileArtifact | None = None,
        ocr_applied: bool = False,
        cleanup_applied: bool = False,
        enhance_mode: str | None = None,
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        cleanup_skipped: bool = False,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.ocr_applied = ocr_applied
        self.cleanup_applied = cleanup_applied
        self.enhance_mode = enhance_mode
        self.pages_processed = pages_processed
        self.pages_skipped_digital = pages_skipped_digital
        self.max_deskew_deg = max_deskew_deg
        self.signatures_invalidated = signatures_invalidated
        self.cleanup_skipped = cleanup_skipped


@dataclass
class InlineOcrOutcome:
    """Outcome yielded by :func:`run_inline_ocr` with the PDF path to convert and telemetry."""

    source_path: str
    ocr_applied: bool = False
    cleanup_applied: bool = False
    enhance_mode: str | None = None
    pages_processed: int = 0
    pages_skipped_digital: int = 0
    max_deskew_deg: float = 0.0
    signatures_invalidated: bool = False
    cleanup_skipped: bool = False

    def telemetry_kwargs(self) -> InlineOcrTelemetryKwargs:
        return {
            "ocr_applied": self.ocr_applied,
            "cleanup_applied": self.cleanup_applied,
            "enhance_mode": self.enhance_mode,
            "pages_processed": self.pages_processed,
            "pages_skipped_digital": self.pages_skipped_digital,
            "max_deskew_deg": self.max_deskew_deg,
            "signatures_invalidated": self.signatures_invalidated,
            "cleanup_skipped": self.cleanup_skipped,
        }


@contextmanager
def run_inline_ocr(
    input_path: str,
    work_dir: str,
    *,
    should_run: bool,
    ocr_mode: str,
    preprocess: bool,
    language: str,
    page_count: int | None = None,
    budget_unit: str = "pages",
) -> Iterator[InlineOcrOutcome]:
    """Run best-effort scan cleanup + OCRmyPDF when ``should_run`` is true and clean up on exit."""
    if not should_run:
        yield InlineOcrOutcome(source_path=input_path)
        return

    if page_count is not None:
        resolved_page_count = page_count
    else:
        with PdfReader(input_path) as reader:
            resolved_page_count = len(reader.pages)
    validate_render_budget(resolved_page_count, unit=budget_unit)

    ocr_path: str | None = None
    enhanced_path: str | None = None
    enhanced_artifact = None
    outcome = InlineOcrOutcome(source_path=input_path)

    try:
        ocr_path = os.path.join(work_dir, f"ocr_{uuid.uuid4()}.pdf")
        ocr_source = input_path
        if preprocess:
            from app.tasks.pdf.enhance_scan.spec import default_ocr_options
            from app.tasks.pdf.enhance_scan.task import enhance_scan_task

            try:
                cleaned = enhance_scan_task(
                    input_path, options=default_ocr_options(), keep_input=True
                )
            except (DomainError, RuntimeError):
                logger.warning("Scan cleanup skipped for %s", input_path)
                outcome.cleanup_skipped = True
            else:
                enhanced_artifact = getattr(cleaned, "artifact", None)
                if enhanced_artifact is not None and os.path.exists(enhanced_artifact.path):
                    ocr_source = enhanced_artifact.path
                else:
                    enhanced_path = os.path.join(work_dir, f"enhanced_{uuid.uuid4()}.pdf")
                    write_bytes(enhanced_path, cleaned.data)
                    ocr_source = enhanced_path
                outcome.cleanup_applied = True
                outcome.enhance_mode = cleaned.mode
                outcome.pages_processed = cleaned.pages_processed
                outcome.pages_skipped_digital = cleaned.pages_skipped_digital
                outcome.max_deskew_deg = cleaned.max_deskew_deg
                outcome.signatures_invalidated = cleaned.signatures_invalidated

        ocrmypdf_mode = "force" if ocr_mode == "always" else "skip"
        try:
            ocr_tasks._run_ocrmypdf(
                ocr_source,
                ocr_path,
                language=language,
                lossless=outcome.cleanup_applied,
                ocr_mode=ocrmypdf_mode,
            )
        except FileNotFoundError as e:
            logger.error("OCR could not run for %s: %r", input_path, e)
            raise InvalidRequest(
                status_code=500,
                detail=(
                    "OCR is required to convert this scanned PDF, but the OCR tool "
                    "could not be started on this machine."
                ),
            ) from e
        except subprocess.TimeoutExpired as e:
            logger.error("OCR timed out after %s seconds", SUBPROCESS_TIMEOUT)
            raise InvalidRequest(
                status_code=504,
                detail=(
                    "OCR timed out while converting this scanned PDF. Try again, or "
                    "run it through the OCR tool first."
                ),
            ) from e

        outcome.source_path = ocr_path
        outcome.ocr_applied = True
        yield outcome
    finally:
        if enhanced_artifact is not None:
            enhanced_artifact.cleanup()
        cleanup_paths(ocr_path, enhanced_path)
