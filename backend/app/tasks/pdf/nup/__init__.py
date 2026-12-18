"""Vector-preserving N-up PDF imposition backed by a pooled PyMuPDF child worker."""

from app.tasks.pdf.nup.spec import (
    NUP_ALLOWED_PAGES_PER_SHEET,
    NUP_BORDER_COLORS,
    NUP_BORDER_WIDTH_PT,
    NUP_MAX_MARGIN_PT,
    NUP_MAX_SPACING_PT,
    NUP_PAPER_SIZES,
    NUP_VALID_ORDERS,
    NUP_VALID_ORIENTATIONS,
    NUP_VALID_PAPER_SIZES,
    NupOptions,
    nup_grid_for,
    resolve_sheet_geometry,
    slot_position,
    validate_nup_options,
)
from app.tasks.pdf.nup.task import nup_pdf_task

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
    "nup_pdf_task",
    "resolve_sheet_geometry",
    "slot_position",
    "validate_nup_options",
]
