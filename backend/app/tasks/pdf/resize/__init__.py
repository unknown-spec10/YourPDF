"""Vector-preserving PDF page resizing backed by a pooled PyMuPDF child worker."""

from app.tasks.pdf.resize.spec import (
    PT_PER_INCH,
    PT_PER_MM,
    RESIZE_MAX_CUSTOM_PT,
    RESIZE_MAX_MARGIN_PT,
    RESIZE_MIN_CUSTOM_PT,
    RESIZE_PAPER_SIZES,
    RESIZE_VALID_ORIENTATIONS,
    RESIZE_VALID_PAPER_SIZES,
    RESIZE_VALID_SCALE_MODES,
    RESIZE_VALID_UNITS,
    ResizeOptions,
    compute_placement,
    resolve_target_dimensions,
    to_points,
    validate_resize_options,
)
from app.tasks.pdf.resize.task import resize_pdf_task

__all__ = [
    "PT_PER_INCH",
    "PT_PER_MM",
    "RESIZE_MAX_CUSTOM_PT",
    "RESIZE_MAX_MARGIN_PT",
    "RESIZE_MIN_CUSTOM_PT",
    "RESIZE_PAPER_SIZES",
    "RESIZE_VALID_ORIENTATIONS",
    "RESIZE_VALID_PAPER_SIZES",
    "RESIZE_VALID_SCALE_MODES",
    "RESIZE_VALID_UNITS",
    "ResizeOptions",
    "compute_placement",
    "resize_pdf_task",
    "resolve_target_dimensions",
    "to_points",
    "validate_resize_options",
]
