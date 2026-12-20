"""Shared PyMuPDF structured text extraction helpers for child worker engines.

Imported only inside child worker processes (never by routers or parent ``task.py``
modules). Every helper clears ``pymupdf.TEXT_PRESERVE_IMAGES`` so callers that only
inspect text blocks never pay to decode and copy embedded raster images.
"""

from __future__ import annotations

from typing import Any

import pymupdf

__all__ = ["extract_text_dict", "extract_text_rawdict"]

_TEXT_DICT_FLAGS = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
_TEXT_RAWDICT_FLAGS = pymupdf.TEXTFLAGS_RAWDICT & ~pymupdf.TEXT_PRESERVE_IMAGES


def extract_text_dict(page: pymupdf.Page, *, sort: bool = False) -> dict[str, Any]:
    """Return ``page.get_text('dict', ...)`` with ``TEXT_PRESERVE_IMAGES`` cleared."""
    return page.get_text("dict", sort=sort, flags=_TEXT_DICT_FLAGS)


def extract_text_rawdict(page: pymupdf.Page) -> dict[str, Any]:
    """Return ``page.get_text('rawdict', ...)`` with ``TEXT_PRESERVE_IMAGES`` cleared."""
    return page.get_text("rawdict", flags=_TEXT_RAWDICT_FLAGS)
