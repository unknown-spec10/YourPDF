from __future__ import annotations

from app.tasks.pdf.markdown import margins
from app.tasks.pdf.markdown.model import Line, PageModel, Span, TextBlock

HEIGHT = 800.0


def _line(text: str, x0: float, y0: float, x1: float, y1: float) -> Line:
    return Line(
        spans=[Span(text=text, size=12, flags=0, font="Helvetica", bbox=(x0, y0, x1, y1))],
        bbox=(x0, y0, x1, y1),
    )


def _model(index: int, rows: list[tuple[str, float, float, float, float]]) -> PageModel:
    lines = [_line(*row) for row in rows]
    block = TextBlock(
        lines=lines,
        bbox=(
            min(line.bbox[0] for line in lines),
            min(line.bbox[1] for line in lines),
            max(line.bbox[2] for line in lines),
            max(line.bbox[3] for line in lines),
        ),
    )
    return PageModel(index=index, text_blocks=[block], tables=[], height=HEIGHT)


def _suppress(models: list[PageModel]) -> list[PageModel]:
    pages = margins.collect_page_lines(models)
    return margins.suppress_margins(models, margins.detect_repeating_margins(pages))


def _texts(models: list[PageModel]) -> list[str]:
    return [block.text for model in models for block in model.text_blocks]


def test_roman_and_dash_page_footers_are_stripped():
    """Front-matter folios ('Page iv') and dash numbers ('- 3 -') are page numbers too."""
    roman = ["i", "ii", "iii", "iv", "v"]
    models = [
        _model(
            index,
            [
                (f"Body {index}", 50, 300, 500, 320),
                (f"Page {roman[index]}", 50, 760, 200, 770),
                (f"- {index + 1} -", 450, 760, 520, 770),
            ],
        )
        for index in range(5)
    ]

    texts = _texts(_suppress(models))

    assert not any("Page " in text for text in texts)
    assert not any(text.startswith("- ") for text in texts)
    assert [t for t in texts if t.startswith("Body")] == [f"Body {i}" for i in range(5)]


def test_header_jitter_within_a_bucket_is_still_one_header():
    """The same running head at y=12 and y=13 is one key: a bucket edge must not split it."""
    models = [
        _model(
            index,
            [("Chapter One", 50, 12 + index % 2, 300, 22), (f"Body {index}", 50, 300, 500, 320)],
        )
        for index in range(4)
    ]

    texts = _texts(_suppress(models))

    assert not any("Chapter One" in text for text in texts)


def test_two_odd_page_occurrences_are_suppressed():
    """min_coverage floors the odd/even threshold at 2: pin it so a 'fix' is deliberate."""
    models = [_model(index, [(f"Body {index}", 50, 300, 500, 320)]) for index in range(6)]
    models[1] = _model(1, [("Odd Head", 50, 10, 300, 20), ("Body 1", 50, 300, 500, 320)])
    models[3] = _model(3, [("Odd Head", 50, 10, 300, 20), ("Body 3", 50, 300, 500, 320)])

    texts = _texts(_suppress(models))

    assert not any("Odd Head" in text for text in texts)
