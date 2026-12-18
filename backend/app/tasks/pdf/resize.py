"""Vector-preserving PDF page resizing using PyMuPDF ``Page.show_pdf_page``.

Resizes selected pages to standard presets (A4, Letter, Legal, A3, A5) or custom
dimensions (mm, in, pt) as vector Form XObjects without rasterization, while keeping
unselected pages at their original ``/MediaBox`` dimensions.
"""

from __future__ import annotations

import logging
import math
import os
import uuid
from dataclasses import dataclass
from typing import Any

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.pages_spec import parse_page_selection, validate_page_range_syntax

logger = logging.getLogger(__name__)

PT_PER_INCH = 72.0
PT_PER_MM = 72.0 / 25.4

RESIZE_PAPER_SIZES: dict[str, tuple[float, float]] = {
    "a4": (595.276, 841.89),
    "letter": (612.0, 792.0),
    "legal": (612.0, 1008.0),
    "a3": (841.89, 1190.55),
    "a5": (419.528, 595.276),
}
RESIZE_VALID_PAPER_SIZES = frozenset({"a4", "letter", "legal", "a3", "a5", "custom"})
RESIZE_VALID_UNITS = frozenset({"mm", "in", "pt"})
RESIZE_VALID_ORIENTATIONS = frozenset({"auto", "portrait", "landscape"})
RESIZE_VALID_SCALE_MODES = frozenset({"fit", "fill", "center"})
RESIZE_MAX_MARGIN_PT = 300.0
RESIZE_MIN_CUSTOM_PT = 36.0
RESIZE_MAX_CUSTOM_PT = 14400.0


def to_points(value: float, unit: str) -> float:
    """Convert a dimension in ``mm``, ``in``, or ``pt`` to PDF points."""
    if unit == "pt":
        return value
    if unit == "in":
        return value * PT_PER_INCH
    if unit == "mm":
        return value * PT_PER_MM
    raise InvalidRequest("Unit must be mm, in, or pt.")


@dataclass(frozen=True)
class ResizeOptions:
    paper_size: str = "a4"
    width: float | None = None
    height: float | None = None
    unit: str = "mm"
    orientation: str = "auto"
    scale_mode: str = "fit"
    margin: float = 0.0
    pages: str = "all"


