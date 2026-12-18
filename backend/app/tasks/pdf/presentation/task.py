"""Parent-side orchestration for PDF to PowerPoint (.pptx) conversion.

No PyMuPDF or python-pptx imports: embedded image validation, extraction,
and PPTX assembly all run inside ``app.workers.pdf_pptx_worker``.
"""

from __future__ import annotations

import os
import uuid

from pypdf import PdfWriter

from app import notices
from app.config import settings
from app.errors import InvalidRequest
from app.limits import (
    MAX_EXTRACTED_BYTES,
    MAX_EXTRACTED_IMAGES,
    validate_render_budget,
    validate_source_pages,
)
from app.tasks.artifacts import run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.inline_ocr import (
    InlineOcrResultBase,
    run_inline_ocr,
    validate_doc_ocr_options,
)
from app.tasks.pdf.pages_spec import parse_page_selection
from app.tasks.pdf.text import (
    _pdf_text_layout_with_scanned_pages,
    validate_pdf_embedded_images,
)
from app.workers.runner import run_json_worker

_VALID_MODES = frozenset({"editable", "images"})
_PDF_PPTX_WORKER = "app.workers.pdf_pptx_worker"


class PdfToPptxResult(InlineOcrResultBase):
    """Result wrapper for PDF-to-PowerPoint conversion carrying OCR and notice metadata."""

    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        *,
        artifact: FileArtifact | None = None,
        notice_code: str | None = None,
        notice_message: str | None = None,
        ocr_applied: bool = False,
        cleanup_applied: bool = False,
        enhance_mode: str | None = None,
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        cleanup_skipped: bool = False,
    ) -> None:
        super().__init__(
            data=data,
            download_name=download_name,
            artifact=artifact,
            ocr_applied=ocr_applied,
            cleanup_applied=cleanup_applied,
            enhance_mode=enhance_mode,
            pages_processed=pages_processed,
            pages_skipped_digital=pages_skipped_digital,
            max_deskew_deg=max_deskew_deg,
            signatures_invalidated=signatures_invalidated,
            cleanup_skipped=cleanup_skipped,
        )
        self.notice_code = notice_code
        self.notice_message = notice_message

    @property
    def path(self) -> str:
        assert self.artifact is not None
        return self.artifact.path

    @property
    def metadata(self) -> dict[str, str]:
        return self.artifact.metadata if self.artifact is not None else {}


