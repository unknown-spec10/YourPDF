from __future__ import annotations

import random

from app.tasks.pdf.markdown.order import LayoutItem, order_layout


def _item(
    item_id: str, x0: float, y0: float, x1: float, y1: float, kind: str = "text"
) -> LayoutItem:
    return LayoutItem(id=item_id, bbox=(x0, y0, x1, y1), kind=kind, payload=item_id)


def _ids(items: list[LayoutItem]) -> list[str]:
    return [item.id for item in items]


def test_academic_layout_uses_full_width_barriers():
    items = [
        _item("title", 50, 20, 550, 40),
        _item("abstract", 50, 50, 550, 90),
        _item("upper-left-1", 50, 120, 250, 140),
        _item("upper-left-2", 50, 150, 250, 170),
        _item("upper-right-1", 320, 120, 550, 140),
        _item("upper-right-2", 320, 150, 550, 170),
        _item("wide-table", 50, 200, 550, 240, kind="table"),
        _item("lower-left-1", 50, 270, 250, 290),
        _item("lower-right-1", 320, 270, 550, 290),
    ]

    assert _ids(order_layout(items)) == [
        "title",
        "abstract",
        "upper-left-1",
        "upper-left-2",
        "upper-right-1",
        "upper-right-2",
        "wide-table",
        "lower-left-1",
        "lower-right-1",
    ]


def test_pure_two_column_page_emits_left_before_right():
    items = [
        _item("left-1", 50, 100, 250, 120),
        _item("left-2", 50, 200, 250, 220),
        _item("right-1", 320, 110, 550, 130),
        _item("right-2", 320, 210, 550, 230),
    ]

    assert _ids(order_layout(items)) == ["left-1", "left-2", "right-1", "right-2"]


def test_single_column_with_edge_alignments_falls_back_to_top_to_bottom():
    items = [
        _item("date", 450, 20, 550, 40),
        _item("body-1", 50, 100, 400, 140),
        _item("body-2", 50, 160, 400, 200),
        _item("body-3", 50, 220, 400, 260),
        _item("signature", 450, 700, 550, 720),
    ]

    assert _ids(order_layout(items)) == ["date", "body-1", "body-2", "body-3", "signature"]


def test_narrow_table_stays_inside_its_column():
    items = [
        _item("left-1", 50, 100, 250, 120),
        _item("left-table", 60, 150, 240, 170, kind="table"),
        _item("left-2", 50, 180, 250, 200),
        _item("right-1", 320, 100, 550, 120),
        _item("right-2", 320, 180, 550, 200),
    ]

    assert _ids(order_layout(items)) == ["left-1", "left-table", "left-2", "right-1", "right-2"]


def test_two_item_letter_same_row_stays_left_then_right():
    # The legacy two-item golden case: a real left/right pair on the same line.
    left = _item("left", 10, 20, 100, 40)
    right = _item("right", 320, 10, 400, 30)

    assert _ids(order_layout([right, left])) == ["left", "right"]


def test_two_item_cover_same_column_stays_top_to_bottom():
    title = _item("title", 100, 100, 400, 130)
    subtitle = _item("subtitle", 150, 150, 350, 170)

    assert _ids(order_layout([subtitle, title])) == ["title", "subtitle"]


def test_two_item_sparse_page_with_offset_date_does_not_split_columns():
    date = _item("date", 450, 20, 550, 40)
    body = _item("body", 50, 200, 250, 220)

    assert _ids(order_layout([body, date])) == ["date", "body"]


def test_three_item_sparse_page_falls_back_to_top_to_bottom():
    title = _item("title", 100, 20, 500, 50)
    left = _item("left", 50, 100, 250, 120)
    right = _item("right", 320, 100, 550, 120)

    assert _ids(order_layout([right, title, left])) == ["title", "left", "right"]


def test_conservation_invariant_with_jittered_boxes():
    random.seed(7)
    items = []
    for index in range(40):
        x0 = random.choice([40, 55, 300, 315]) + random.uniform(-3, 3)
        x1 = x0 + random.uniform(80, 220)
        y0 = random.uniform(20, 700)
        y1 = y0 + random.uniform(8, 30)
        items.append(_item(f"i{index}", x0, y0, x1, y1))

    ordered = order_layout(items)

    assert len(ordered) == len(items)
    assert {item.id for item in ordered} == {item.id for item in items}
