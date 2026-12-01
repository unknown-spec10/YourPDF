"""Scan cleanup used by OCR before text recognition.

The heavy engine lives in :mod:`engine` and is imported only by the worker. The parent covers
orchestration and the option contract; routers/OCR call the parent, never the engine.
"""

from __future__ import annotations

from app.tasks.pdf.enhance_scan.spec import (
    ENHANCE_MODES,
    MAX_ENHANCE_PIXELS,
    MAX_SCANNED_PAGES,
    EnhanceOptions,
    PageEnhanceMetrics,
    default_ocr_options,
    parse_options,
)

__all__ = [
    "ENHANCE_MODES",
    "MAX_ENHANCE_PIXELS",
    "MAX_SCANNED_PAGES",
    "EnhanceOptions",
    "PageEnhanceMetrics",
    "default_ocr_options",
    "parse_options",
]
