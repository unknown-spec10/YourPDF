"""Parent-side orchestration for vector PDF page resizing.

No PyMuPDF or engine import: parsing, encryption, page caps, signature checks, and page
resizing all run inside ``app.workers.pdf_resize_worker``.
"""

from __future__ import annotations

import os

from app.config import settings
from app.tasks.artifacts import run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.resize.spec import validate_resize_options
from app.workers.runner import run_json_worker


def resize_pdf_task(
    file_path: str,
    *,
    paper_size: str = "a4",
    width: float | None = None,
    height: float | None = None,
    unit: str = "mm",
    orientation: str = "auto",
    scale_mode: str = "fit",
    margin: float = 0.0,
    pages: str = "all",
    original_filename: str | None = None,
) -> FileArtifact:
    """Resize selected PDF pages to target dimensions via the pooled resize worker."""
    opts = validate_resize_options(
        paper_size=paper_size,
        width=width,
        height=height,
        unit=unit,
        orientation=orientation,
        scale_mode=scale_mode,
        margin=margin,
        pages=pages,
    )

    resolved = resolve_path(file_path)
    try:
        if not os.path.exists(resolved):
            raise FileNotFoundError(f"Input file not found: {resolved}")

        with run_worker_session(
            "app.workers.pdf_resize_worker",
            {
                "version": 1,
                "input_path": resolved,
                "paper_size": opts.paper_size,
                "width": opts.width,
                "height": opts.height,
                "unit": opts.unit,
                "orientation": opts.orientation,
                "scale_mode": opts.scale_mode,
                "margin": opts.margin,
                "pages": opts.pages,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            download_name = output_name("resized", original_filename, extension=".pdf")
            signatures_invalidated = bool(session.payload.get("signatures_invalidated"))
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The resize worker returned no PDF.",
            )
            if isinstance(output, FileArtifact):
                return FileArtifact(
                    path=output.path,
                    download_name=output.download_name,
                    cleanup_paths=output.cleanup_paths,
                    metadata={"signatures_invalidated": signatures_invalidated},
                )
            raise RuntimeError("The resize worker returned no PDF file artifact.")
    finally:
        cleanup_paths(resolved)
