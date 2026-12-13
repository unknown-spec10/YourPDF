from __future__ import annotations

from app.tasks.pdf.legacy_fonts import has_legacy_indic_font, is_legacy_indic_font
from app.tasks.pdf.markdown import warnings
from app.tasks.pdf.markdown.emit import (
    detect_list_marker,
    emit_inline,
    emit_text_block,
    escape_inline,
    normalize_markdown,
    word_count,
)
from app.tasks.pdf.markdown.model import Line, Span, TextBlock
from app.tasks.pdf.markdown.order import LayoutItem, order_layout
from app.tasks.pdf.markdown.tables import escape_table_cell, table_to_gfm


def block(text: str, size: float = 12, flags: int = 0, bbox=(0, 0, 100, 20)) -> TextBlock:
    return TextBlock(
        lines=[Line(spans=[Span(text, size, flags, "", bbox)], bbox=bbox)],
        bbox=bbox,
    )


def span(text: str, flags: int = 0) -> Span:
    return Span(text, 12, flags, "", (0, 0, 0, 0))


def test_inline_bold_italic_and_both():
    assert (
        emit_inline(
            [
                span("This is ", 0),
                span("bold", 16),
                span(" and ", 0),
                span("italic", 2),
                span(" and ", 0),
                span("both", 18),
                span(".", 0),
            ]
        )
        == "This is **bold** and *italic* and ***both***."
    )


def test_inline_escapes_markdown_characters():
    assert escape_inline("a * b _ c [d] <e>") == r"a \* b \_ c \[d\] \<e\>"
    assert escape_inline("- looks like a list") == r"\- looks like a list"


def test_headings_use_size_relative_to_median():
    assert emit_text_block(block("Big", 22, 16), 12, 0) == "# Big"
    assert emit_text_block(block("Sub", 18, 16), 12, 0) == "## Sub"
    assert emit_text_block(block("Third", 15, 16), 12, 0) == "### Third"
    assert emit_text_block(block("Body text.", 12, 0), 12, 0) == "Body text."


def test_short_bold_body_is_not_a_heading_when_it_has_sentence_punctuation():
    assert emit_text_block(block("This is a sentence.", 12, 16), 12, 0) == "**This is a sentence.**"


def test_lists_keep_markers_and_indent():
    assert emit_text_block(block("- first"), 12, 0) == "- first"
    assert emit_text_block(block("1. first"), 12, 0) == "1. first"
    assert detect_list_marker("• bullet") == ("-", "bullet")
    assert emit_text_block(block("- nested", bbox=(18, 0, 100, 20)), 12, 0) == "  - nested"


def test_plain_text_is_not_treated_as_a_list():
    assert detect_list_marker("ordinary paragraph") is None


def test_wrapped_paragraph_lines_join_with_one_space():
    block = TextBlock(
        lines=[
            Line([Span("agentic ", 11, 16, "", (0, 0, 50, 11))], (0, 0, 50, 11)),
            Line([Span("systems.", 11, 16, "", (0, 12, 50, 23))], (0, 12, 50, 23)),
        ],
        bbox=(0, 0, 50, 23),
    )

    assert emit_text_block(block, 11, 0) == "**agentic systems.**"


def test_wrapped_lines_join_across_inline_span_merges():
    block = TextBlock(
        lines=[
            Line(
                [
                    Span("I ", 11, 0, "", (0, 0, 4, 11)),
                    Span("can ", 11, 0, "", (5, 0, 20, 11)),
                ],
                (0, 0, 20, 11),
            ),
            Line([Span("resolve", 11, 0, "", (0, 12, 40, 23))], (0, 12, 40, 23)),
        ],
        bbox=(0, 0, 40, 23),
    )

    assert emit_text_block(block, 11, 0) == "I can resolve"


def test_compound_hyphens_at_line_breaks_join_without_space():
    block = TextBlock(
        lines=[
            Line([Span("S3 SSE-", 11, 0, "", (0, 0, 60, 11))], (0, 0, 60, 11)),
            Line([Span("KMS", 11, 0, "", (0, 12, 30, 23))], (0, 12, 30, 23)),
            Line([Span("OpenAI-", 11, 0, "", (0, 24, 60, 35))], (0, 24, 60, 35)),
            Line([Span("compatible", 11, 0, "", (0, 36, 70, 47))], (0, 36, 70, 47)),
            Line([Span("dual-", 11, 0, "", (0, 48, 40, 59))], (0, 48, 40, 59)),
            Line([Span("layer", 11, 0, "", (0, 60, 40, 71))], (0, 60, 40, 71)),
            Line([Span("per-", 11, 0, "", (0, 72, 30, 83))], (0, 72, 30, 83)),
            Line([Span("resume", 11, 0, "", (0, 84, 50, 95))], (0, 84, 50, 95)),
        ],
        bbox=(0, 0, 70, 95),
    )

    assert emit_text_block(block, 11, 0) == ("S3 SSE-KMS OpenAI-compatible dual-layer per-resume")


def test_symbol_font_bullet_lines_with_bold_prefix_become_list_items():
    block = TextBlock(
        lines=[
            Line([Span("\uf0b7", 11, 0, "Symbol", (0, 0, 8, 11))], (0, 0, 8, 11)),
            Line(
                [
                    Span("Backend: ", 11, 16, "", (18, 0, 60, 11)),
                    Span("Python, FastAPI", 11, 0, "", (61, 0, 130, 11)),
                ],
                (18, 0, 130, 11),
            ),
            Line([Span("\uf0b7", 11, 0, "Symbol", (0, 12, 8, 23))], (0, 12, 8, 23)),
            Line([Span("Frontend: React", 11, 0, "", (18, 12, 120, 23))], (18, 12, 120, 23)),
        ],
        bbox=(0, 0, 130, 23),
    )

    assert emit_text_block(block, 11, 0) == ("- **Backend:** Python, FastAPI\n- Frontend: React")


