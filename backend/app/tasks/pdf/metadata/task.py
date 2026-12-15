"""Parent-side orchestration for PDF metadata inspection and editing/scrubbing.

No PyMuPDF or engine import: parsing, encryption checks, and mutation happen in the
spawned worker process.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass

from app.config import settings
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class MetadataInspectResult:
    num_pages: int
    pdf_version: str
    title: str
    author: str
    subject: str
    keywords: str
    creator: str
    producer: str
    creation_date: str
    mod_date: str
    custom: dict[str, str]
    has_xmp: bool
    javascript: int
    embedded_files: int
    thumbnails: int
    has_signatures: bool = False


class MetadataApplyResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        signatures_invalidated: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.signatures_invalidated = signatures_invalidated


def inspect_metadata_task(file_path: str) -> MetadataInspectResult:
    resolved = resolve_path(file_path)
    started = time.monotonic()
    try:
        with run_worker_session(
            "app.workers.pdf_metadata_worker",
            {
                "version": 1,
                "mode": "inspect",
                "input_path": resolved,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            payload = session.payload
            raw_custom = payload.get("custom")
            custom = (
                {str(k): str(v) for k, v in raw_custom.items()}
                if isinstance(raw_custom, dict)
                else {}
            )
            result = MetadataInspectResult(
                num_pages=int(payload.get("num_pages", 0)),
                pdf_version=str(payload.get("pdf_version") or "PDF"),
                title=str(payload.get("title") or ""),
                author=str(payload.get("author") or ""),
                subject=str(payload.get("subject") or ""),
                keywords=str(payload.get("keywords") or ""),
                creator=str(payload.get("creator") or ""),
                producer=str(payload.get("producer") or ""),
                creation_date=str(payload.get("creation_date") or ""),
                mod_date=str(payload.get("mod_date") or ""),
                custom=custom,
                has_xmp=bool(payload.get("has_xmp")),
                javascript=int(payload.get("javascript", 0)),
                embedded_files=int(payload.get("embedded_files", 0)),
                thumbnails=int(payload.get("thumbnails", 0)),
                has_signatures=bool(payload.get("has_signatures")),
            )
            logger.info(
                "Metadata inspect task: pages=%s custom=%s xmp=%s js=%s emb=%s thumbs=%s elapsed_ms=%s",
                result.num_pages,
                len(result.custom),
                result.has_xmp,
                result.javascript,
                result.embedded_files,
                result.thumbnails,
                int((time.monotonic() - started) * 1000),
            )
            return result
    finally:
        cleanup_paths(resolved)


def apply_metadata_task(
    file_path: str,
    *,
    mode: str,
    standard_fields: dict[str, str],
    custom_fields: dict[str, str],
    clear_xmp: bool = False,
    original_filename: str | None = None,
) -> MetadataApplyResult:
    resolved = resolve_path(file_path)
    try:
        with run_worker_session(
            "app.workers.pdf_metadata_worker",
            {
                "version": 1,
                "mode": "apply",
                "input_path": resolved,
                "apply_mode": mode,
                "standard_fields": standard_fields,
                "custom_fields": custom_fields,
                "clear_xmp": clear_xmp,
                "max_pages": settings.max_source_pages,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            operation = "scrubbed" if mode == "scrub" else "metadata"
            download_name = output_name(operation, original_filename, extension=".pdf")
            signatures_invalidated = bool(session.payload.get("signatures_invalidated"))
            output = session.take_artifact(
                "pdf",
                download_name=download_name,
                missing_error="The metadata worker returned no PDF.",
            )
            return MetadataApplyResult(
                output,
                download_name=download_name,
                signatures_invalidated=signatures_invalidated,
            )
    finally:
        cleanup_paths(resolved)
