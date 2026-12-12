"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import json
import logging
import math
import os
import re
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
    resolve_paths,
)

from app.tasks.common import output_filename as output_name
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import parse_organize_plan, parse_page_selection
logger = logging.getLogger(__name__)

# Default A4 page size in PDF points (210mm x 297mm) when no adjacent page exists.
_A4_WIDTH_PT = 595.276
_A4_HEIGHT_PT = 841.89

_ASCII_DIGITS_RE = re.compile(r"[0-9]+")


def _validate_scalar_rotation(rotation: float) -> float:
    rot = float(rotation)
    if not math.isfinite(rot):
        raise InvalidRequest("Rotation angle must be a finite number.")
    if abs(rot) > 360:
        raise InvalidRequest("Invalid rotation angle. Must be between -360 and 360 degrees, excluding 0.")
    if rot == 0 or rot % 360 == 0:
        raise InvalidRequest("Rotation angle must be non-zero (360° and -360° are no-ops).")
    return rot


def _parse_page_rotations(
    raw: str | dict | None,
    total_pages: int,
) -> dict[int, float] | None:
    """Parse ``page_rotations`` into a 1-based page -> angle map.

    Accepts a JSON object string (or already-decoded dict) mapping 1-based ASCII page numbers
    to finite angles strictly in ``(-360, 360)``. Rejects malformed JSON, empty objects,
    out-of-range pages, non-finite or out-of-range angles, and all-zero maps with
    ``InvalidRequest`` (400).
    """
    if raw is None:
        return None
    if isinstance(raw, str):
        if not raw.strip():
            return None
        try:
            parsed = json.loads(raw)
        except Exception:
            raise InvalidRequest(
                "Invalid page_rotations: must be a JSON object mapping page numbers to angles."
            )
    else:
        parsed = raw

    if not isinstance(parsed, dict) or len(parsed) == 0:
        raise InvalidRequest(
            "Invalid page_rotations: must be a non-empty JSON object mapping page numbers to angles."
        )

    result: dict[int, float] = {}
    for key, val in parsed.items():
        if isinstance(key, bool):
            raise InvalidRequest(
                f"Invalid page number {key!r} in page_rotations: must be a 1-based integer."
            )
        if isinstance(key, int):
            page_num = key
        elif isinstance(key, str) and _ASCII_DIGITS_RE.fullmatch(key):
            page_num = int(key)
        else:
            raise InvalidRequest(
                f"Invalid page number {key!r} in page_rotations: must be a 1-based integer."
            )

        if page_num < 1 or page_num > total_pages:
            raise InvalidRequest(
                f"Page {page_num} out of range: file has {total_pages} pages."
            )

        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise InvalidRequest(
                f"Invalid rotation angle for page {page_num}: must be a finite number."
            )
        angle = float(val)
        if not math.isfinite(angle):
            raise InvalidRequest(
                f"Invalid rotation angle for page {page_num}: must be a finite number."
            )
        if angle <= -360 or angle >= 360:
            raise InvalidRequest(
                f"Invalid rotation angle {val} for page {page_num}: must be between -360 and 360 degrees."
            )
        result[page_num] = angle

    if all(angle == 0 for angle in result.values()):
        raise InvalidRequest("At least one page must have a non-zero rotation angle.")

    return result


def rotate_pdf_task(
    file_path: str,
    rotation: float | None = None,
    original_filename: str | None = None,
    page_rotations: str | dict | None = None,
) -> FileArtifact:
    """Rotate PDF pages and return a FileArtifact.

    Supports either a scalar ``rotation`` applied to every page, a ``page_rotations`` JSON
    object mapping 1-based page numbers to angles, or both (where ``page_rotations`` overrides
    ``rotation`` for listed pages). Multiples of 90 use the fast ``/Rotate`` path. Any other
    angle rotates page content via a transform onto a resized blank page. Pages with a 0°
    effective rotation are copied unchanged.
    """
    logger.info(
        "Starting PDF rotation task for %s. Scalar angle: %s, per-page map: %s",
        file_path,
        rotation,
        bool(page_rotations),
    )

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"rotated_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        default_rot = _validate_scalar_rotation(rotation) if rotation is not None else 0.0
        reader = require_pypdf_unlocked(
            file_path,
            "This PDF is password-protected. Unlock it first before rotating.",
        )
        total_pages = len(reader.pages)
        validate_source_pages(total_pages)
        page_map = _parse_page_rotations(page_rotations, total_pages)
        if rotation is None and page_map is None:
            raise InvalidRequest("Provide a rotation angle or per-page rotations.")
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        writer = PdfWriter()

        for page_index, page in enumerate(reader.pages, start=1):
            rot = page_map.get(page_index, default_rot) if page_map is not None else default_rot
            if rot == 0 or rot % 360 == 0:
                writer.add_page(page)
                continue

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
