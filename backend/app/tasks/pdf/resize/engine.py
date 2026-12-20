"""PyMuPDF vector page-resizing engine. Imported only in child worker processes and tests."""

from __future__ import annotations

import contextlib
from typing import Any

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.pages_spec import parse_page_selection
from app.tasks.pdf.pymupdf_io import save_document
from app.tasks.pdf.resize.spec import (
    compute_placement,
    resolve_target_dimensions,
    validate_resize_options,
)

__all__ = ["EncryptedPdf", "resize_pdf"]


def _map_rect_to_rotated_visual(
    rect: tuple[float, float, float, float] | object,
    *,
    rotation: int,
    width: float,
    height: float,
    pymupdf_mod: Any,
) -> Any:
    """Map a source-crop-relative rectangle into visual (rotated) page coordinates."""
    r = pymupdf_mod.Rect(rect)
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
    return pymupdf_mod.Rect(min(xs), min(ys), max(xs), max(ys))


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
    pymupdf_mod: Any,
) -> tuple[Any, Any, int]:
    """Build a temp detached doc page with visual rotation/crop baked into page coordinates."""
    source = src_doc[src_index]
    rotation = source.rotation % 360
    media = source.mediabox
    crop = source.cropbox
    crop_rel = pymupdf_mod.Rect(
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
        pymupdf_mod=pymupdf_mod,
    )

    temp = pymupdf_mod.open()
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
    pymupdf_mod: Any,
):
    source_region = (
        clip_rect if clip_rect is not None else pymupdf_mod.Rect(0, 0, visual_width, visual_height)
    )
    scale_x = dest_rect.width / source_region.width if source_region.width else 1.0
    scale_y = dest_rect.height / source_region.height if source_region.height else 1.0

    def map_rect(rect: Any) -> Any:
        visual = _map_rect_to_rotated_visual(
            rect,
            rotation=rotation,
            width=crop_width,
            height=crop_height,
            pymupdf_mod=pymupdf_mod,
        )
        return pymupdf_mod.Rect(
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
        return pymupdf_mod.Point(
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
    pymupdf_mod: Any,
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
                        pymupdf_mod.Quad(points[i], points[i + 1], points[i + 2], points[i + 3])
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


def resize_pdf(
    input_path: str,
    *,
    paper_size: str = "a4",
    width: float | None = None,
    height: float | None = None,
    unit: str = "mm",
    orientation: str = "auto",
    scale_mode: str = "fit",
    margin: float = 0.0,
    pages: str = "all",
    max_pages: int = 300,
    output_path: str | None = None,
) -> bytes | dict:
    """Resize selected PDF pages to target dimensions using vector Form XObjects."""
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

    try:
        src_doc = open_unlocked(input_path)
    except EncryptedPdf as exc:
        raise EncryptedPdf(
            "This PDF is password-protected. Unlock it first before resizing pages."
        ) from exc

    out_doc = None
    try:
        total_pages = src_doc.page_count
        if total_pages <= 0:
            raise InvalidRequest("This PDF has no pages.")
        validate_source_pages(total_pages, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(src_doc, input_path)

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
                    pymupdf_mod=pymupdf,
                )
                _copy_page_interactive_content(
                    source_page,
                    new_page,
                    map_rect=map_rect,
                    map_point=map_point,
                    pymupdf_mod=pymupdf,
                )
            finally:
                temp_doc.close()

        metadata = src_doc.metadata
        if metadata:
            out_doc.set_metadata(metadata)
        toc = src_doc.get_toc()
        if toc:
            out_doc.set_toc(toc)

        return save_document(
            out_doc,
            output_path=output_path,
            signatures_invalidated=signatures_invalidated,
            garbage=3,
            deflate=True,
            deflate_images=None,
            clean=False,
        )
    finally:
        if out_doc is not None:
            out_doc.close()
        src_doc.close()
