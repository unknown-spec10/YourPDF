"""Cross-page running header/footer suppression.

Pure geometry over the already-extracted ``PageModel`` list: no PyMuPDF import, no extra PDF
parsing. A line is a candidate only when it sits in the top 10% or bottom 10% of its page, is
outside every detected table, and is short. Candidates are normalised (digits and Roman page
numbers become ``#``) and grouped by ``(band, 5%-vertical bucket, text)``. A key is suppressed
when it repeats across enough selected pages, including alternating odd/even running heads and
standalone page numbers.

Suppression is line-level, never block-level, so a tall paragraph that happens to start near the
top margin is not deleted wholesale.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, replace

from app.tasks.pdf.markdown.model import BBox, PageModel, TextBlock

TOP_RATIO = 0.10
BOTTOM_RATIO = 0.90
MIN_PAGES = 3
MIN_COVERAGE = 0.60
MAX_CHARS = 120
BUCKETS = 20

_DIGITS_RE = re.compile(r"\d+")
_ROMAN_RE = re.compile(r"[ivxlcdm]{1,6}")
_PAGE_ROMAN_RE = re.compile(r"page\s+([ivxlcdm]{1,6})")
_PAGE_NUMBER_RE = re.compile(r"^(?:page\s+)?#(?:\s*(?:of|/)\s*#)?$")
_DASH_PAGE_RE = re.compile(r"^[-–—]\s*#\s*[-–—]$")
_WHITESPACE_RE = re.compile(r"\s+")


@dataclass(frozen=True)
class MarginLine:
    text: str
    bbox: BBox


@dataclass
class PageLines:
    index: int
    height: float
    lines: list[MarginLine]


def normalize_margin_text(text: str) -> str:
    """Collapse whitespace, lower-case, and replace page-number variation with ``#``."""
    normalized = _WHITESPACE_RE.sub(" ", text).strip().lower()
    normalized = _DIGITS_RE.sub("#", normalized)
    if _PAGE_ROMAN_RE.fullmatch(normalized):
        return "page #"
    if _ROMAN_RE.fullmatch(normalized):
        return "#"
    return normalized


def line_key(
    text: str,
    bbox: BBox,
    page_height: float,
    *,
    top_ratio: float = TOP_RATIO,
    bottom_ratio: float = BOTTOM_RATIO,
    max_chars: int = MAX_CHARS,
) -> tuple[str, int, str] | None:
    """Return the suppression key for a margin line, or ``None`` for body text."""
    if page_height <= 0:
        return None
    normalized = normalize_margin_text(text)
    if not normalized or len(normalized) > max_chars:
        return None

    y0, y1 = bbox[1], bbox[3]
    if y1 <= page_height * top_ratio:
        band = "top"
    elif y0 >= page_height * bottom_ratio:
        band = "bottom"
    else:
        return None

    center = ((y0 + y1) / 2.0) / page_height
    bucket = int(round(center * BUCKETS))
    return band, bucket, normalized


def _intersects(bbox: BBox, other: BBox) -> bool:
    return not (
        bbox[2] <= other[0]
        or bbox[0] >= other[2]
        or bbox[3] <= other[1]
        or bbox[1] >= other[3]
    )


def _inside_table(bbox: BBox, tables: list[BBox]) -> bool:
    return any(_intersects(bbox, table) for table in tables)


def _table_boxes(model: PageModel) -> list[BBox]:
    return [table.bbox for table in model.tables]


def collect_page_lines(models: list[PageModel]) -> list[PageLines]:
    """Collect candidate lines per selected page, excluding anything inside a table."""
    pages: list[PageLines] = []
    for model in models:
        tables = _table_boxes(model)
        lines: list[MarginLine] = []
        for block in model.text_blocks:
            for line in block.lines:
                if not line.text.strip() or _inside_table(line.bbox, tables):
                    continue
                lines.append(MarginLine(text=line.text, bbox=line.bbox))
        pages.append(PageLines(index=model.index, height=model.height, lines=lines))
    return pages


def detect_repeating_margins(
    pages: list[PageLines],
    *,
    top_ratio: float = TOP_RATIO,
    bottom_ratio: float = BOTTOM_RATIO,
    min_pages: int = MIN_PAGES,
    min_coverage: float = MIN_COVERAGE,
    max_chars: int = MAX_CHARS,
) -> set[tuple[str, int, str]]:
    """Return the ``(band, bucket, normalized text)`` keys that should be suppressed."""
    if len(pages) < min_pages:
        return set()

    total_pages = len(pages)
    occurrences: dict[tuple[str, int, str], set[int]] = {}
    for page in pages:
        for line in page.lines:
            key = line_key(
                line.text,
                line.bbox,
                page.height,
                top_ratio=top_ratio,
                bottom_ratio=bottom_ratio,
                max_chars=max_chars,
            )
            if key is not None:
                occurrences.setdefault(key, set()).add(page.index)

    if not occurrences:
        return set()

    odd_pages = [page.index for page in pages if (page.index + 1) % 2 == 1]
    even_pages = [page.index for page in pages if (page.index + 1) % 2 == 0]
    odd_threshold = max(2, math.ceil(min_coverage * len(odd_pages))) if odd_pages else 0
    even_threshold = max(2, math.ceil(min_coverage * len(even_pages))) if even_pages else 0

    suppressed: set[tuple[str, int, str]] = set()
    for key, page_ids in occurrences.items():
        count = len(page_ids)
        normalized = key[2]
        if count >= 3 and count / total_pages >= min_coverage:
            suppressed.add(key)
            continue
        if total_pages >= 4:
            odd_count = sum(1 for page_id in page_ids if (page_id + 1) % 2 == 1)
            even_count = sum(1 for page_id in page_ids if (page_id + 1) % 2 == 0)
            if (odd_pages and odd_count >= odd_threshold) or (
                even_pages and even_count >= even_threshold
            ):
                suppressed.add(key)
                continue
        if count >= 2 and (
            _PAGE_NUMBER_RE.fullmatch(normalized) or _DASH_PAGE_RE.fullmatch(normalized)
        ):
            suppressed.add(key)
    return suppressed


def _union_bbox(lines: list) -> BBox:
    return (
        min(line.bbox[0] for line in lines),
        min(line.bbox[1] for line in lines),
        max(line.bbox[2] for line in lines),
        max(line.bbox[3] for line in lines),
    )


def suppress_margins(
    models: list[PageModel],
    suppressed: set[tuple[str, int, str]],
    *,
    top_ratio: float = TOP_RATIO,
    bottom_ratio: float = BOTTOM_RATIO,
    max_chars: int = MAX_CHARS,
) -> list[PageModel]:
    """Drop matching lines from each block, preserving body lines and table contents."""
    if not suppressed:
        return models

    cleaned: list[PageModel] = []
    for model in models:
        tables = _table_boxes(model)
        blocks: list[TextBlock] = []
        for block in model.text_blocks:
            kept = []
            for line in block.lines:
                if _inside_table(line.bbox, tables):
                    kept.append(line)
                    continue
                key = line_key(
                    line.text,
                    line.bbox,
                    model.height,
                    top_ratio=top_ratio,
                    bottom_ratio=bottom_ratio,
                    max_chars=max_chars,
                )
                if key in suppressed:
                    continue
                kept.append(line)
            if kept:
                blocks.append(
                    TextBlock(
                        lines=kept,
                        bbox=_union_bbox(kept),
                        vector_bullet=block.vector_bullet,
                        bullet_x0=block.bullet_x0,
                    )
                )
        cleaned.append(replace(model, text_blocks=blocks))
    return cleaned
