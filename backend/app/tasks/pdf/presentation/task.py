"""Parent-side orchestration for PDF to PowerPoint (.pptx) conversion.

No PyMuPDF or python-pptx imports: embedded image validation, extraction,
and PPTX assembly all run inside ``app.workers.pdf_pptx_worker``.
"""

from __future__ import annotations

import os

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
from app.workers.runner import run_json_worker

_VALID_MODES = frozenset({"editable", "images"})
_PDF_PPTX_WORKER = "app.workers.pdf_pptx_worker"


def pdf_to_pptx_task(
    file_path: str,
    *,
    original_filename: str | None = None,
    mode: str = "editable",
    max_images: int = MAX_EXTRACTED_IMAGES,
    max_bytes: int = MAX_EXTRACTED_BYTES,
) -> FileArtifact:
    """Convert a PDF document into a PowerPoint (.pptx) presentation.

    ``mode="editable"`` recreates text blocks as editable PowerPoint text boxes and places
    embedded images at their original coordinates (falling back to a slide image on pages
    with no extractable text or images). ``mode="images"`` renders each PDF page as a
    full-slide image.
    """
    resolved_mode = (mode or "editable").strip().lower()
    if resolved_mode not in _VALID_MODES:
        raise InvalidRequest("Invalid conversion mode. Choose editable or images.")

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    try:
        reader = require_pypdf_unlocked(
            resolved_path,
            "This PDF is password-protected. Unlock it first, then convert it to PowerPoint.",
        )
        page_count = len(reader.pages)
        validate_source_pages(page_count)
        if page_count == 0:
            raise InvalidRequest("This PDF has no pages to convert.")
        if resolved_mode == "images":
            validate_render_budget(page_count, unit="slides")

        with run_worker_session(
            _PDF_PPTX_WORKER,
            {
                "version": 1,
                "input_path": resolved_path,
                "mode": resolved_mode,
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
            notice_code = session.payload.get("notice_code")
            if notice_code:
                return FileArtifact(
                    path=output.path,
                    download_name=output.download_name,
                    cleanup_paths=output.cleanup_paths,
                    metadata={**output.metadata, "notice_code": str(notice_code)},
                )
            return output
    finally:
        cleanup_paths(resolved_path)
