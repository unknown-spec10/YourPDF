"""Parent-side orchestration for PDF embedded image extraction.

The parent never imports PyMuPDF: decryption, page parsing, deduplication, and image decoding
all run inside ``app.workers.pdf_extract_images_worker``.
"""

from __future__ import annotations

from app.config import settings
from app.limits import MAX_EXTRACTED_BYTES, MAX_EXTRACTED_IMAGES
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.workers.runner import run_json_worker


class ExtractPdfImagesResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | str | FileArtifact | None = None,
        download_name: str = "",
        *,
        image_count: int = 0,
        images_truncated: bool = False,
        images_size_truncated: bool = False,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.image_count = image_count
        self.images_truncated = images_truncated
        self.images_size_truncated = images_size_truncated


def extract_pdf_images_task(
    file_path: str,
    img_format: str = "png",
    *,
    pages: str = "all",
    quality: int = 85,
    original_filename: str | None = None,
    max_images: int = MAX_EXTRACTED_IMAGES,
) -> ExtractPdfImagesResult:
    resolved = resolve_path(file_path)
    raw_ext = img_format.strip().lower()
    target_ext = "jpg" if raw_ext in {"jpg", "jpeg"} else raw_ext
    try:
        with run_worker_session(
            "app.workers.pdf_extract_images_worker",
            {
                "version": 1,
                "input_path": resolved,
                "format": target_ext,
                "quality": quality,
                "pages": pages or "all",
                "max_pages": settings.max_source_pages,
                "max_images": max_images,
                "max_bytes": MAX_EXTRACTED_BYTES,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            payload = session.payload
            is_zip = bool(payload.get("is_zip"))
            ext = str(payload.get("ext") or target_ext)
            image_count = int(payload.get("image_count", 0))
            images_truncated = bool(payload.get("images_truncated"))
            images_size_truncated = bool(payload.get("images_size_truncated"))

            download_name = output_name(
                "images" if is_zip else "image",
                original_filename,
                extension=".zip" if is_zip else f".{ext}",
            )
            output = session.take_artifact(
                "file",
                download_name=download_name,
                missing_error="Image extraction worker returned no output file.",
            )
            return ExtractPdfImagesResult(
                output,
                download_name=download_name,
                image_count=image_count,
                images_truncated=images_truncated,
                images_size_truncated=images_size_truncated,
            )
    finally:
        cleanup_paths(resolved)
