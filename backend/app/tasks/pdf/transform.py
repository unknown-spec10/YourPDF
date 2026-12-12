"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import logging
import math
import os
import uuid

from pypdf import PdfReader, PdfWriter, Transformation
from pypdf.generic import RectangleObject

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_reader
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    resolve_path,
)

from app.tasks.common import output_filename as output_name
from app.tasks.pdf.pages_spec import parse_page_selection
logger = logging.getLogger(__name__)




def rotate_pdf_task(file_path: str, rotation: float, original_filename: str | None = None) -> FileArtifact:
    """Rotate all PDF pages and return a FileArtifact.

    Multiples of 90 use the fast ``/Rotate`` path. Any other angle rotates
    page content via a transform onto a resized blank page.
    """
    logger.info(f"Starting PDF rotation task for {file_path}. Rotation angle: {rotation}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"rotated_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        reader = PdfReader(file_path)
        validate_source_pages(len(reader.pages))
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        writer = PdfWriter()

        rot = float(rotation)
        for page in reader.pages:
            existing = float(page.rotation or 0)
            theta = rot + existing
            if theta % 90 == 0:
                page.rotate(int(rot) if rot.is_integer() else rot)
                writer.add_page(page)
                continue

            box = page.cropbox if "/CropBox" in page else page.mediabox
            x0, y0, x1, y1 = float(box.left), float(box.bottom), float(box.right), float(box.top)
            w = x1 - x0
            h = y1 - y0

            rad = math.radians(theta)
            cos_a = math.cos(rad)
            sin_a = math.sin(rad)
            corners = ((0, 0), (w, 0), (w, h), (0, h))
            xs = [x * cos_a + y * sin_a for x, y in corners]
            ys = [-x * sin_a + y * cos_a for x, y in corners]
            W = round(max(xs) - min(xs), 3)
            H = round(max(ys) - min(ys), 3)
            tx = round(-min(xs), 3)
            ty = round(-min(ys), 3)

            new_page = writer.add_blank_page(width=W, height=H)
            transform = Transformation().translate(-x0, -y0).rotate(-theta).translate(tx, ty)
            new_page.merge_transformed_page(page, transform)
            new_page.mediabox = RectangleObject((0, 0, W, H))
            new_page.cropbox = RectangleObject((0, 0, W, H))

        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name(
            "rotated", original_filename, extension=".pdf"
        )
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    except Exception as e:
        logger.error(f"Rotation task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)

def organize_pdf_task(file_path: str, page_order: str, original_filename: str | None = None) -> FileArtifact:
    """Reorder/delete PDF pages and return a FileArtifact."""
    # The order spec is user content: log its shape, not its text (it can be megabytes long
    # and would fill the rotating log the 500 tracebacks rely on).
    logger.info(
        "Starting PDF organization task for %s. Order: %d characters",
        file_path,
        len(page_order),
    )

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"organized_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        reader = PdfReader(file_path)
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        writer = PdfWriter()

        total_pages = len(reader.pages)
        # Validate before opening any output; malformed tokens raise
        # InvalidRequest (400), and duplicates / omissions are preserved.
        indices = parse_page_selection(page_order, total_pages)
        if not indices:
            raise InvalidRequest("Page order specification is required.")

        for idx in indices:
            if 0 <= idx < total_pages:
                writer.add_page(reader.pages[idx])

        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name(
            "organized", original_filename, extension=".pdf"
        )
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    except Exception as e:
        logger.error(f"Organization task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
