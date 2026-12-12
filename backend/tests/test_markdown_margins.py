from __future__ import annotations

import pymupdf

from app.tasks.pdf.markdown import margins, pdf_to_markdown_task
from app.tasks.pdf.markdown.model import Line, PageModel, Span, TableBlock, TextBlock

HEIGHT = 800.0


def _line(text: str, x0: float, y0: float, x1: float, y1: float) -> Line:
    return Line(
        spans=[Span(text=text, size=12, flags=0, font="Helvetica", bbox=(x0, y0, x1, y1))],
        bbox=(x0, y0, x1, y1),
    )


def _model(
    index: int, rows: list[tuple[str, float, float, float, float]], *, tables=None
) -> PageModel:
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
    return PageModel(index=index, text_blocks=[block], tables=tables or [], height=HEIGHT)


def _suppress(models: list[PageModel]) -> list[PageModel]:
    pages = margins.collect_page_lines(models)
    return margins.suppress_margins(models, margins.detect_repeating_margins(pages))


def _texts(models: list[PageModel]) -> list[str]:
    return [block.text for model in models for block in model.text_blocks]


def test_standard_running_head_and_numbered_footer_are_stripped():
    models = [
        _model(
            index,
            [
                ("Quarterly Report", 50, 10, 300, 20),
                ("Page %d of 5" % (index + 1), 50, 760, 200, 770),
                ("Body %d" % index, 50, 300, 500, 320),
            ],
        )
        for index in range(5)
    ]

    cleaned = _suppress(models)

    texts = _texts(cleaned)
    assert all("Quarterly Report" not in text for text in texts)
    assert all("Page " not in text for text in texts)
    assert [text for text in texts if text.startswith("Body")] == [
        f"Body {index}" for index in range(5)
    ]


def test_cover_page_header_is_not_required_on_every_page():
    models = [_model(0, [("Annual Report", 50, 100, 300, 120), ("Intro", 50, 300, 500, 320)])]
    models += [
        _model(index, [("Annual Report", 50, 10, 300, 20), (f"Body {index}", 50, 300, 500, 320)])
        for index in range(1, 4)
    ]

    cleaned = _suppress(models)

    texts = _texts(cleaned)
    assert "Annual Report Intro" in texts[0]  # cover title/body untouched
    assert all("Annual Report" not in text for text in texts[1:])


def test_alternating_odd_even_running_heads_are_stripped():
    models = []
    for index in range(6):
        head = "Chapter 1" if index % 2 == 0 else "Jane Doe"
        models.append(
            _model(index, [(head, 50, 10, 300, 20), (f"Body {index}", 50, 300, 500, 320)])
        )

    cleaned = _suppress(models)

    texts = _texts(cleaned)
    assert all("Chapter 1" not in text and "Jane Doe" not in text for text in texts)


def test_short_document_does_not_strip_identical_top_lines():
    models = [
        _model(index, [("Same heading", 50, 10, 300, 20), (f"Body {index}", 50, 300, 500, 320)])
        for index in range(2)
    ]

    cleaned = _suppress(models)

    assert all("Same heading" in text for text in _texts(cleaned))


def test_standalone_page_numbers_are_stripped():
    models = [
        _model(0, [("Body 0", 50, 300, 500, 320)]),
        _model(1, [("2", 50, 760, 80, 770), ("Body 1", 50, 300, 500, 320)]),
        _model(2, [("3", 50, 760, 80, 770), ("Body 2", 50, 300, 500, 320)]),
    ]

    cleaned = _suppress(models)

    texts = _texts(cleaned)
    assert all(text.strip() not in {"2", "3"} for text in texts)


def test_table_in_margin_is_never_suppressed():
    table = TableBlock(rows=[["Header"]], bbox=(0, 0, 600, 80), markdown="| Header |")
    models = [
        _model(
            index,
            [("Table Header", 50, 10, 300, 20), (f"Body {index}", 50, 300, 500, 320)],
            tables=[table],
        )
        for index in range(5)
    ]

    cleaned = _suppress(models)

    assert all("Table Header" in text for text in _texts(cleaned))


def test_long_margin_text_is_not_treated_as_a_running_head():
    disclaimer = "A" * 150
    models = [
        _model(index, [(disclaimer, 50, 760, 550, 770), (f"Body {index}", 50, 300, 500, 320)])
        for index in range(5)
    ]

    cleaned = _suppress(models)

    assert all(disclaimer in text for text in _texts(cleaned))


def test_real_pdf_running_head_and_footer_are_removed(tmp_path):
    source = tmp_path / "running-head.pdf"
    doc = pymupdf.open()
    for index in range(5):
        page = doc.new_page(width=595, height=842)
        page.insert_text((50, 20), "Quarterly Report", fontsize=10)
        page.insert_text((50, 800), f"Page {index + 1} of 5", fontsize=10)
        page.insert_text((50, 400), f"Body page {index}", fontsize=12)
    doc.save(source)
    doc.close()

    result = pdf_to_markdown_task(
        str(source),
        pages="all",
        include_images=False,
        page_separators=True,
        original_filename="running-head.pdf",
    )

    assert "Quarterly Report" not in result.markdown
    assert "Page 1 of 5" not in result.markdown
    assert all(f"Body page {index}" in result.markdown for index in range(5))


def test_suppression_is_line_level_not_block_level():
    models = []
    for index in range(5):
        lines = [
            _line("Repeated lead", 50, 64, 300, 78),
            _line(f"Body {index}", 50, 100, 500, 120),
        ]
        models.append(
            PageModel(
                index=index,
                text_blocks=[TextBlock(lines=lines, bbox=(50, 64, 500, 120))],
                height=HEIGHT,
            )
        )

    cleaned = _suppress(models)

    for index, model in enumerate(cleaned):
        assert model.text_blocks[0].text == f"Body {index}"
