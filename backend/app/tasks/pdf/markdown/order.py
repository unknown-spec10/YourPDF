"""Best-effort reading order, including a conservative two-column split."""

from __future__ import annotations

from typing import TypeVar

from app.tasks.pdf.markdown.model import BBox

T = TypeVar("T")


def _key(item: tuple[BBox, T]) -> tuple[float, float]:
    bbox, _ = item
    return round(bbox[1], 1), round(bbox[0], 1)


def order_items(items: list[tuple[BBox, T]], page_width: float) -> list[T]:
    """Order blocks by geometry; split into two columns only when the layout is unambiguous."""
    if not items:
        return []

    midline = page_width / 2.0
    tolerance = max(8.0, page_width * 0.02)
    crosses = [
        bbox[0] < midline - tolerance and bbox[2] > midline + tolerance
        for bbox, _ in items
    ]
    left = [item for item in items if item[0][2] <= midline - tolerance]
    right = [item for item in items if item[0][0] >= midline + tolerance]

    if not any(crosses) and left and right:
        return [item for _, item in sorted(left, key=_key)] + [
            item for _, item in sorted(right, key=_key)
        ]

    return [item for _, item in sorted(items, key=_key)]
