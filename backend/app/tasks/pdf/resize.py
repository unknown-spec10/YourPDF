"""Vector-preserving PDF page resizing using PyMuPDF ``Page.show_pdf_page``.

Resizes selected pages to standard presets (A4, Letter, Legal, A3, A5) or custom
dimensions (mm, in, pt) as vector Form XObjects without rasterization, while keeping
unselected pages at their original ``/MediaBox`` dimensions.
"""

from __future__ import annotations

import contextlib
import logging
import math
import os
import uuid
from dataclasses import dataclass
from typing import Any

from app.errors import InvalidRequest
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


def _map_rect_to_rotated_visual(
    rect: tuple[float, float, float, float] | object,
    *,
    rotation: int,
    width: float,
    height: float,
    pymupdf: Any,
) -> Any:
    """Map a source-crop-relative rectangle into visual (rotated) page coordinates."""
    r = pymupdf.Rect(rect)
    corners = [(r.x0, r.y0), (r.x1, r.y0), (r.x1, r.y1), (r.x0, r.y1)]
    mapped_pts: list[tuple[float, float]] = []
    for x, y in corners:
        if rotation == 0:
            mapped_pts.append((x, y))
        elif rotation == 90:
            mapped_pts.append((height - y, x))
        elif rotation == 180:
            mapped_pts.append((width - x, height - y))
        else:  # 270
            mapped_pts.append((y, width - x))
    xs = [pt[0] for pt in mapped_pts]
    ys = [pt[1] for pt in mapped_pts]
    return pymupdf.Rect(min(xs), min(ys), max(xs), max(ys))


def _map_point_to_rotated_visual(
    x: float,
    y: float,
    *,
    rotation: int,
    width: float,
    height: float,
) -> tuple[float, float]:
    if rotation == 0:
        return (x, y)
    if rotation == 90:
        return (height - y, x)
    if rotation == 180:
        return (width - x, height - y)
    return (y, width - x)


def _normalize_visual_source_page(
    src_doc: Any,
    src_index: int,
    pymupdf: Any,
) -> tuple[Any, Any, int]:
    """Build a temp detatched doc page with visual rotation/crop baked into page coordinates."""
    source = src_doc[src_index]
    rotation = source.rotation % 360
    media = source.mediabox
    crop = source.cropbox
    crop_rel = pymupdf.Rect(
        crop.x0 - media.x0,
        crop.y0 - media.y0,
        crop.x1 - media.x0,
        crop.y1 - media.y0,
    )
    mapped_crop = _map_rect_to_rotated_visual(
        crop_rel,
        rotation=rotation,
        width=media.width,
        height=media.height,
        pymupdf=pymupdf,
    )

    temp = pymupdf.open()
    temp.insert_pdf(src_doc, from_page=src_index, to_page=src_index)
    page = temp[0]
    # Interactive objects are copied explicitly from the original page below; strip them
    # from the content-only layout page so remove_rotation() does not rewrite them.
    for annot in list(page.annots() or []):
        page.delete_annot(annot)
    for widget in list(page.widgets() or []):
        page.delete_widget(widget)
    for link in list(page.get_links() or []):
        page.delete_link(link)
    page.set_cropbox(media)
    if rotation != 0:
        page.remove_rotation()
    page.set_cropbox(mapped_crop)
    return temp, page, rotation


def _make_target_mapper(
    *,
    rotation: int,
    crop_width: float,
    crop_height: float,
    visual_width: float,
    visual_height: float,
    dest_rect: Any,
    clip_rect: Any,
    pymupdf: Any,
):
    source_region = (
        clip_rect if clip_rect is not None else pymupdf.Rect(0, 0, visual_width, visual_height)
    )
    scale_x = dest_rect.width / source_region.width if source_region.width else 1.0
    scale_y = dest_rect.height / source_region.height if source_region.height else 1.0

    def map_rect(rect: Any) -> Any:
        visual = _map_rect_to_rotated_visual(
            rect,
            rotation=rotation,
            width=crop_width,
            height=crop_height,
            pymupdf=pymupdf,
        )
        return pymupdf.Rect(
            dest_rect.x0 + (visual.x0 - source_region.x0) * scale_x,
            dest_rect.y0 + (visual.y0 - source_region.y0) * scale_y,
            dest_rect.x0 + (visual.x1 - source_region.x0) * scale_x,
            dest_rect.y0 + (visual.y1 - source_region.y0) * scale_y,
        )

    def map_point(x: float, y: float) -> Any:
        vx, vy = _map_point_to_rotated_visual(
            x,
            y,
            rotation=rotation,
            width=crop_width,
            height=crop_height,
        )
        return pymupdf.Point(
            dest_rect.x0 + (vx - source_region.x0) * scale_x,
            dest_rect.y0 + (vy - source_region.y0) * scale_y,
        )

    return map_rect, map_point


