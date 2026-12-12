from __future__ import annotations

from app.tasks.pdf.markdown.order import LayoutItem, order_layout


def _item(
    item_id: str, x0: float, y0: float, x1: float, y1: float, kind: str = "text"
) -> LayoutItem:
    return LayoutItem(id=item_id, bbox=(x0, y0, x1, y1), kind=kind, payload=item_id)


def _ids(items: list[LayoutItem]) -> list[str]:
    return [item.id for item in items]


def test_off_center_columns_fall_back_to_reading_order():
    """A 70/30 split puts the gap outside the central band; the detector must decline it
    deliberately (reading order) instead of interleaving the columns."""
    items = [
        _item("left-1", 50, 100, 470, 120),
        _item("right-1", 500, 100, 550, 120),
        _item("left-2", 50, 140, 470, 160),
        _item("right-2", 500, 140, 550, 160),
    ]

    assert _ids(order_layout(items)) == ["left-1", "right-1", "left-2", "right-2"]
