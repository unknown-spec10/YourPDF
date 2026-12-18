"""Pure leaf validation helpers and constants for PDF watermark and page-number options.

No ``pypdf``, ``reportlab``, FastAPI, or Starlette imports live here so both ``workflow_spec``
(imported by the request process) and ``annotate`` (imported by the workflow worker) can share
the exact same option contract without crossing worker import boundaries.
"""

from __future__ import annotations

import json
import math
from typing import Any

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

PAGE_NUMBER_SLOT_ORDER = (
    "top-left",
    "top-center",
    "top-right",
    "bottom-left",
    "bottom-center",
    "bottom-right",
)
PAGE_NUMBER_POSITIONS = frozenset(PAGE_NUMBER_SLOT_ORDER)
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
MAX_LEGACY_FORMAT_TEMPLATE_LEN = 80
MAX_SLOT_TEMPLATE_LEN = 120
MAX_BATES_AFFIX_LEN = 40
MIN_BATES_DIGITS = 1
MAX_BATES_DIGITS = 10
DEFAULT_BATES_DIGITS = 6
PAGE_NUMBER_DATE_FORMATS: dict[str, str] = {
    "YYYY-MM-DD": "%Y-%m-%d",
    "MM/DD/YYYY": "%m/%d/%Y",
    "DD/MM/YYYY": "%d/%m/%Y",
    "MMM DD, YYYY": "%b %d, %Y",
    "MMMM DD, YYYY": "%B %d, %Y",
    "%Y-%m-%d": "%Y-%m-%d",
    "%m/%d/%Y": "%m/%d/%Y",
    "%d/%m/%Y": "%d/%m/%Y",
    "%b %d, %Y": "%b %d, %Y",
    "%B %d, %Y": "%B %d, %Y",
}
DEFAULT_DATE_FORMAT = "%Y-%m-%d"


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


def normalize_date_format(date_format: str | None) -> str:
    """Validate and resolve a date format key or strftime string to a safe strftime pattern."""
    cleaned = (date_format or "").strip()
    if not cleaned:
        return DEFAULT_DATE_FORMAT
    resolved = PAGE_NUMBER_DATE_FORMATS.get(cleaned)
    if resolved is None:
        raise InvalidRequest(
            "Invalid date_format. Choose one of: YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY, "
            "MMM DD, YYYY, MMMM DD, YYYY."
        )
    return resolved


def parse_and_validate_slots(slots: dict[str, Any] | str) -> dict[str, str]:
    """Parse and validate a multi-zone header/footer ``slots`` mapping.

    Accepts a JSON string or dict mapping any subset of ``PAGE_NUMBER_POSITIONS``
    to template strings (capped at 120 characters each). Rejects empty or all-blank
    payloads and returns an ordered dict containing only populated zones.
    """
    raw: Any = slots
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise InvalidRequest(
                "slots must be a valid JSON object mapping positions to templates."
            ) from exc

    if not isinstance(raw, dict):
        raise InvalidRequest("slots must be a JSON object mapping positions to templates.")

    normalized: dict[str, str] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or key not in PAGE_NUMBER_POSITIONS:
            raise InvalidRequest(f"Invalid slot position '{key}'.")
        if value is None:
            continue
        if not isinstance(value, str):
            raise InvalidRequest(f"Slot '{key}' template must be a string.")
        if len(value) > MAX_SLOT_TEMPLATE_LEN:
            raise InvalidRequest(
                f"Slot '{key}' template must be {MAX_SLOT_TEMPLATE_LEN} characters or fewer."
            )
        if value.strip():
            normalized[key] = value

    if not normalized:
        raise InvalidRequest("At least one header or footer zone must contain text.")

    return {pos: normalized[pos] for pos in PAGE_NUMBER_SLOT_ORDER if pos in normalized}


def resolve_page_number_slots(
    slots: dict[str, Any] | str | None,
    position: str,
    format_template: str,
) -> dict[str, str]:
    """Return the active position->template map from ``slots`` or legacy single-slot args."""
    if slots is not None:
        return parse_and_validate_slots(slots)
    return {position: format_template}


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
    *,
    slots: dict[str, Any] | str | None = None,
    bates_prefix: str = "",
    bates_suffix: str = "",
    bates_digits: int = DEFAULT_BATES_DIGITS,
    date_format: str = DEFAULT_DATE_FORMAT,
    file_start_number: int = 1,
    total_number: int | None = None,
) -> tuple[str, str]:
    """Validate page-number options and return normalized ``(color_key, template)``."""
    mode_key = (page_mode or "").strip().lower()
    if mode_key not in PAGE_NUMBER_MODES:
        raise InvalidRequest(
            f"Invalid page mode '{page_mode}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_MODES))}."
        )
    if skip_first < 0:
        raise InvalidRequest("skip_first must be 0 or greater.")
    if start_number < 1 or start_number > 1_000_000:
        raise InvalidRequest("start_number must be between 1 and 1,000,000.")
    if isinstance(file_start_number, bool) or not (1 <= int(file_start_number) <= 1_000_000):
        raise InvalidRequest("file_start_number must be between 1 and 1,000,000.")
    if total_number is not None:
        if isinstance(total_number, bool) or not isinstance(total_number, int):
            raise InvalidRequest("total_number must be an integer.")
        if not (1 <= total_number <= 1_000_000):
            raise InvalidRequest("total_number must be between 1 and 1,000,000.")
        if total_number < start_number:
            raise InvalidRequest("total_number must be at least start_number.")

    if slots is not None:
        parse_and_validate_slots(slots)
    else:
        if position not in PAGE_NUMBER_POSITIONS:
            raise InvalidRequest("Invalid page number position.")
        if not isinstance(format_template, str) or not format_template.strip():
            raise InvalidRequest("Format template cannot be empty.")
        if len(format_template) > MAX_LEGACY_FORMAT_TEMPLATE_LEN:
            raise InvalidRequest(
                f"Format template must be {MAX_LEGACY_FORMAT_TEMPLATE_LEN} characters or fewer."
            )

    if not isinstance(bates_prefix, str) or len(bates_prefix) > MAX_BATES_AFFIX_LEN:
        raise InvalidRequest(f"bates_prefix must be {MAX_BATES_AFFIX_LEN} characters or fewer.")
    if not isinstance(bates_suffix, str) or len(bates_suffix) > MAX_BATES_AFFIX_LEN:
        raise InvalidRequest(f"bates_suffix must be {MAX_BATES_AFFIX_LEN} characters or fewer.")
    if (
        isinstance(bates_digits, bool)
        or not isinstance(bates_digits, int)
        or not (MIN_BATES_DIGITS <= bates_digits <= MAX_BATES_DIGITS)
    ):
        raise InvalidRequest(
            f"bates_digits must be an integer between {MIN_BATES_DIGITS} and {MAX_BATES_DIGITS}."
        )
    normalize_date_format(date_format)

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