def validate_resize_options(
    *,
    paper_size: Any = "a4",
    width: Any = None,
    height: Any = None,
    unit: Any = "mm",
    orientation: Any = "auto",
    scale_mode: Any = "fit",
    margin: Any = 0.0,
    pages: Any = "all",
) -> ResizeOptions:
    """Validate and normalize page-resize options, raising ``InvalidRequest`` (400) on errors."""
    if not isinstance(paper_size, str):
        raise InvalidRequest("Paper size must be A4, Letter, Legal, A3, A5, or Custom.")
    norm_paper = paper_size.strip().lower()
    if norm_paper not in RESIZE_VALID_PAPER_SIZES:
        raise InvalidRequest("Paper size must be A4, Letter, Legal, A3, A5, or Custom.")

    if not isinstance(unit, str):
        raise InvalidRequest("Unit must be mm, in, or pt.")
    norm_unit = unit.strip().lower()
    if norm_unit not in RESIZE_VALID_UNITS:
        raise InvalidRequest("Unit must be mm, in, or pt.")

    if not isinstance(orientation, str):
        raise InvalidRequest("Orientation must be Auto, Portrait, or Landscape.")
    norm_orient = orientation.strip().lower()
    if norm_orient not in RESIZE_VALID_ORIENTATIONS:
        raise InvalidRequest("Orientation must be Auto, Portrait, or Landscape.")

    if not isinstance(scale_mode, str):
        raise InvalidRequest("Scaling mode must be fit, fill, or center.")
    norm_scale = scale_mode.strip().lower()
    if norm_scale not in RESIZE_VALID_SCALE_MODES:
        raise InvalidRequest("Scaling mode must be fit, fill, or center.")

    if isinstance(margin, bool) or not isinstance(margin, (int, float)):
        raise InvalidRequest("Margin must be a finite number.")
    norm_margin = float(margin)
    if not math.isfinite(norm_margin) or norm_margin < 0.0 or norm_margin > RESIZE_MAX_MARGIN_PT:
        raise InvalidRequest(f"Margin must be between 0 and {int(RESIZE_MAX_MARGIN_PT)} pt.")

    norm_width: float | None = None
    norm_height: float | None = None
    if norm_paper == "custom":
        if width is None or isinstance(width, bool) or not isinstance(width, (int, float)):
            raise InvalidRequest("Custom width is required and must be a positive number.")
        if height is None or isinstance(height, bool) or not isinstance(height, (int, float)):
            raise InvalidRequest("Custom height is required and must be a positive number.")
        w_val = float(width)
        h_val = float(height)
        if not math.isfinite(w_val) or w_val <= 0:
            raise InvalidRequest("Custom width must be a positive number.")
        if not math.isfinite(h_val) or h_val <= 0:
            raise InvalidRequest("Custom height must be a positive number.")
        w_pt = to_points(w_val, norm_unit)
        h_pt = to_points(h_val, norm_unit)
        if (
            w_pt < RESIZE_MIN_CUSTOM_PT
            or w_pt > RESIZE_MAX_CUSTOM_PT
            or h_pt < RESIZE_MIN_CUSTOM_PT
            or h_pt > RESIZE_MAX_CUSTOM_PT
        ):
            raise InvalidRequest(
                "Custom page dimensions must be between 0.5 in (12.7 mm / 36 pt) "
                "and 200 in (5080 mm / 14400 pt)."
            )
        norm_width = w_val
        norm_height = h_val
        # Validate drawable area eagerly for custom dimensions
        if w_pt - 2.0 * norm_margin <= 0 or h_pt - 2.0 * norm_margin <= 0:
            raise InvalidRequest(
                "Margins leave no drawable area on the target page. "
                "Reduce margins or increase page dimensions."
            )
    else:
        short_pt, long_pt = RESIZE_PAPER_SIZES[norm_paper]
        if short_pt - 2.0 * norm_margin <= 0 or long_pt - 2.0 * norm_margin <= 0:
            raise InvalidRequest(
                "Margins leave no drawable area on the target page. "
                "Reduce margins or choose a larger paper size."
            )

    if not isinstance(pages, str) or not pages.strip():
        raise InvalidRequest("Pages must be a valid page range or 'all'.")
    norm_pages = pages.strip()
    validate_page_range_syntax(norm_pages, allow_open_start=False)

    return ResizeOptions(
        paper_size=norm_paper,
        width=norm_width,
        height=norm_height,
        unit=norm_unit,
        orientation=norm_orient,
        scale_mode=norm_scale,
        margin=norm_margin,
        pages=norm_pages,
    )


def resolve_target_dimensions(
    *,
    paper_size: str,
    width: float | None,
    height: float | None,
    unit: str,
    orientation: str,
    src_width: float,
    src_height: float,
) -> tuple[float, float]:
    """Return ``(target_w, target_h)`` in PDF points for a source page."""
    if paper_size == "custom":
        assert width is not None and height is not None
        raw_w = to_points(width, unit)
        raw_h = to_points(height, unit)
        if orientation == "portrait":
            return (min(raw_w, raw_h), max(raw_w, raw_h))
        if orientation == "landscape":
            return (max(raw_w, raw_h), min(raw_w, raw_h))
        return (raw_w, raw_h)

    short_pt, long_pt = RESIZE_PAPER_SIZES[paper_size]
    if orientation == "portrait":
        return (short_pt, long_pt)
    if orientation == "landscape":
        return (long_pt, short_pt)
    # Auto: match each source page's visual orientation
    if src_width > src_height:
        return (long_pt, short_pt)
    return (short_pt, long_pt)