def test_same_line_bullet_with_bold_prefix_is_preserved():
    block = TextBlock(
        lines=[
            Line(
                [
                    Span("• ", 11, 0, "", (0, 0, 8, 11)),
                    Span("Backend: ", 11, 16, "", (9, 0, 60, 11)),
                    Span("Python", 11, 0, "", (61, 0, 100, 11)),
                ],
                (0, 0, 100, 11),
            )
        ],
        bbox=(0, 0, 100, 11),
    )

    assert emit_text_block(block, 11, 0) == "- **Backend:** Python"


def test_mixed_block_splits_contact_heading_and_body():
    block = TextBlock(
        lines=[
            Line([Span("contact@example.com", 11, 0, "", (0, 0, 100, 11))], (0, 0, 100, 11)),
            Line([Span("OBJECTIVE", 14, 16, "", (0, 10, 70, 24))], (0, 10, 70, 24)),
            Line([Span("AI body.", 11, 16, "", (0, 23, 60, 34))], (0, 23, 60, 34)),
        ],
        bbox=(0, 0, 100, 34),
    )

    assert emit_text_block(block, 11, 0) == ("contact@example.com\n\n### OBJECTIVE\n\n**AI body.**")


def test_bullet_block_does_not_swallow_a_following_section_label():
    block = TextBlock(
        lines=[
            Line([Span("\uf0b7", 11, 0, "Symbol", (0, 0, 8, 11))], (0, 0, 8, 11)),
            Line([Span("Python: Proficient.", 11, 16, "", (18, 0, 120, 11))], (18, 0, 120, 11)),
            Line([Span("SKILLS", 14, 16, "", (0, 12, 50, 26))], (0, 12, 50, 26)),
        ],
        bbox=(0, 0, 120, 26),
    )

    assert emit_text_block(block, 11, 0) == "- **Python: Proficient.**\n\n### SKILLS"


def test_letter_o_used_as_a_symbol_bullet_becomes_a_list_item():
    block = TextBlock(
        lines=[
            Line([Span("o ", 10, 12, "Courier New", (0, 0, 9, 10))], (0, 0, 9, 10)),
            Line([Span("Python: Proficient", 10, 16, "", (18, 0, 120, 10))], (18, 0, 120, 10)),
        ],
        bbox=(0, 0, 120, 10),
    )

    assert emit_text_block(block, 10, 0) == "- **Python: Proficient**"


def test_tables_escape_pipes_newlines_and_none_cells():
    assert escape_table_cell(None) == ""
    assert escape_table_cell("A|B") == r"A\|B"
    assert escape_table_cell("Line1\nLine2") == "Line1<br>Line2"

    table = table_to_gfm([["Name", "Value"], ["A|B", "Line1\nLine2"], [None, "x"]])
    assert table == ("| Name | Value |\n| --- | --- |\n| A\\|B | Line1<br>Line2 |\n|  | x |")


def test_tiny_tables_fall_back_to_none():
    assert table_to_gfm([["only"]]) is None
    assert table_to_gfm([["a", "b"]]) is None


def test_normalize_markdown_collapses_blank_lines_and_adds_one_newline():
    assert normalize_markdown("a\n\n\n\nb") == "a\n\nb\n"
    assert normalize_markdown("   ") == ""


def test_word_count_ignores_markdown_markers():
    assert word_count(["# Heading", "**two** words", "a | b"]) == 5


def test_word_count_keeps_indic_matras_inside_words():
    assert word_count(["नमस्ते दुनिया"]) == 2
    assert word_count(["বাংলা ভাষা"]) == 2
    assert word_count(["# नमस्ते", "**दुनिया**"]) == 2
    # A danda is punctuation, not part of the word.
    assert word_count(["यह एक वाक्य है।"]) == 4


def test_word_count_keeps_internal_hyphens_and_apostrophes():
    assert word_count(["S3 SSE-KMS don't"]) == 3
    assert word_count(["- item"]) == 1


def test_legacy_indic_font_detection():
    assert is_legacy_indic_font("KrutiDev010")
    assert is_legacy_indic_font("DevLys 010")
    assert is_legacy_indic_font("SutonnyMJ")
    assert is_legacy_indic_font("BijoyMJ")
    assert not is_legacy_indic_font("NotoSansDevanagari-Regular")
    assert has_legacy_indic_font(["Arial", "KrutiDev010"])
    assert not has_legacy_indic_font(["Arial", "Times-Roman"])


def test_legacy_font_notice_is_ascii_and_actionable():
    notice = warnings.notice_for([warnings.LEGACY_INDIC_FONT])
    assert notice
    assert notice.isascii()
    assert "OCR" in notice
    assert "Hindi" in notice and "Bengali" in notice


def test_order_two_columns_when_nothing_crosses_the_midline():
    left = LayoutItem(id="left", bbox=(10, 20, 100, 40))
    right = LayoutItem(id="right", bbox=(320, 10, 400, 30))
    assert [item.id for item in order_layout([right, left])] == ["left", "right"]


def test_order_falls_back_when_a_block_crosses_the_midline():
    full = LayoutItem(id="full", bbox=(10, 10, 590, 30))
    left = LayoutItem(id="left", bbox=(10, 40, 100, 60))
    right = LayoutItem(id="right", bbox=(320, 70, 400, 90))
    assert [item.id for item in order_layout([right, full, left])] == ["full", "left", "right"]
