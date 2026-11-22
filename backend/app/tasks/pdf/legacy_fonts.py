"""Detect legacy ASCII-mapped Indic fonts in a PDF.

Older government/state PDFs often use fonts such as KrutiDev, DevLys, SutonnyMJ or Bijoy.
Their glyphs look like Devanagari/Bengali on screen, but the embedded text is ASCII, so
text extraction produces mojibake. The best answer is to tell the user to run OCR with the
matching language rather than silently shipping garbled Markdown.
"""

from __future__ import annotations

from collections.abc import Iterable

LEGACY_INDIC_FONT_PREFIXES = (
    "krutidev",
    "devlys",
    "sutonnymj",
    "bijoy",
)


def _normalize(name: str) -> str:
    return "".join(ch for ch in (name or "").lower() if ch.isalnum())


def is_legacy_indic_font(name: str) -> bool:
    normalized = _normalize(name)
    return any(prefix in normalized for prefix in LEGACY_INDIC_FONT_PREFIXES)


def has_legacy_indic_font(font_names: Iterable[str]) -> bool:
    return any(is_legacy_indic_font(name) for name in font_names)
