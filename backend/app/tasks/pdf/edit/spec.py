"""Request manifest parsing and validation for the Edit PDF endpoints.

Pure leaf module (no PyMuPDF, no FastAPI) so validation stays testable without HTTP
and can be shared across routers and tasks.
"""

from __future__ import annotations

import json
import math
import re

from app.errors import InvalidRequest

MAX_ANNOTATIONS = 500
MAX_FORM_UPDATES = 500
MAX_MANIFEST_BYTES = 256 * 1024
MAX_TEXT_LENGTH = 2000
MAX_FIELD_NAME_LENGTH = 500
MAX_FIELD_VALUE_LENGTH = 4000
MAX_HIGHLIGHT_RECTS = 100
MAX_INK_STROKES = 50
MAX_INK_POINTS_PER_STROKE = 500
MAX_EDIT_ASSETS = 20

ANNOTATION_TYPES = frozenset(
    {"highlight", "sticky_note", "rect", "arrow", "ink", "textbox", "image"}
)
_HEX_COLOR_RE = re.compile(r"^#([0-9a-fA-F]{6})$")


def parse_hex_color(value: str, *, field: str = "color") -> tuple[float, float, float]:
    """Parse a `#RRGGBB` hex color into normalized `(r, g, b)` floats in `[0.0, 1.0]`."""
    if not isinstance(value, str):
        raise InvalidRequest(f"{field} must be a #RRGGBB hex color.")
    match = _HEX_COLOR_RE.match(value.strip())
    if not match:
        raise InvalidRequest(f"{field} must be a #RRGGBB hex color.")
    raw = match.group(1)
    return (
        int(raw[0:2], 16) / 255.0,
        int(raw[2:4], 16) / 255.0,
        int(raw[4:6], 16) / 255.0,
    )


def _json_array(raw: str, field: str, *, max_items: int) -> list:
    if not raw or not raw.strip():
        return []
    if len(raw.encode("utf-8")) > MAX_MANIFEST_BYTES:
        raise InvalidRequest(f"{field} exceeds the {MAX_MANIFEST_BYTES // 1024} KiB payload limit.")
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, RecursionError, OverflowError, ValueError) as exc:
        raise InvalidRequest(f"{field} must be a JSON array.") from exc
    if not isinstance(parsed, list):
        raise InvalidRequest(f"{field} must be a JSON array.")
    if len(parsed) > max_items:
        raise InvalidRequest(f"{field} may contain at most {max_items} items.")
    return parsed


def _finite_float(value: object, label: str) -> float:
    if isinstance(value, bool):
        raise InvalidRequest(f"{label} must be a number.")
    try:
        result = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError) as exc:
        raise InvalidRequest(f"{label} must be a number.") from exc
    if not math.isfinite(result):
        raise InvalidRequest(f"{label} must be finite.")
    return result


def _parse_unit_coord(value: object, label: str) -> float:
    num = _finite_float(value, label)
    if not (0.0 <= num <= 1.0):
        raise InvalidRequest(f"{label} must be normalized between 0 and 1.")
    return num


def _parse_normalized_rect(obj: object, label: str) -> dict[str, float]:
    if isinstance(obj, (list, tuple)) and len(obj) == 4:
        x0 = _parse_unit_coord(obj[0], f"{label}.x0")
        y0 = _parse_unit_coord(obj[1], f"{label}.y0")
        x1 = _parse_unit_coord(obj[2], f"{label}.x1")
        y1 = _parse_unit_coord(obj[3], f"{label}.y1")
    elif isinstance(obj, dict):
        x0 = _parse_unit_coord(obj.get("x0"), f"{label}.x0")
        y0 = _parse_unit_coord(obj.get("y0"), f"{label}.y0")
        x1 = _parse_unit_coord(obj.get("x1"), f"{label}.x1")
        y1 = _parse_unit_coord(obj.get("y1"), f"{label}.y1")
    else:
        raise InvalidRequest(f"{label} must be a rectangle with x0, y0, x1, y1.")
    if not (x0 < x1 and y0 < y1):
        raise InvalidRequest(f"{label} must satisfy x0 < x1 and y0 < y1.")
    return {"x0": x0, "y0": y0, "x1": x1, "y1": y1}


