"""Parent-side orchestration for N-up PDF imposition.

No PyMuPDF or engine import: parsing, encryption, page caps, signature checks, and sheet
imposition all run inside ``app.workers.pdf_nup_worker``.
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
from app.tasks.pdf.nup.spec import validate_nup_options
from app.workers.runner import run_json_worker


def nup_pdf_task(
    file_path: str,
    *,
    pages_per_sheet: int = 4,
    paper_size: str = "a4",
    orientation: str = "auto",
    order: str = "ltr",
    margin: float = 18.0,
    spacing: float = 12.0,
    border: bool = False,
    border_color: str = "gray",
    pages: str = "all",
    original_filename: str | None = None,
) -> FileArtifact:
    """Compose multiple PDF pages onto each output sheet via the pooled N-up worker."""
    opts = validate_nup_options(
        pages_per_sheet=pages_per_sheet,
        paper_size=paper_size,
        orientation=orientation,
        order=order,
        margin=margin,
        spacing=spacing,
        border=border,
        border_color=border_color,
        pages=pages,
    )

    resolved = resolve_path(file_path)
    try:
        if not os.path.exists(resolved):
            raise FileNotFoundError(f"Input file not found: {resolved}")

        with run_worker_session(
            "app.workers.pdf_nup_worker",
            {
                "version": 1,
                "input_path": resolved,
                "pages_per_sheet": opts.pages_per_sheet,
                "paper_size": opts.paper_size,
                "orientation": opts.orientation,
                "order": opts.order,
                "margin": opts.margin,
                "spacing": opts.spacing,
                "border": opts.border,
                "border_color": opts.border_color,
                "pages": opts.pages,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            download_name = output_name("nup", original_filename, extension=".pdf")
            signatures_invalidated = bool(session.payload.get("signatures_invalidated"))
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The N-up worker returned no PDF.",
            )
            if isinstance(output, FileArtifact):
                return FileArtifact(
                    path=output.path,
                    download_name=output.download_name,
                    cleanup_paths=output.cleanup_paths,
                    metadata={"signatures_invalidated": signatures_invalidated},
                )
            raise RuntimeError("The N-up worker returned no PDF file artifact.")
    finally:
        cleanup_paths(resolved)
