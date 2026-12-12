"""Parent-side orchestration for Markdown/HTML → PDF.

No WeasyPrint or render import: the native HTML/CSS stack runs in the spawned worker so a
malformed document cannot take down the request process and a timeout can kill the tree.
"""

from __future__ import annotations

from app.config import settings
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import output_filename as output_name
from app.workers.runner import run_json_worker


class WebToPdfResult(ArtifactResultBase):
    pass


def _run(
    mode: str,
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    allow_remote_images: bool,
    original_filename: str | None,
) -> WebToPdfResult:
    with run_worker_session(
        "app.workers.html_pdf_worker",
        {
            "version": 1,
            "mode": mode,
            "content": content,
            "page_size": page_size,
            "orientation": orientation,
            "margins": margins,
            "preset": preset,
            "allow_remote_images": allow_remote_images,
        },
        timeout_sec=settings.heavy_task_timeout_sec,
        worker=run_json_worker,
    ) as session:
        download_name = output_name("converted", original_filename, extension=".pdf")
        output = session.take_artifact(
            "pdf",
            download_name=download_name,
            missing_error="The HTML/PDF worker returned no PDF.",
        )
        return WebToPdfResult(output, download_name=download_name)


def markdown_to_pdf_task(
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    allow_remote_images: bool,
    original_filename: str | None = None,
) -> WebToPdfResult:
    return _run(
        "markdown",
        content,
        page_size=page_size,
        orientation=orientation,
        margins=margins,
        preset=preset,
        allow_remote_images=allow_remote_images,
        original_filename=original_filename,
    )


def html_to_pdf_task(
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    allow_remote_images: bool,
    original_filename: str | None = None,
) -> WebToPdfResult:
    return _run(
        "html",
        content,
        page_size=page_size,
        orientation=orientation,
        margins=margins,
        preset="github",
        allow_remote_images=allow_remote_images,
        original_filename=original_filename,
    )