def pdf_to_pptx_task(
    file_path: str,
    *,
    original_filename: str | None = None,
    pages: str = "all",
    mode: str = "editable",
    preprocess: bool = True,
    language: str = "eng",
    ocr_mode: str = "auto",
    max_images: int = MAX_EXTRACTED_IMAGES,
    max_bytes: int = MAX_EXTRACTED_BYTES,
) -> PdfToPptxResult:
    """Convert a PDF document into a PowerPoint (.pptx) presentation.

    ``mode="editable"`` recreates text blocks as editable PowerPoint text boxes and places
    embedded images at their original coordinates (running inline OCR on scanned pages when
    enabled, or falling back to a slide image on pages with no extractable text or images).
    ``mode="images"`` renders each PDF page as a full-slide image and skips OCR.
    """
    resolved_mode = (mode or "editable").strip().lower()
    if resolved_mode not in _VALID_MODES:
        raise InvalidRequest("Invalid conversion mode. Choose editable or images.")

    validated_ocr_mode, validated_language = validate_doc_ocr_options(
        preprocess, ocr_mode, language
    )
    if resolved_mode == "editable":
        resolved_ocr_mode = validated_ocr_mode
        resolved_language = validated_language
    else:
        preprocess = False
        resolved_ocr_mode = "off"
        resolved_language = "eng"

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    output_dir = os.path.dirname(resolved_path)
    subset_path: str | None = None

    try:
        reader = require_pypdf_unlocked(
            resolved_path,
            "This PDF is password-protected. Unlock it first, then convert it to PowerPoint.",
        )
        page_count = len(reader.pages)
        if page_count == 0:
            raise InvalidRequest("This PDF has no pages to convert.")
        if (pages or "all").strip().lower() == "all":
            validate_source_pages(page_count)
        selected_indices = sorted(set(parse_page_selection(pages, page_count)))
        validate_source_pages(len(selected_indices))
        if resolved_mode == "images":
            validate_render_budget(len(selected_indices), unit="slides")

        if selected_indices == list(range(page_count)):
            selected_path = resolved_path
        else:
            subset_path = os.path.join(output_dir, f"subset_{uuid.uuid4()}.pdf")
            subset_writer = PdfWriter()
            for idx in selected_indices:
                subset_writer.add_page(reader.pages[idx])
            with open(subset_path, "wb") as subset_file:
                subset_writer.write(subset_file)
            selected_path = subset_path

        layout: str | None = None
        scanned_local_indices: list[int] = []
        should_run_ocr = False
        if resolved_mode == "editable":
            if resolved_ocr_mode == "always":
                validate_pdf_embedded_images(selected_path)
                validate_render_budget(len(selected_indices), unit="slides")
                should_run_ocr = True
            elif resolved_ocr_mode == "auto":
                layout, scanned_local_indices = _pdf_text_layout_with_scanned_pages(
                    selected_path,
                    validate_images=True,
                )
                should_run_ocr = layout in ("scan", "mixed")
                if should_run_ocr:
                    validate_render_budget(len(scanned_local_indices), unit="slides")

        with run_inline_ocr(
            selected_path,
            output_dir,
            should_run=should_run_ocr,
            ocr_mode=resolved_ocr_mode,
            preprocess=preprocess,
            language=resolved_language,
        ) as ocr:
            ocr_pages: list[int] | None = None
            if ocr.ocr_applied and resolved_ocr_mode == "auto":
                ocr_pages = scanned_local_indices

            with run_worker_session(
                _PDF_PPTX_WORKER,
                {
                    "version": 1,
                    "input_path": ocr.source_path,
                    "mode": resolved_mode,
                    "ocr_applied": ocr.ocr_applied,
                    "ocr_pages": ocr_pages,
                    "max_source_pages": settings.max_source_pages,
                    "max_render_pages": settings.max_render_pages,
                    "max_images": max_images,
                    "max_bytes": max_bytes,
                },
                timeout_sec=settings.heavy_task_timeout_sec,
                prefix="pdf_pptx_",
                worker=run_json_worker,
            ) as session:
                download_name = output_name("converted", original_filename, extension=".pptx")
                output = session.take_artifact(
                    "pptx",
                    download_name=download_name,
                    missing_error="The PDF to PPTX worker returned no presentation.",
                )
                if not isinstance(output, FileArtifact):
                    raise RuntimeError("The PDF to PPTX worker returned an invalid presentation.")

                worker_notice_code = session.payload.get("notice_code")
                notice_code: str | None = str(worker_notice_code) if worker_notice_code else None
                notice_message: str | None = None

                if notice_code is None and ocr.ocr_applied:
                    notice_code = notices.OCR_APPLIED
                    if resolved_ocr_mode == "always":
                        notice_message = (
                            "OCR was forced on all pages before converting to PowerPoint."
                        )
                    elif layout == "mixed":
                        notice_message = (
                            "Some pages had no text layer, so we ran OCR on them automatically "
                            "while keeping digital pages intact."
                        )
                    else:
                        notice_message = (
                            "This PDF had no text layer, so we ran OCR automatically before "
                            "converting to PowerPoint."
                        )

                if worker_notice_code:
                    output = FileArtifact(
                        path=output.path,
                        download_name=output.download_name,
                        cleanup_paths=output.cleanup_paths,
                        metadata={**output.metadata, "notice_code": str(worker_notice_code)},
                    )

                return PdfToPptxResult(
                    output,
                    download_name=download_name,
                    notice_code=notice_code,
                    notice_message=notice_message,
                    **ocr.telemetry_kwargs(),
                )
    finally:
        cleanup_paths(resolved_path, subset_path)
