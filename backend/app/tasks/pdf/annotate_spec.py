"""Pure leaf validation helpers and constants for PDF watermark and page-number options.

No ``pypdf``, ``reportlab``, FastAPI, or Starlette imports live here so both ``workflow_spec``
(imported by the request process) and ``annotate`` (imported by the workflow worker) can share
the exact same option contract without crossing worker import boundaries.
"""

from __future__ import annotations

import math

from app.errors import InvalidRequest
from app.tasks.watermark_spec import (
    WATERMARK_POSITIONS as WATERMARK_POSITIONS,
    parse_hex_color,
)

WATERMARK_LAYERS = frozenset({"over", "below"})

WATERMARK_COLORS = {
    "red": "#DC2626",
    "green": "#16A34A",
    "blue": "#2563EB",
    "gray": "#808080",
    "black": "#111111",
}

PAGE_NUMBER_POSITIONS = frozenset(
    {"bottom-left", "bottom-center", "bottom-right", "top-left", "top-center", "top-right"}
)
PAGE_NUMBER_MODES = frozenset({"single", "facing"})
PAGE_NUMBER_FONTS = frozenset(
    {"Helvetica", "Helvetica-Bold", "Times-Roman", "Times-Bold", "Courier", "Courier-Bold"}
)
PAGE_NUMBER_COLORS = {
    "gray": "#808080",
    "black": "#000000",
    "dark-blue": "#1E3A8A",
    "blue": "#1D4ED8",
    "red": "#B91C1C",
}


def resolve_watermark_color(color: str) -> str:
    """Resolve a preset watermark color name or #RGB/#RRGGBB hex string to #RRGGBB."""
    cleaned = (color or "").strip()
    preset = WATERMARK_COLORS.get(cleaned.lower())
    if preset is not None:
        return preset
    parsed = parse_hex_color(cleaned)
    if parsed is not None:
        return parsed
    raise InvalidRequest(
        "Invalid color. Choose red, green, blue, gray, black, or a #RGB/#RRGGBB hex color."
    )


def validate_watermark_text_options(
    *,
    color: str = "gray",
    position: str = "center",
    layer: str = "over",
) -> tuple[str, str, str]:
    """Validate watermark text color, position, and layer; return normalized tuple."""
    cleaned_color = (color or "").strip()
    color_lower = cleaned_color.lower()
    if color_lower in WATERMARK_COLORS:
        color_key = color_lower
    else:
        parsed_hex = parse_hex_color(cleaned_color)
        if parsed_hex is None:
            raise InvalidRequest(
                "Invalid color. Choose red, green, blue, gray, black, or a #RGB/#RRGGBB hex color."
            )
        color_key = parsed_hex
    position_key = (position or "").strip()
    if position_key not in WATERMARK_POSITIONS:
        raise InvalidRequest("Invalid watermark position.")
    layer_key = (layer or "").strip().lower()
    if layer_key not in WATERMARK_LAYERS:
        raise InvalidRequest("Invalid watermark layer. Choose 'over' or 'below'.")
    return color_key, position_key, layer_key


def validate_page_number_options(
    position: str = "bottom-center",
    skip_first: int = 0,
    start_number: int = 1,
    format_template: str = "Page {n} of {total}",
    font_name: str = "Helvetica",
    font_size: int = 10,
    color: str = "gray",
    margin: float = 36.0,
    page_mode: str = "single",
) -> tuple[str, str]:
    """Validate page-number options and return normalized ``(color_key, template)``."""
    if position not in PAGE_NUMBER_POSITIONS:
        raise InvalidRequest("Invalid page number position.")
    mode_key = (page_mode or "").strip().lower()
    if mode_key not in PAGE_NUMBER_MODES:
        raise InvalidRequest(
            f"Invalid page mode '{page_mode}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_MODES))}."
        )
    if skip_first < 0:
        raise InvalidRequest("skip_first must be 0 or greater.")
    if start_number < 1 or start_number > 1_000_000:
        raise InvalidRequest("start_number must be between 1 and 1,000,000.")
    if not isinstance(format_template, str) or not format_template.strip():
        raise InvalidRequest("Format template cannot be empty.")
    if len(format_template) > 80:
        raise InvalidRequest("Format template must be 80 characters or fewer.")
    if font_name not in PAGE_NUMBER_FONTS:
        raise InvalidRequest(
            f"Invalid font '{font_name}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_FONTS))}."
        )
    if font_size < 6 or font_size > 72:
        raise InvalidRequest("Invalid font size. Must be between 6 and 72.")
    color_key = (color or "").strip().lower()
    if color_key not in PAGE_NUMBER_COLORS:
        raise InvalidRequest(
            f"Invalid color '{color}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_COLORS))}."
        )
    margin_val = float(margin)
    if not math.isfinite(margin_val) or not (6.0 <= margin_val <= 144.0):
        raise InvalidRequest("Invalid margin. Must be between 6 and 144 points.")
    return color_key, format_template
