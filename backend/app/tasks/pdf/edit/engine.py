"""PyMuPDF Edit PDF engine (AcroForm inspection + native annotations + form filling).

Imported only in the isolated child worker process (`pdf_edit_worker.py`) and tests.
"""

from __future__ import annotations

import logging
from typing import Any

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.image_decode import decode_bounded_rgba_png
from app.tasks.pdf.edit.spec import parse_hex_color
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.pymupdf_io import save_document

logger = logging.getLogger(__name__)

__all__ = ["EncryptedPdf", "inspect_forms", "apply_edits"]

_WIDGET_TYPE_MAP: dict[int, str] = {
    pymupdf.PDF_WIDGET_TYPE_TEXT: "text",
    pymupdf.PDF_WIDGET_TYPE_CHECKBOX: "checkbox",
    pymupdf.PDF_WIDGET_TYPE_RADIOBUTTON: "radio",
    pymupdf.PDF_WIDGET_TYPE_COMBOBOX: "dropdown",
    pymupdf.PDF_WIDGET_TYPE_LISTBOX: "listbox",
}


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


def _normalize_rect(rect: pymupdf.Rect, page_rect: pymupdf.Rect) -> dict[str, float]:
    width = page_rect.width or 1.0
    height = page_rect.height or 1.0
    x0 = _clamp01((rect.x0 - page_rect.x0) / width)
    y0 = _clamp01((rect.y0 - page_rect.y0) / height)
    x1 = _clamp01((rect.x1 - page_rect.x0) / width)
    y1 = _clamp01((rect.y1 - page_rect.y0) / height)
    return {
        "x0": round(min(x0, x1), 5),
        "y0": round(min(y0, y1), 5),
        "x1": round(max(x0, x1), 5),
        "y1": round(max(y0, y1), 5),
    }


def _denormalize_point(nx: float, ny: float, page_rect: pymupdf.Rect) -> pymupdf.Point:
    return pymupdf.Point(
        page_rect.x0 + nx * page_rect.width,
        page_rect.y0 + ny * page_rect.height,
    )


def _denormalize_rect(item: dict, page_rect: pymupdf.Rect) -> pymupdf.Rect:
    return pymupdf.Rect(
        page_rect.x0 + float(item["x0"]) * page_rect.width,
        page_rect.y0 + float(item["y0"]) * page_rect.height,
        page_rect.x0 + float(item["x1"]) * page_rect.width,
        page_rect.y0 + float(item["y1"]) * page_rect.height,
    )


def _page_rect_from_normalized(item: dict, page: pymupdf.Page) -> pymupdf.Rect:
    """Map a normalized rect on the displayed (rotated) page to unrotated PDF coordinates."""
    return _denormalize_rect(item, page.rect) * page.derotation_matrix


def _page_point_from_normalized(nx: float, ny: float, page: pymupdf.Page) -> pymupdf.Point:
    """Map a normalized point on the displayed (rotated) page to unrotated PDF coordinates."""
    return _denormalize_point(nx, ny, page.rect) * page.derotation_matrix


def _extract_choice_options(widget: pymupdf.Widget) -> list[str]:
    raw_choices = getattr(widget, "choice_values", None)
    if not raw_choices:
        return []
    options: list[str] = []
    for entry in raw_choices:
        if isinstance(entry, (list, tuple)) and entry:
            # PyMuPDF may return (export_value, display_value) or plain strings.
            options.append(str(entry[0]))
        elif entry is not None:
            options.append(str(entry))
    return options


def _open_pdf(input_path: str) -> pymupdf.Document:
    try:
        return open_unlocked(input_path)
    except EncryptedPdf:
        raise
    except (pymupdf.FileDataError, RuntimeError, ValueError) as exc:
        logger.warning("Edit PDF failed to open document: %s", type(exc).__name__)
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        ) from exc


