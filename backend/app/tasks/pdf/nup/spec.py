"""Pure-Python N-up PDF layout specification, option validation, and geometry helpers.

Imported by both parent orchestration (``task.py``) and the child worker engine
(``engine.py``); must stay free of PyMuPDF and worker-runner imports.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from app.errors import InvalidRequest
from app.tasks.pdf.pages_spec import validate_page_range_syntax

NUP_ALLOWED_PAGES_PER_SHEET: tuple[int, ...] = (2, 4, 6, 9, 16)
NUP_PAPER_SIZES: dict[str, tuple[float, float]] = {
    "a4": (595.276, 841.89),
    "letter": (612.0, 792.0),
    "a3": (841.89, 1190.55),
}
NUP_VALID_PAPER_SIZES = frozenset({"a4", "letter", "a3", "auto"})
NUP_VALID_ORIENTATIONS = frozenset({"auto", "portrait", "landscape"})
NUP_VALID_ORDERS = frozenset({"ltr", "rtl", "ttb"})
NUP_BORDER_COLORS: dict[str, tuple[float, float, float]] = {
    "gray": (0.58, 0.58, 0.58),
    "black": (0.12, 0.12, 0.12),
    "blue": (0.15, 0.45, 0.85),
    "red": (0.80, 0.20, 0.20),
}
NUP_MAX_MARGIN_PT = 300.0
NUP_MAX_SPACING_PT = 300.0
NUP_BORDER_WIDTH_PT = 0.75


@dataclass(frozen=True)
class NupOptions:
    pages_per_sheet: int = 4
    paper_size: str = "a4"
    orientation: str = "auto"
    order: str = "ltr"
    margin: float = 18.0
    spacing: float = 12.0
    border: bool = False
    border_color: str = "gray"
    pages: str = "all"


def validate_nup_options(
    *,
    pages_per_sheet: Any = 4,
    paper_size: Any = "a4",
    orientation: Any = "auto",
    order: Any = "ltr",
    margin: Any = 18.0,
    spacing: Any = 12.0,
    border: Any = False,
    border_color: Any = "gray",
    pages: Any = "all",
) -> NupOptions:
    """Validate and normalize N-up layout options, raising ``InvalidRequest`` (400) on errors."""
    if isinstance(pages_per_sheet, bool) or not isinstance(pages_per_sheet, int):
        raise InvalidRequest("Pages per sheet must be 2, 4, 6, 9, or 16.")
    if pages_per_sheet not in NUP_ALLOWED_PAGES_PER_SHEET:
        raise InvalidRequest("Pages per sheet must be 2, 4, 6, 9, or 16.")

    if not isinstance(paper_size, str):
        raise InvalidRequest("Paper size must be A4, Letter, A3, or Auto.")
    norm_paper = paper_size.strip().lower()
    if norm_paper not in NUP_VALID_PAPER_SIZES:
        raise InvalidRequest("Paper size must be A4, Letter, A3, or Auto.")

    if not isinstance(orientation, str):
        raise InvalidRequest("Orientation must be Auto, Portrait, or Landscape.")
    norm_orient = orientation.strip().lower()
    if norm_orient not in NUP_VALID_ORIENTATIONS:
        raise InvalidRequest("Orientation must be Auto, Portrait, or Landscape.")

    if not isinstance(order, str):
        raise InvalidRequest("Page order must be Left to right, Right to left, or Top to bottom.")
    norm_order = order.strip().lower()
    if norm_order not in NUP_VALID_ORDERS:
        raise InvalidRequest("Page order must be Left to right, Right to left, or Top to bottom.")

    if isinstance(margin, bool) or not isinstance(margin, (int, float)):
        raise InvalidRequest("Margin must be a finite number.")
    norm_margin = float(margin)
    if not math.isfinite(norm_margin) or norm_margin < 0.0 or norm_margin > NUP_MAX_MARGIN_PT:
        raise InvalidRequest(f"Margin must be between 0 and {int(NUP_MAX_MARGIN_PT)} pt.")

    if isinstance(spacing, bool) or not isinstance(spacing, (int, float)):
        raise InvalidRequest("Spacing must be a finite number.")
    norm_spacing = float(spacing)
    if not math.isfinite(norm_spacing) or norm_spacing < 0.0 or norm_spacing > NUP_MAX_SPACING_PT:
        raise InvalidRequest(f"Spacing must be between 0 and {int(NUP_MAX_SPACING_PT)} pt.")

    if not isinstance(border, bool):
        raise InvalidRequest("Border must be true or false.")

    if not isinstance(border_color, str):
        raise InvalidRequest("Border color must be Gray, Black, Blue, or Red.")
    norm_border_color = border_color.strip().lower()
    if norm_border_color not in NUP_BORDER_COLORS:
        raise InvalidRequest("Border color must be Gray, Black, Blue, or Red.")

    if not isinstance(pages, str) or not pages.strip():
        raise InvalidRequest("Pages must be a valid page range or 'all'.")
    norm_pages = pages.strip()
    validate_page_range_syntax(norm_pages, allow_open_start=False)

    return NupOptions(
        pages_per_sheet=pages_per_sheet,
        paper_size=norm_paper,
        orientation=norm_orient,
        order=norm_order,
        margin=norm_margin,
        spacing=norm_spacing,
        border=border,
        border_color=norm_border_color,
        pages=norm_pages,
    )


def nup_grid_for(pages_per_sheet: int, *, landscape: bool) -> tuple[int, int]:
    """Return ``(cols, rows)`` for a sheet of the given orientation."""
    if pages_per_sheet == 2:
        return (2, 1) if landscape else (1, 2)
    if pages_per_sheet == 4:
        return (2, 2)
    if pages_per_sheet == 6:
        return (3, 2) if landscape else (2, 3)
    if pages_per_sheet == 9:
        return (3, 3)
    if pages_per_sheet == 16:
        return (4, 4)
    raise InvalidRequest("Pages per sheet must be 2, 4, 6, 9, or 16.")


def resolve_sheet_geometry(
    *,
    pages_per_sheet: int,
    paper_size: str,
    orientation: str,
    margin: float,
    spacing: float,
    sample_width: float,
    sample_height: float,
) -> tuple[float, float, int, int, float, float]:
    """Resolve ``(sheet_w, sheet_h, cols, rows, cell_w, cell_h)`` in PDF points.

    When ``orientation == "auto"``, compares the uniform scale factor of the sample source page
    inside portrait vs landscape cells and selects whichever maximizes page area.
    """
    src_w = sample_width if math.isfinite(sample_width) and sample_width > 0 else 595.276
    src_h = sample_height if math.isfinite(sample_height) and sample_height > 0 else 841.89

    if paper_size == "auto":
        base_short = min(src_w, src_h)
        base_long = max(src_w, src_h)
    else:
        base_short, base_long = NUP_PAPER_SIZES[paper_size]

    def _layout_for(is_landscape: bool) -> tuple[float, float, int, int, float, float, float]:
        w = base_long if is_landscape else base_short
        h = base_short if is_landscape else base_long
        cols, rows = nup_grid_for(pages_per_sheet, landscape=is_landscape)
        avail_w = w - 2.0 * margin - (cols - 1) * spacing
        avail_h = h - 2.0 * margin - (rows - 1) * spacing
        cell_w = avail_w / cols
        cell_h = avail_h / rows
        scale = min(cell_w / src_w, cell_h / src_h) if cell_w > 0 and cell_h > 0 else -1.0
        return w, h, cols, rows, cell_w, cell_h, scale

    if orientation == "portrait":
        chosen = _layout_for(False)
    elif orientation == "landscape":
        chosen = _layout_for(True)
    else:
        portrait = _layout_for(False)
        landscape = _layout_for(True)
        # Prefer whichever orientation gives larger fitted page scale; break ties by source orientation.
        if abs(landscape[6] - portrait[6]) <= 1e-6:
            chosen = landscape if src_w > src_h else portrait
        else:
            chosen = landscape if landscape[6] > portrait[6] else portrait

    sheet_w, sheet_h, cols, rows, cell_w, cell_h, _ = chosen
    if cell_w <= 0 or cell_h <= 0:
        raise InvalidRequest(
            "Margins and spacing leave no space for pages on the sheet. "
            "Reduce margins or spacing, or choose a larger paper size."
        )
    return sheet_w, sheet_h, cols, rows, cell_w, cell_h


def slot_position(slot_index: int, cols: int, rows: int, order: str) -> tuple[int, int]:
    """Map a 0-based slot index on a sheet to ``(col, row)`` for ``ltr``, ``rtl``, or ``ttb``."""
    if order == "ltr":
        return slot_index % cols, slot_index // cols
    if order == "rtl":
        return (cols - 1) - (slot_index % cols), slot_index // cols
    if order == "ttb":
        return slot_index // rows, slot_index % rows
    raise InvalidRequest("Page order must be Left to right, Right to left, or Top to bottom.")


__all__ = [
    "NUP_ALLOWED_PAGES_PER_SHEET",
    "NUP_BORDER_COLORS",
    "NUP_BORDER_WIDTH_PT",
    "NUP_MAX_MARGIN_PT",
    "NUP_MAX_SPACING_PT",
    "NUP_PAPER_SIZES",
    "NUP_VALID_ORDERS",
    "NUP_VALID_ORIENTATIONS",
    "NUP_VALID_PAPER_SIZES",
    "NupOptions",
    "nup_grid_for",
    "resolve_sheet_geometry",
    "slot_position",
    "validate_nup_options",
]