def _parse_page_index(value: object, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise InvalidRequest(f"{label} must be a non-negative integer.")
    return value


def parse_annotations(raw: str, *, asset_count: int = 0) -> list[dict]:
    """Validate and normalize an annotation manifest JSON array."""
    items = _json_array(raw, "annotations", max_items=MAX_ANNOTATIONS)
    parsed: list[dict] = []

    for index, item in enumerate(items):
        prefix = f"annotations[{index}]"
        if not isinstance(item, dict):
            raise InvalidRequest(f"{prefix} must be an object.")

        annot_type = item.get("type")
        if not isinstance(annot_type, str) or annot_type not in ANNOTATION_TYPES:
            raise InvalidRequest(
                f"{prefix}.type must be one of: {', '.join(sorted(ANNOTATION_TYPES))}."
            )

        page = _parse_page_index(item.get("page"), f"{prefix}.page")

        raw_color = item.get("color", "#f5c842" if annot_type == "highlight" else "#d46537")
        parse_hex_color(str(raw_color), field=f"{prefix}.color")
        color = str(raw_color).strip()

        default_opacity = 0.45 if annot_type == "highlight" else 1.0
        opacity = _finite_float(item.get("opacity", default_opacity), f"{prefix}.opacity")
        if not (0.05 <= opacity <= 1.0):
            raise InvalidRequest(f"{prefix}.opacity must be between 0.05 and 1.0.")

        stroke_width = _finite_float(item.get("stroke_width", 2.0), f"{prefix}.stroke_width")
        if not (0.5 <= stroke_width <= 24.0):
            raise InvalidRequest(f"{prefix}.stroke_width must be between 0.5 and 24.0.")

        base: dict = {
            "type": annot_type,
            "page": page,
            "color": color,
            "opacity": opacity,
            "stroke_width": stroke_width,
        }

        if annot_type == "highlight":
            raw_rects = item.get("rects")
            if not isinstance(raw_rects, list) or not raw_rects:
                raise InvalidRequest(f"{prefix}.rects must be a non-empty array of rectangles.")
            if len(raw_rects) > MAX_HIGHLIGHT_RECTS:
                raise InvalidRequest(
                    f"{prefix}.rects may contain at most {MAX_HIGHLIGHT_RECTS} rectangles."
                )
            base["rects"] = [
                _parse_normalized_rect(rect, f"{prefix}.rects[{r_idx}]")
                for r_idx, rect in enumerate(raw_rects)
            ]

        elif annot_type == "sticky_note":
            x = _parse_unit_coord(item.get("x"), f"{prefix}.x")
            y = _parse_unit_coord(item.get("y"), f"{prefix}.y")
            text = item.get("text", "")
            if not isinstance(text, str):
                raise InvalidRequest(f"{prefix}.text must be a string.")
            if len(text) > MAX_TEXT_LENGTH:
                raise InvalidRequest(f"{prefix}.text may be at most {MAX_TEXT_LENGTH} characters.")
            base["x"] = x
            base["y"] = y
            base["text"] = text.strip()

        elif annot_type == "rect":
            rect = _parse_normalized_rect(item, prefix)
            base.update(rect)
            fill_color = item.get("fill_color")
            if fill_color is not None:
                parse_hex_color(str(fill_color), field=f"{prefix}.fill_color")
                base["fill_color"] = str(fill_color).strip()
            else:
                base["fill_color"] = None

        elif annot_type == "arrow":
            x0 = _parse_unit_coord(item.get("x0"), f"{prefix}.x0")
            y0 = _parse_unit_coord(item.get("y0"), f"{prefix}.y0")
            x1 = _parse_unit_coord(item.get("x1"), f"{prefix}.x1")
            y1 = _parse_unit_coord(item.get("y1"), f"{prefix}.y1")
            if x0 == x1 and y0 == y1:
                raise InvalidRequest(f"{prefix} arrow start and end points must differ.")
            base.update({"x0": x0, "y0": y0, "x1": x1, "y1": y1})

        elif annot_type == "ink":
            raw_strokes = item.get("strokes")
            if not isinstance(raw_strokes, list) or not raw_strokes:
                raise InvalidRequest(f"{prefix}.strokes must be a non-empty array of strokes.")
            if len(raw_strokes) > MAX_INK_STROKES:
                raise InvalidRequest(
                    f"{prefix}.strokes may contain at most {MAX_INK_STROKES} strokes."
                )
            strokes: list[list[list[float]]] = []
            for s_idx, stroke in enumerate(raw_strokes):
                if not isinstance(stroke, list) or len(stroke) < 2:
                    raise InvalidRequest(
                        f"{prefix}.strokes[{s_idx}] must contain at least 2 points."
                    )
                if len(stroke) > MAX_INK_POINTS_PER_STROKE:
                    raise InvalidRequest(
                        f"{prefix}.strokes[{s_idx}] may contain at most "
                        f"{MAX_INK_POINTS_PER_STROKE} points."
                    )
                points: list[list[float]] = []
                for p_idx, point in enumerate(stroke):
                    if not isinstance(point, (list, tuple)) or len(point) != 2:
                        raise InvalidRequest(
                            f"{prefix}.strokes[{s_idx}][{p_idx}] must be an [x, y] pair."
                        )
                    px = _parse_unit_coord(point[0], f"{prefix}.strokes[{s_idx}][{p_idx}][0]")
                    py = _parse_unit_coord(point[1], f"{prefix}.strokes[{s_idx}][{p_idx}][1]")
                    points.append([px, py])
                strokes.append(points)
            base["strokes"] = strokes

        elif annot_type == "textbox":
            rect = _parse_normalized_rect(item, prefix)
            base.update(rect)
            text = item.get("text", "")
            if not isinstance(text, str) or not text.strip():
                raise InvalidRequest(f"{prefix}.text must be a non-empty string.")
            if len(text) > MAX_TEXT_LENGTH:
                raise InvalidRequest(f"{prefix}.text may be at most {MAX_TEXT_LENGTH} characters.")
            font_size = _finite_float(item.get("font_size", 12.0), f"{prefix}.font_size")
            if not (6.0 <= font_size <= 72.0):
                raise InvalidRequest(f"{prefix}.font_size must be between 6 and 72.")
            base["text"] = text.strip()
            base["font_size"] = font_size

        elif annot_type == "image":
            rect = _parse_normalized_rect(item, prefix)
            base.update(rect)
            raw_asset_index = item.get("asset_index")
            if isinstance(raw_asset_index, bool) or not isinstance(raw_asset_index, int):
                raise InvalidRequest(f"{prefix}.asset_index must be a non-negative integer.")
            if asset_count <= 0 or raw_asset_index < 0 or raw_asset_index >= asset_count:
                raise InvalidRequest(
                    f"{prefix}.asset_index ({raw_asset_index}) is out of range for {asset_count} uploaded image asset(s)."
                )
            base["asset_index"] = raw_asset_index

        parsed.append(base)

    return parsed


def parse_form_updates(raw: str) -> list[dict]:
    """Validate and normalize an AcroForm updates JSON array."""
    items = _json_array(raw, "form_updates", max_items=MAX_FORM_UPDATES)
    parsed: list[dict] = []

    for index, item in enumerate(items):
        prefix = f"form_updates[{index}]"
        if not isinstance(item, dict):
            raise InvalidRequest(f"{prefix} must be an object.")

        raw_field_name = item.get("field_name")
        if not isinstance(raw_field_name, str):
            raise InvalidRequest(f"{prefix}.field_name must be a non-empty string.")
        field_name = raw_field_name.strip()
        if not field_name:
            raise InvalidRequest(f"{prefix}.field_name must be a non-empty string.")
        if len(field_name) > MAX_FIELD_NAME_LENGTH:
            raise InvalidRequest(
                f"{prefix}.field_name may be at most {MAX_FIELD_NAME_LENGTH} characters."
            )

        page_raw = item.get("page")
        page: int | None = None
        if page_raw is not None:
            page = _parse_page_index(page_raw, f"{prefix}.page")

        value = item.get("value")
        if value is None:
            normalized_value: str | bool | list[str] = ""
        elif isinstance(value, bool):
            normalized_value = value
        elif isinstance(value, str):
            if len(value) > MAX_FIELD_VALUE_LENGTH:
                raise InvalidRequest(
                    f"{prefix}.value may be at most {MAX_FIELD_VALUE_LENGTH} characters."
                )
            normalized_value = value
        elif isinstance(value, list):
            if not all(isinstance(v, str) for v in value):
                raise InvalidRequest(f"{prefix}.value list must contain only strings.")
            if len(value) > 100 or any(len(v) > MAX_FIELD_VALUE_LENGTH for v in value):
                raise InvalidRequest(f"{prefix}.value list exceeds length bounds.")
            normalized_value = list(value)
        else:
            raise InvalidRequest(f"{prefix}.value must be a string, boolean, or string array.")

        parsed.append(
            {
                "field_name": field_name,
                "page": page,
                "value": normalized_value,
            }
        )

    return parsed
