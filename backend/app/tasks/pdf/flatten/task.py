"""Parent-side orchestration for PDF flattening.

No PyMuPDF or engine import: parsing, encryption, page caps, signature checks, and baking all run
inside ``app.workers.pdf_flatten_worker``.
"""

from __future__ import annotations

from app.config import settings
from app.errors import InvalidRequest
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.workers.runner import run_json_worker


class FlattenResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        *,
        signatures_invalidated: bool = False,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.signatures_invalidated = signatures_invalidated


def flatten_pdf_task(
    file_path: str,
    *,
    flatten_forms: bool = True,
    flatten_annotations: bool = True,
    original_filename: str | None = None,
) -> FlattenResult:
    if not flatten_forms and not flatten_annotations:
        raise InvalidRequest("Select at least one option to flatten (form fields or annotations).")

    resolved = resolve_path(file_path)
    try:
        with run_worker_session(
            "app.workers.pdf_flatten_worker",
            {
                "version": 1,
                "input_path": resolved,
                "flatten_forms": flatten_forms,
                "flatten_annotations": flatten_annotations,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            download_name = output_name("flattened", original_filename, extension=".pdf")
            signatures_invalidated = bool(session.payload.get("signatures_invalidated"))
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The flatten worker returned no PDF.",
            )
            return FlattenResult(
                output,
                download_name=download_name,
                signatures_invalidated=signatures_invalidated,
            )
    finally:
        cleanup_paths(resolved)