def compute_placement(
    *,
    src_x0: float,
    src_y0: float,
    src_width: float,
    src_height: float,
    target_width: float,
    target_height: float,
    margin: float,
    scale_mode: str,
) -> tuple[tuple[float, float, float, float], tuple[float, float, float, float] | None]:
    """Compute ``(dest_rect, clip_rect)`` tuples in PDF points for placing a source page.

    ``dest_rect`` is ``(x0, y0, x1, y1)`` on the target page.
    ``clip_rect`` is ``(x0, y0, x1, y1)`` in visual source-page coordinates when center-cropping
    is required (``fill`` or overflowing ``center``), or ``None`` when the entire source page fits.
    """
    avail_w = target_width - 2.0 * margin
    avail_h = target_height - 2.0 * margin
    if avail_w <= 0 or avail_h <= 0:
        raise InvalidRequest(
            "Margins leave no drawable area on the target page. "
            "Reduce margins or choose a larger paper size."
        )

    if src_width <= 0 or src_height <= 0:
        return (margin, margin, margin + avail_w, margin + avail_h), None

    if scale_mode == "fit":
        scale = min(avail_w / src_width, avail_h / src_height)
        placed_w = src_width * scale
        placed_h = src_height * scale
        x0 = margin + (avail_w - placed_w) / 2.0
        y0 = margin + (avail_h - placed_h) / 2.0
        return (x0, y0, x0 + placed_w, y0 + placed_h), None

    if scale_mode == "fill":
        scale = max(avail_w / src_width, avail_h / src_height)
        vis_w = min(src_width, avail_w / scale)
        vis_h = min(src_height, avail_h / scale)
        crop_x = max(0.0, (src_width - vis_w) / 2.0)
        crop_y = max(0.0, (src_height - vis_h) / 2.0)
        dest_rect = (margin, margin, margin + avail_w, margin + avail_h)
        clip_rect = (
            src_x0 + crop_x,
            src_y0 + crop_y,
            src_x0 + crop_x + vis_w,
            src_y0 + crop_y + vis_h,
        )
        return dest_rect, clip_rect

    if scale_mode == "center":
        vis_w = min(src_width, avail_w)
        vis_h = min(src_height, avail_h)
        x0 = margin + (avail_w - vis_w) / 2.0
        y0 = margin + (avail_h - vis_h) / 2.0
        dest_rect = (x0, y0, x0 + vis_w, y0 + vis_h)
        if src_width > avail_w or src_height > avail_h:
            crop_x = max(0.0, (src_width - vis_w) / 2.0)
            crop_y = max(0.0, (src_height - vis_h) / 2.0)
            clip_rect = (
                src_x0 + crop_x,
                src_y0 + crop_y,
                src_x0 + crop_x + vis_w,
                src_y0 + crop_y + vis_h,
            )
            return dest_rect, clip_rect
        return dest_rect, None

    raise InvalidRequest("Scaling mode must be fit, fill, or center.")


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
    """Resize selected PDF pages to target dimensions using vector Form XObjects."""
    import pymupdf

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

    resolved_input = resolve_path(file_path)
    if not os.path.exists(resolved_input):
        raise FileNotFoundError(f"Input file not found: {resolved_input}")

    output_dir = os.path.dirname(resolved_input)
    output_path = os.path.join(output_dir, f"resized_{uuid.uuid4()}.pdf")
    keep_output = False
    src_doc = None
    out_doc = None

    try:
        try:
            src_doc = open_unlocked(resolved_input)
        except EncryptedPdf as exc:
            raise InvalidRequest(
                "This PDF is password-protected. Unlock it first before resizing pages.",
                status_code=422,
                code="ENCRYPTED_PDF",
            ) from exc

        total_pages = src_doc.page_count
        if total_pages <= 0:
            raise InvalidRequest("This PDF has no pages.")
        validate_source_pages(total_pages)
        signatures_invalidated = has_digital_signature_pymupdf(src_doc, resolved_input)

        selected_indices = set(parse_page_selection(opts.pages, total_pages))
        if not selected_indices:
            raise InvalidRequest("No pages selected to resize.")

        out_doc = pymupdf.open()
        for src_idx in range(total_pages):
            if src_idx not in selected_indices:
                out_doc.insert_pdf(src_doc, from_page=src_idx, to_page=src_idx)
                continue

            src_rect = src_doc[src_idx].rect
            target_w, target_h = resolve_target_dimensions(
                paper_size=opts.paper_size,
                width=opts.width,
                height=opts.height,
                unit=opts.unit,
                orientation=opts.orientation,
                src_width=float(src_rect.width),
                src_height=float(src_rect.height),
            )
            dest_tuple, clip_tuple = compute_placement(
                src_x0=float(src_rect.x0),
                src_y0=float(src_rect.y0),
                src_width=float(src_rect.width),
                src_height=float(src_rect.height),
                target_width=target_w,
                target_height=target_h,
                margin=opts.margin,
                scale_mode=opts.scale_mode,
            )

            new_page = out_doc.new_page(width=target_w, height=target_h)
            dest_rect = pymupdf.Rect(*dest_tuple)
            clip_rect = pymupdf.Rect(*clip_tuple) if clip_tuple is not None else None
            new_page.show_pdf_page(
                dest_rect,
                src_doc,
                src_idx,
                keep_proportion=True,
                clip=clip_rect,
            )

        out_doc.save(output_path, garbage=3, deflate=True)

        download_name = output_name("resized", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    finally:
        if out_doc is not None:
            out_doc.close()
        if src_doc is not None:
            src_doc.close()
        cleanup_paths(resolved_input)
        if not keep_output:
            cleanup_paths(output_path)