def _copy_page_interactive_content(
    source_page: Any,
    dest_page: Any,
    *,
    map_rect: Any,
    map_point: Any,
    pymupdf: Any,
) -> None:
    """Copy annotations, links, and form widgets onto a resized target page."""
    for annot in source_page.annots() or []:
        annot_type = annot.type[0]
        mapped = map_rect(annot.rect)
        info = annot.info or {}
        content = str(info.get("content") or "")
        new_annot = None
        if annot_type == 0:  # Text / sticky note
            new_annot = dest_page.add_text_annot(mapped.tl, content)
        elif annot_type == 2:  # FreeText
            new_annot = dest_page.add_freetext_annot(mapped, content)
        elif annot_type in (8, 9, 10, 11):
            fn = {
                8: dest_page.add_highlight_annot,
                9: dest_page.add_underline_annot,
                10: dest_page.add_squiggly_annot,
                11: dest_page.add_strikeout_annot,
            }[annot_type]
            vertices = annot.vertices or []
            points = [map_point(float(pt[0]), float(pt[1])) for pt in vertices]
            quads = []
            for i in range(0, len(points), 4):
                if i + 3 < len(points):
                    quads.append(
                        pymupdf.Quad(points[i], points[i + 1], points[i + 2], points[i + 3])
                    )
            new_annot = fn(quads) if quads else fn(mapped)
        elif annot_type == 4:
            new_annot = dest_page.add_rect_annot(mapped)
        elif annot_type == 5:
            new_annot = dest_page.add_circle_annot(mapped)
        elif annot_type == 3:
            vertices = annot.vertices or []
            if len(vertices) >= 2:
                new_annot = dest_page.add_line_annot(
                    map_point(float(vertices[0][0]), float(vertices[0][1])),
                    map_point(float(vertices[-1][0]), float(vertices[-1][1])),
                )
            else:
                new_annot = dest_page.add_line_annot(mapped.tl, mapped.br)
        elif annot_type in (6, 7):
            vertices = annot.vertices or []
            points = [map_point(float(pt[0]), float(pt[1])) for pt in vertices]
            if len(points) >= 3:
                add = (
                    dest_page.add_polygon_annot if annot_type == 6 else dest_page.add_polyline_annot
                )
                new_annot = add(points)
        elif annot_type == 15:  # Ink
            strokes = []
            for stroke in annot.vertices or []:
                stroke_points = [map_point(float(pt[0]), float(pt[1])) for pt in stroke]
                if stroke_points:
                    strokes.append(stroke_points)
            if strokes:
                new_annot = dest_page.add_ink_annot(strokes)
        if new_annot is None:
            continue
        colors = annot.colors or {}
        if colors.get("stroke") or colors.get("fill"):
            with contextlib.suppress(Exception):
                new_annot.set_colors(
                    stroke=colors.get("stroke") or None,
                    fill=colors.get("fill") or None,
                )
        if annot.opacity is not None and annot.opacity >= 0:
            with contextlib.suppress(Exception):
                new_annot.set_opacity(annot.opacity)
        with contextlib.suppress(Exception):
            new_annot.set_info(
                {
                    key: value
                    for key, value in info.items()
                    if key in ("content", "title", "subject", "creationDate", "modDate")
                }
            )
        with contextlib.suppress(Exception):
            new_annot.update()

    for link in source_page.get_links() or []:
        new_link = {k: v for k, v in link.items() if k not in ("xref", "id")}
        new_link["from"] = map_rect(link["from"])
        with contextlib.suppress(Exception):
            dest_page.insert_link(new_link)

    for widget in source_page.widgets() or []:
        original_rect = widget.rect
        try:
            widget.rect = map_rect(original_rect)
            dest_page.add_widget(widget)
        finally:
            widget.rect = original_rect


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
        signatures_invalidated = has_digital_signature_pymupdf(src_doc, resolved_input)

        selected_indices = set(parse_page_selection(opts.pages, total_pages))
        if not selected_indices:
            raise InvalidRequest("No pages selected to resize.")

        out_doc = pymupdf.open()
        for src_idx in range(total_pages):
            if src_idx not in selected_indices:
                out_doc.insert_pdf(src_doc, from_page=src_idx, to_page=src_idx)
                continue

            source_page = src_doc[src_idx]
            temp_doc, visual_page, rotation = _normalize_visual_source_page(
                src_doc, src_idx, pymupdf
            )
            try:
                src_rect = visual_page.rect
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
                    src_x0=0.0,
                    src_y0=0.0,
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
                    temp_doc,
                    0,
                    keep_proportion=True,
                    clip=clip_rect,
                )

                visual_rect = pymupdf.Rect(0, 0, src_rect.width, src_rect.height)
                map_rect, map_point = _make_target_mapper(
                    rotation=rotation,
                    crop_width=source_page.cropbox.width,
                    crop_height=source_page.cropbox.height,
                    visual_width=visual_rect.width,
                    visual_height=visual_rect.height,
                    dest_rect=dest_rect,
                    clip_rect=clip_rect,
                    pymupdf=pymupdf,
                )
                _copy_page_interactive_content(
                    source_page,
                    new_page,
                    map_rect=map_rect,
                    map_point=map_point,
                    pymupdf=pymupdf,
                )
            finally:
                temp_doc.close()

        metadata = src_doc.metadata
        if metadata:
            out_doc.set_metadata(metadata)
        toc = src_doc.get_toc()
        if toc:
            out_doc.set_toc(toc)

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