def inspect_forms(input_path: str, *, max_pages: int = 300) -> dict:
    """Inspect all interactive AcroForm widgets and return normalized coordinates."""
    doc = _open_pdf(input_path)
    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        has_signatures = has_digital_signature_pymupdf(doc, input_path)
        fields: list[dict] = []

        for page_index in range(doc.page_count):
            page = doc[page_index]
            page_rect = page.rect
            for widget_index, widget in enumerate(page.widgets() or []):
                field_type = _WIDGET_TYPE_MAP.get(widget.field_type)
                if field_type is None:
                    continue
                field_name = str(widget.field_name or "").strip()
                if not field_name:
                    continue

                # Widget rects are reported in unrotated page coordinates; rotate them into
                # the displayed page frame before normalizing against page.rect.
                rect = _normalize_rect(widget.rect * page.rotation_matrix, page_rect)
                if rect["x1"] <= rect["x0"] or rect["y1"] <= rect["y0"]:
                    continue

                flags = int(getattr(widget, "field_flags", 0) or 0)
                read_only = bool(flags & pymupdf.PDF_FIELD_IS_READ_ONLY)
                multiline = (
                    bool(flags & pymupdf.PDF_TX_FIELD_IS_MULTILINE)
                    if field_type == "text"
                    else False
                )

                on_state = ""
                if field_type in ("checkbox", "radio"):
                    try:
                        raw_on = widget.on_state()
                        on_state = str(raw_on) if raw_on not in (None, False) else "Yes"
                    except Exception:
                        on_state = "Yes"

                raw_value = widget.field_value
                if field_type == "checkbox":
                    value: str | bool = bool(
                        raw_value and str(raw_value).strip().lower() not in ("off", "false", "0")
                    )
                elif field_type == "radio":
                    value = "" if raw_value in (None, False, "Off") else str(raw_value)
                else:
                    value = "" if raw_value is None else str(raw_value)

                options = (
                    _extract_choice_options(widget) if field_type in ("dropdown", "listbox") else []
                )
                label = str(getattr(widget, "field_label", None) or field_name).strip()

                fields.append(
                    {
                        "id": f"p{page_index}_w{widget_index}",
                        "xref": int(getattr(widget, "xref", 0) or 0),
                        "page": page_index,
                        "field_name": field_name,
                        "field_label": label,
                        "field_type": field_type,
                        "rect": rect,
                        "value": value,
                        "on_state": on_state,
                        "options": options,
                        "multiline": multiline,
                        "read_only": read_only,
                    }
                )

        return {
            "page_count": doc.page_count,
            "fields": fields,
            "has_signatures": has_signatures,
        }
    finally:
        doc.close()


def _apply_widget_value(widget: pymupdf.Widget, value: str | bool | list[str]) -> bool:
    field_type = _WIDGET_TYPE_MAP.get(widget.field_type)
    if field_type is None:
        return False

    flags = int(getattr(widget, "field_flags", 0) or 0)
    if flags & pymupdf.PDF_FIELD_IS_READ_ONLY:
        return False

    field_name = str(widget.field_name or "").strip()
    if field_type in ("checkbox", "radio", "dropdown", "text") and isinstance(value, list):
        raise InvalidRequest(f"Form field '{field_name}' expects a single value, not a list.")
    if (
        field_type == "listbox"
        and isinstance(value, list)
        and not all(isinstance(entry, str) for entry in value)
    ):
        raise InvalidRequest(f"Form field '{field_name}' list values must be strings.")

    if field_type == "checkbox":
        if isinstance(value, bool):
            checked = value
        else:
            checked = str(value).strip().lower() not in ("", "off", "false", "0")
        widget.field_value = checked
        widget.update()
        return True

    if field_type == "radio":
        on_state = ""
        try:
            raw_on = widget.on_state()
            on_state = str(raw_on) if raw_on not in (None, False) else "Yes"
        except Exception:
            on_state = "Yes"
        selected = str(value)
        if selected and selected == on_state:
            widget.field_value = on_state
        else:
            widget.field_value = "Off"
        widget.update()
        return True

    if field_type in ("dropdown", "listbox"):
        if isinstance(value, list):
            widget.field_value = value
        else:
            widget.field_value = str(value)
        widget.update()
        return True

    # Text field
    widget.field_value = "" if value is None else str(value)
    widget.update()
    return True


_IMAGE_CACHE_MAX_ENTRIES = 8
_IMAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024


def _store_cached_image_stream(
    cache: dict[tuple[str, float], bytes],
    key: tuple[str, float],
    stream: bytes,
) -> None:
    """Store a decoded image stream while bounding entry count and retained bytes."""
    if len(stream) > _IMAGE_CACHE_MAX_BYTES:
        return
    current_bytes = sum(len(value) for value in cache.values())
    while cache and (
        len(cache) >= _IMAGE_CACHE_MAX_ENTRIES
        or current_bytes + len(stream) > _IMAGE_CACHE_MAX_BYTES
    ):
        oldest_key = next(iter(cache))
        current_bytes -= len(cache.pop(oldest_key))
    cache[key] = stream


