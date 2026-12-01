"""Reading order with full-width band barriers.

The old implementation only split a page into two columns when no block crossed the midline.
That breaks the common report/paper shape: full-width title and abstract, two-column body, a
full-width table, then more two-column body. This version treats any wide item as a horizontal
barrier, groups the remaining items into bands around those barriers, and emits left column
then right column inside each band.

All work is pure geometry over already-extracted blocks; no PyMuPDF import and no extra parsing.
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from typing import TypeVar

from app.tasks.pdf.markdown.model import BBox

T = TypeVar("T")


@dataclass(frozen=True)
class LayoutItem:
    """One ordered unit: text block, table placeholder, or image placeholder."""

    id: str
    bbox: BBox
    kind: str = "text"
    payload: object = None


def _key(item: LayoutItem) -> tuple[float, float]:
    return round(item.bbox[1], 1), round(item.bbox[0], 1)


def _sorted(items: list[LayoutItem]) -> list[LayoutItem]:
    return sorted(items, key=_key)


def _find_split(narrow: list[LayoutItem], content_x0: float, cw: float) -> float | None:
    """Widest vertical gap in the central band, preferring the page centre."""
    intervals = sorted(
        (item.bbox[0], item.bbox[2]) for item in narrow if item.bbox[2] > item.bbox[0]
    )
    if len(intervals) < 2:
        return None

    gaps: list[tuple[float, float]] = []
    cursor = content_x0
    for x0, x1 in intervals:
        if x0 > cursor:
            gaps.append((cursor, x0))
        cursor = max(cursor, x1)
    right_edge = content_x0 + cw
    if cursor < right_edge:
        gaps.append((cursor, right_edge))

    center = content_x0 + cw * 0.5
    best: tuple[tuple[float, float], float] | None = None
    for gap_x0, gap_x1 in gaps:
        width = gap_x1 - gap_x0
        if width < cw * 0.02:
            continue
        midpoint = (gap_x0 + gap_x1) / 2.0
        if not (content_x0 + cw * 0.35 <= midpoint <= content_x0 + cw * 0.65):
            continue
        score = (width, -abs(midpoint - center))
        if best is None or score > best[0]:
            best = (score, midpoint)
    return best[1] if best else None


def _columns_overlap(left: list[LayoutItem], right: list[LayoutItem]) -> bool:
    """True when at least two left/right pairs share vertical space."""
    starts = sorted(item.bbox[1] for item in right)
    ends = sorted(item.bbox[3] for item in right)
    pairs = 0
    for item in left:
        y0, y1 = item.bbox[1], item.bbox[3]
        pairs += bisect_left(starts, y1) - bisect_right(ends, y0)
        if pairs >= 2:
            return True
    return False


def order_layout(items: list[LayoutItem]) -> list[LayoutItem]:
    """Order layout items with column bands separated by full-width barriers."""
    if len(items) < 2:
        return _sorted(items)

    # Preserve the long-standing two-item behaviour: a single left/right pair is emitted
    # left-then-right when the boxes are horizontally disjoint. Larger pages go through the
    # full column detector (and its two-per-side validity guard).
    if len(items) == 2:
        first, second = items
        disjoint = first.bbox[2] <= second.bbox[0] or second.bbox[2] <= first.bbox[0]
        touches_same_row = min(first.bbox[3], second.bbox[3]) > max(
            first.bbox[1], second.bbox[1]
        )
        if disjoint and touches_same_row:
            return sorted(items, key=lambda item: item.bbox[0])
        return _sorted(items)

    content_x0 = min(item.bbox[0] for item in items)
    content_x1 = max(item.bbox[2] for item in items)
    cw = content_x1 - content_x0
    if cw <= 0:
        return _sorted(items)

    narrow = [item for item in items if item.bbox[2] - item.bbox[0] <= cw * 0.58]
    split_x = _find_split(narrow, content_x0, cw)
    if split_x is None:
        return _sorted(items)

    tolerance = cw * 0.01
    full: list[LayoutItem] = []
    left: list[LayoutItem] = []
    right: list[LayoutItem] = []
    for item in items:
        x0, _, x1, _ = item.bbox
        if (x0 < split_x - tolerance and x1 > split_x + tolerance) or (
            x1 - x0 > cw * 0.62
        ):
            full.append(item)
        elif (x0 + x1) / 2.0 < split_x:
            left.append(item)
        else:
            right.append(item)

    # A split with only one populated side, or columns that do not actually share vertical
    # space, is a false positive (e.g. left-aligned body plus a right-aligned date).
    if len(left) < 2 or len(right) < 2 or not _columns_overlap(left, right):
        return _sorted(items)

    barriers = sorted(full, key=_key)
    barrier_centers = [(item.bbox[1] + item.bbox[3]) / 2.0 for item in barriers]
    bands_left: list[list[LayoutItem]] = [[] for _ in range(len(barriers) + 1)]
    bands_right: list[list[LayoutItem]] = [[] for _ in range(len(barriers) + 1)]

    for item in left:
        center = (item.bbox[1] + item.bbox[3]) / 2.0
        bands_left[bisect_left(barrier_centers, center)].append(item)
    for item in right:
        center = (item.bbox[1] + item.bbox[3]) / 2.0
        bands_right[bisect_left(barrier_centers, center)].append(item)

    ordered: list[LayoutItem] = []
    for index in range(len(barriers) + 1):
        ordered.extend(sorted(bands_left[index], key=_key))
        ordered.extend(sorted(bands_right[index], key=_key))
        if index < len(barriers):
            ordered.append(barriers[index])

    # Conservation invariant: never drop or duplicate an item, even on odd geometry.
    if len(ordered) != len(items) or {item.id for item in ordered} != {
        item.id for item in items
    }:
        return _sorted(items)
    return ordered


def order_items(items: list[tuple[BBox, T]], page_width: float) -> list[T]:
    """Backward-compatible wrapper used by callers that only have ``(bbox, object)``."""
    del page_width  # content bounds are derived from the items themselves
    layout = [
        LayoutItem(id=str(index), bbox=bbox, payload=payload)
        for index, (bbox, payload) in enumerate(items)
    ]
    return [item.payload for item in order_layout(layout)]  # type: ignore[list-item]
