"""PyMuPDF Edit PDF engine (AcroForm inspection + native annotations + form filling).

Imported only in the isolated child worker process (`pdf_edit_worker.py`) and tests.
"""

from __future__ import annotations

import io
import logging

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.edit.spec import parse_hex_color
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked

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

                rect = _normalize_rect(widget.rect, page_rect)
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
        selected = str(value) if not isinstance(value, list) else (value[0] if value else "")
        if selected and selected == on_state:
            widget.field_value = on_state
        else:
            widget.field_value = "Off"
        widget.update()
        return True

    if field_type in ("dropdown", "listbox"):
        if isinstance(value, list):
            widget.field_value = value if field_type == "listbox" else (value[0] if value else "")
        else:
            widget.field_value = str(value)
        widget.update()
        return True

    # Text field
    widget.field_value = "" if value is None else str(value)
    widget.update()
    return True


def _apply_annotation(page: pymupdf.Page, item: dict) -> None:
    page_rect = page.rect
    annot_type = item["type"]
    rgb = parse_hex_color(item["color"])
    opacity = float(item.get("opacity", 1.0))
    stroke_width = float(item.get("stroke_width", 2.0))

    if annot_type == "highlight":
        rects = [_denormalize_rect(r, page_rect) for r in item["rects"]]
        annot = page.add_highlight_annot(rects)
        annot.set_colors(stroke=rgb)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "sticky_note":
        point = _denormalize_point(float(item["x"]), float(item["y"]), page_rect)
        annot = page.add_text_annot(point, str(item.get("text") or ""), icon="Note")
        annot.set_colors(stroke=rgb)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "rect":
        rect = _denormalize_rect(item, page_rect)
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
        p1 = _denormalize_point(float(item["x0"]), float(item["y0"]), page_rect)
        p2 = _denormalize_point(float(item["x1"]), float(item["y1"]), page_rect)
        annot = page.add_line_annot(p1, p2)
        annot.set_line_ends(pymupdf.PDF_ANNOT_LE_NONE, pymupdf.PDF_ANNOT_LE_OPEN_ARROW)
        annot.set_colors(stroke=rgb)
        annot.set_border(width=stroke_width)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "ink":
        ink_list = [
            [
                (
                    page_rect.x0 + float(pt[0]) * page_rect.width,
                    page_rect.y0 + float(pt[1]) * page_rect.height,
                )
                for pt in stroke
            ]
            for stroke in item["strokes"]
        ]
        annot = page.add_ink_annot(ink_list)
        annot.set_colors(stroke=rgb)
        annot.set_border(width=stroke_width)
        annot.set_opacity(opacity)
        annot.update()
        return

    if annot_type == "textbox":
        rect = _denormalize_rect(item, page_rect)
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

    raise InvalidRequest(f"Unsupported annotation type: {annot_type}")


def apply_edits(
    input_path: str,
    *,
    annotations: list[dict],
    form_updates: list[dict],
    flatten_output: bool = False,
    max_pages: int = 300,
    output_path: str | None = None,
) -> bytes | dict:
    """Apply native PyMuPDF annotations and AcroForm updates, optionally baking into vector content."""
    doc = _open_pdf(input_path)
    try:
        validate_source_pages(doc.page_count, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(doc, input_path)

        # Validate all referenced page numbers up front before mutating the document.
        for item in annotations:
            page_index = int(item["page"])
            if page_index < 0 or page_index >= doc.page_count:
                raise InvalidRequest(f"Page {page_index + 1} is outside this document.")
        for update in form_updates:
            page_val = update.get("page")
            if page_val is not None:
                page_index = int(page_val)
                if page_index < 0 or page_index >= doc.page_count:
                    raise InvalidRequest(f"Page {page_index + 1} is outside this document.")

        # Index form updates by (field_name, page) and fallback by field_name.
        by_name_and_page: dict[tuple[str, int], dict] = {}
        by_name: dict[str, dict] = {}
        for update in form_updates:
            name = str(update["field_name"])
            if update.get("page") is not None:
                by_name_and_page[(name, int(update["page"]))] = update
            else:
                by_name[name] = update

        forms_updated = 0
        if form_updates:
            for page_index in range(doc.page_count):
                page = doc[page_index]
                for widget in page.widgets() or []:
                    w_name = str(widget.field_name or "").strip()
                    if not w_name:
                        continue
                    match = by_name_and_page.get((w_name, page_index)) or by_name.get(w_name)
                    if match is None:
                        continue
                    if _apply_widget_value(widget, match["value"]):
                        forms_updated += 1

        annotations_applied = 0
        for item in annotations:
            page = doc[int(item["page"])]
            _apply_annotation(page, item)
            annotations_applied += 1

        if flatten_output:
            doc.bake(annots=True, widgets=True)

        if output_path is not None:
            doc.save(
                output_path,
                garbage=4,
                deflate=True,
                clean=True,
            )
            return {
                "signatures_invalidated": signatures_invalidated,
                "annotations_applied": annotations_applied,
                "forms_updated": forms_updated,
            }

        output = io.BytesIO()
        doc.save(
            output,
            garbage=4,
            deflate=True,
            clean=True,
        )
        return output.getvalue()
    finally:
        doc.close()