def _insert_image_annotation(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    asset_path: str,
    *,
    opacity: float,
    image_cache: dict[tuple[str, float], bytes] | None = None,
) -> None:
    # `insert_image` places the bitmap in unrotated page coordinates; a page /Rotate
    # applies its own rotation on top of that. Pre-rotate by the same clockwise angle so
    # the image's displayed orientation matches the normalized rect on the rotated page.
    rotate = page.rotation % 360
    if opacity >= 0.999:
        page.insert_image(
            rect,
            filename=asset_path,
            keep_proportion=False,
            overlay=True,
            rotate=rotate,
        )
        return

    rounded_opacity = round(opacity, 3)
    cache_key = (asset_path, rounded_opacity)
    stream = image_cache.get(cache_key) if image_cache is not None else None
    if stream is None:
        stream, _, _ = decode_bounded_rgba_png(
            asset_path,
            opacity=rounded_opacity,
            error_detail="Image annotation asset is invalid or unreadable.",
        )
        if image_cache is not None:
            _store_cached_image_stream(image_cache, cache_key, stream)
    page.insert_image(
        rect,
        stream=stream,
        keep_proportion=False,
        overlay=True,
        rotate=rotate,
    )


def _apply_annotation(
    page: pymupdf.Page,
    item: dict,
    *,
    asset_paths: list[str] | None = None,
    image_cache: dict[tuple[str, float], bytes] | None = None,
) -> None:
    annot_type = item["type"]
    rgb = parse_hex_color(item["color"])
    opacity = float(item.get("opacity", 1.0))
    stroke_width = float(item.get("stroke_width", 2.0))

    if annot_type == "highlight":
        rects = [_page_rect_from_normalized(r, page) for r in item["rects"]]
        annot = page.add_highlight_annot(rects)
        annot.set_colors(stroke=rgb)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "sticky_note":
        point = _page_point_from_normalized(float(item["x"]), float(item["y"]), page)
        annot = page.add_text_annot(point, str(item.get("text") or ""), icon="Note")
        annot.set_colors(stroke=rgb)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "rect":
        rect = _page_rect_from_normalized(item, page)
        annot = page.add_rect_annot(rect)
        fill_color = item.get("fill_color")
        if fill_color:
            annot.set_colors(stroke=rgb, fill=parse_hex_color(str(fill_color)))
        else:
            annot.set_colors(stroke=rgb)
        annot.set_border(width=stroke_width)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "arrow":
        p1 = _page_point_from_normalized(float(item["x0"]), float(item["y0"]), page)
        p2 = _page_point_from_normalized(float(item["x1"]), float(item["y1"]), page)
        annot = page.add_line_annot(p1, p2)
        annot.set_line_ends(pymupdf.PDF_ANNOT_LE_NONE, pymupdf.PDF_ANNOT_LE_OPEN_ARROW)
        annot.set_colors(stroke=rgb)
        annot.set_border(width=stroke_width)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "ink":
        ink_list = []
        for stroke in item["strokes"]:
            stroke_points = []
            for pt in stroke:
                point = _page_point_from_normalized(float(pt[0]), float(pt[1]), page)
                stroke_points.append((point.x, point.y))
            ink_list.append(stroke_points)
        annot = page.add_ink_annot(ink_list)
        annot.set_colors(stroke=rgb)
        annot.set_border(width=stroke_width)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "textbox":
        rect = _page_rect_from_normalized(item, page)
        font_size = float(item.get("font_size", 12.0))
        annot = page.add_freetext_annot(
            rect,
            str(item["text"]),
            fontsize=font_size,
            text_color=rgb,
            fill_color=None,
            border_color=None,
        )
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "image":
        assets = asset_paths or []
        asset_index = item.get("asset_index")
        if (
            isinstance(asset_index, bool)
            or not isinstance(asset_index, int)
            or asset_index < 0
            or asset_index >= len(assets)
        ):
            raise InvalidRequest(f"Image annotation asset_index {asset_index} is out of range.")
        rect = _page_rect_from_normalized(item, page)
        _insert_image_annotation(
            page,
            rect,
            assets[asset_index],
            opacity=opacity,
            image_cache=image_cache,
        )
        return

    raise InvalidRequest(f"Unsupported annotation type: {annot_type}")


