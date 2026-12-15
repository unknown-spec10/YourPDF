"""Pure leaf constants, validation, color parsing, and geometry shared by PDF and image watermarks.

No ``pypdf``, ``reportlab``, ``PIL``, FastAPI, or Starlette imports live here so both routers
and worker/task modules can share the exact same watermark primitives without crossing
import boundaries.
"""

from __future__ import annotations

import re

from app.errors import InvalidRequest

WATERMARK_POSITIONS = frozenset(
    {
        "top-left",
        "top-center",
        "top-right",
        "middle-left",
        "center",
        "middle-right",
        "bottom-left",
        "bottom-center",
        "bottom-right",
    }
)

# Fraction of the canvas kept clear around the watermark box.
WATERMARK_MARGIN = 0.05

WATERMARK_FONTS = frozenset(
    {
        "Helvetica",
        "Helvetica-Bold",
        "Helvetica-Oblique",
        "Helvetica-BoldOblique",
        "Times-Roman",
        "Times-Bold",
        "Times-Italic",
        "Times-BoldItalic",
        "Courier",
        "Courier-Bold",
        "Courier-Oblique",
        "Courier-BoldOblique",
    }
)

_HEX_COLOR_3_RE = re.compile(r"#[0-9a-fA-F]{3}")
_HEX_COLOR_6_RE = re.compile(r"#[0-9a-fA-F]{6}")


def validate_watermark_font(font_name: str) -> str:
    """Validate that a watermark font name is one of the 12 supported Type 1 font keys."""
    if font_name not in WATERMARK_FONTS:
        raise InvalidRequest(
            "Invalid font name. Choose one of: " + ", ".join(sorted(WATERMARK_FONTS)) + "."
        )
    return font_name


def parse_hex_color(value: str) -> str | None:
    """Parse a #RGB or #RRGGBB hex string into normalized uppercase #RRGGBB, or return None."""
    cleaned = (value or "").strip()
    if _HEX_COLOR_3_RE.fullmatch(cleaned):
        return ("#" + "".join(ch * 2 for ch in cleaned[1:])).upper()
    if _HEX_COLOR_6_RE.fullmatch(cleaned):
        return cleaned.upper()
    return None


def parse_hex_rgb(value: str) -> tuple[int, int, int] | None:
    """Parse a #RGB or #RRGGBB hex string into an (r, g, b) tuple, or return None."""
    normalized = parse_hex_color(value)
    if normalized is None:
        return None
    return (
        int(normalized[1:3], 16),
        int(normalized[3:5], 16),
        int(normalized[5:7], 16),
    )


def resolve_watermark_coords(
    position: str,
    width: float,
    height: float,
    box_width: float,
    box_height: float,
    *,
    y_origin_top: bool = False,
) -> tuple[float, float]:
    """Return the (x, y) draw center for one of the 9 grid anchors.

    ``y_origin_top=False`` uses PDF bottom-left coordinates (y increases upward);
    ``y_origin_top=True`` uses Pillow top-left coordinates (y increases downward).
    """
    margin_x = width * WATERMARK_MARGIN
    margin_y = height * WATERMARK_MARGIN

    if "left" in position:
        x = min(width / 2.0, margin_x + box_width / 2.0)
    elif "right" in position:
        x = max(width / 2.0, width - margin_x - box_width / 2.0)
    else:
        x = width / 2.0

    if "top" in position:
        y = (
            min(height / 2.0, margin_y + box_height / 2.0)
            if y_origin_top
            else max(height / 2.0, height - margin_y - box_height / 2.0)
        )
    elif "bottom" in position:
        y = (
            max(height / 2.0, height - margin_y - box_height / 2.0)
            if y_origin_top
            else min(height / 2.0, margin_y + box_height / 2.0)
        )
    else:
        y = height / 2.0

    return x, y


def tile_centers(
    width: float, height: float, cols: int = 3, rows: int = 3
) -> list[tuple[float, float]]:
    """Return evenly spaced grid centers for mosaic tiling."""
    cell_w = width / cols
    cell_h = height / rows
    centers: list[tuple[float, float]] = []
    for row in range(rows):
        cy = (row + 0.5) * cell_h
        for col in range(cols):
            cx = (col + 0.5) * cell_w
            centers.append((cx, cy))
    return centers
