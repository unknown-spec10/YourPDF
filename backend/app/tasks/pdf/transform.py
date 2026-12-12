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
from app.pdf_signatures import has_digital_signature_reader
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    resolve_path,
    resolve_paths,
)

from app.tasks.common import output_filename as output_name
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import parse_organize_plan, parse_page_selection
logger = logging.getLogger(__name__)

# Default A4 page size in PDF points (210mm x 297mm) when no adjacent page exists.
_A4_WIDTH_PT = 595.276
_A4_HEIGHT_PT = 841.89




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

def _page_size_pt(page) -> tuple[float, float]:
    box = page.mediabox
    width = abs(float(box.width))
    height = abs(float(box.height))
    if width > 0 and height > 0:
        return width, height
    return _A4_WIDTH_PT, _A4_HEIGHT_PT


def organize_pdf_task(
    file_path: str | list[str],
    page_order: str | None = None,
    original_filename: str | None = None,
    *,
    plan: str | list[dict] | None = None,
) -> FileArtifact:
    """Reorder, rotate, duplicate, delete, insert blank pages, or combine PDF pages and return a FileArtifact."""
    raw_paths = [file_path] if isinstance(file_path, str) else list(file_path)
    resolved_paths = resolve_paths(raw_paths)

    if not resolved_paths:
        raise InvalidRequest("At least one PDF file is required.")

    for fp in resolved_paths:
        if not os.path.exists(fp):
            raise FileNotFoundError(f"Input file not found: {fp}")

    # The order/plan spec is user content: log its shape, not its text (it can be megabytes long
    # and would fill the rotating log the 500 tracebacks rely on).
    if plan is not None:
        logger.info(
            "Starting PDF organization task for %d file(s) with structured plan (%d chars/items)",
            len(resolved_paths),
            len(plan),
        )
    else:
        logger.info(
            "Starting PDF organization task for %s. Order: %d characters",
            resolved_paths[0],
            len(page_order or ""),
        )

    output_dir = os.path.dirname(resolved_paths[0])
    output_filename = f"organized_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        for fp in resolved_paths:
            require_pypdf_unlocked(fp, "Unlock this PDF before organizing its pages.")

        writer = PdfWriter()
        signatures_invalidated = False

        if plan is not None:
            parsed_plan = parse_organize_plan(plan, len(resolved_paths))
            readers = [PdfReader(fp) for fp in resolved_paths]
            signatures_invalidated = any(
                has_digital_signature_reader(reader, fp)
                for reader, fp in zip(readers, resolved_paths)
            )

            # Validate all source page bounds up front before building the output.
            for idx, item in enumerate(parsed_plan):
                if item["type"] == "page":
                    file_idx = item["file"]
                    page_num = item["page"]
                    total_pages = len(readers[file_idx].pages)
                    if page_num > total_pages:
                        raise InvalidRequest(
                            status_code=400,
                            detail=f"Page {page_num} out of range for file index {file_idx} "
                            f"at plan index {idx}: file has {total_pages} pages.",
                        )

            # Fallback size for leading blank pages: first source page in the plan, else A4.
            first_source_size = (_A4_WIDTH_PT, _A4_HEIGHT_PT)
            for item in parsed_plan:
                if item["type"] == "page":
                    first_source_size = _page_size_pt(
                        readers[item["file"]].pages[item["page"] - 1]
                    )
                    break

            last_size = first_source_size
            for item in parsed_plan:
                if item["type"] == "blank":
                    w = item["width"] if item["width"] is not None else last_size[0]
                    h = item["height"] if item["height"] is not None else last_size[1]
                    rot = item["rotation"]
                    if rot in (90, 270):
                        w, h = h, w
                    writer.add_blank_page(width=w, height=h)
                    last_size = (w, h)
                else:
                    src_page = readers[item["file"]].pages[item["page"] - 1]
                    added = writer.add_page(src_page)
                    rot = item["rotation"]
                    if rot:
                        added.rotate(rot)
                    last_size = _page_size_pt(src_page)
        else:
            if not page_order:
                raise InvalidRequest("Page order specification is required.")
            reader = PdfReader(resolved_paths[0])
            signatures_invalidated = has_digital_signature_reader(reader, resolved_paths[0])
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
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)