def apply_edits(
    input_path: str,
    *,
    annotations: list[dict],
    form_updates: list[dict],
    asset_paths: list[str] | None = None,
    flatten_output: bool = False,
    max_pages: int = 300,
    output_path: str | None = None,
) -> bytes | dict:
    """Apply native PyMuPDF annotations and AcroForm updates, optionally baking into vector content."""
    doc = _open_pdf(input_path)
    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(doc, input_path)

        # Validate all referenced page numbers and image asset indices up front before mutating.
        resolved_assets = list(asset_paths or [])
        for item in annotations:
            page_index = int(item["page"])
            if page_index < 0 or page_index >= doc.page_count:
                raise InvalidRequest(f"Page {page_index + 1} is outside this document.")
            if item.get("type") == "image":
                asset_index = item.get("asset_index")
                if (
                    isinstance(asset_index, bool)
                    or not isinstance(asset_index, int)
                    or asset_index < 0
                    or asset_index >= len(resolved_assets)
                ):
                    raise InvalidRequest(
                        f"Image annotation asset_index {asset_index} is out of range."
                    )
        for update in form_updates:
            page_val = update.get("page")
            if page_val is not None:
                page_index = int(page_val)
                if page_index < 0 or page_index >= doc.page_count:
                    raise InvalidRequest(f"Page {page_index + 1} is outside this document.")

        # Validate form updates before mutating: every name must exist and be writable.
        # Repeated widgets sharing a field name are one logical field and update name-wide.
        updates_by_name: dict[str, dict] = {}
        if form_updates:
            widget_states: dict[str, list[bool]] = {}
            for page_index in range(doc.page_count):
                page = doc[page_index]
                for widget in page.widgets() or []:
                    if _WIDGET_TYPE_MAP.get(widget.field_type) is None:
                        continue
                    w_name = str(widget.field_name or "").strip()
                    if not w_name:
                        continue
                    flags = int(getattr(widget, "field_flags", 0) or 0)
                    read_only = bool(flags & pymupdf.PDF_FIELD_IS_READ_ONLY)
                    widget_states.setdefault(w_name, []).append(read_only)

            for update in form_updates:
                name = str(update["field_name"]).strip()
                if not name:
                    raise InvalidRequest("Form field names must not be empty.")
                matches = widget_states.get(name)
                if not matches:
                    raise InvalidRequest(f"Form field '{name}' was not found in this PDF.")
                if all(matches):
                    raise InvalidRequest(f"Form field '{name}' is read-only.")
                updates_by_name[name] = update

        forms_updated = 0
        if updates_by_name:
            for page_index in range(doc.page_count):
                page = doc[page_index]
                for widget in page.widgets() or []:
                    w_name = str(widget.field_name or "").strip()
                    match = updates_by_name.get(w_name)
                    if match is None:
                        continue
                    if _apply_widget_value(widget, match["value"]):
                        forms_updated += 1

        annotations_applied = 0
        image_cache: dict[tuple[str, float], bytes] = {}
        for item in annotations:
            page = doc[int(item["page"])]
            _apply_annotation(
                page,
                item,
                asset_paths=resolved_assets,
                image_cache=image_cache,
            )
            annotations_applied += 1

        if flatten_output:
            doc.bake(annots=True, widgets=True)

        # Light save flags match metadata edit mode: skip full stream deduplication,
        # page-content rewriting, and image re-deflation for speed on multi-page PDFs.
        save_kwargs: dict[str, Any] = {
            "garbage": 1,
            "deflate": True,
            "deflate_images": False,
            "clean": False,
        }

        if output_path is not None:
            saved = save_document(
                doc,
                output_path=output_path,
                signatures_invalidated=signatures_invalidated,
                **save_kwargs,
            )
            return {
                **saved,
                "annotations_applied": annotations_applied,
                "forms_updated": forms_updated,
            }

        return save_document(
            doc,
            output_path=None,
            signatures_invalidated=signatures_invalidated,
            **save_kwargs,
        )
    finally:
        doc.close()
