"""The SVG intrinsic-size parser: unit table for a security boundary."""

import pytest

from app.svg_size import svg_intrinsic_size, svg_render_dimensions


def _svg(attrs: str, body: str = '<rect width="10" height="10"/>') -> str:
    return f'<svg xmlns="http://www.w3.org/2000/svg" {attrs}>{body}</svg>'


@pytest.mark.parametrize(
    "svg, expected",
    [
        # absolute units convert at 96 dpi (truncated: the parser never overestimates)
        (_svg('width="10cm" height="2in"'), (377, 192)),
        (_svg('width="72pt" height="1pc"'), (96, 16)),
        # a relative dimension defers to the viewBox
        (_svg('width="100%" height="100%" viewBox="0 0 640 480"'), (640, 480)),
        # one explicit side + viewBox keeps the aspect
        (_svg('width="120" viewBox="0 0 60 30"'), (120, 60)),
        (_svg('height="90" viewBox="0 0 60 30"'), (180, 90)),
        # no dimensions at all: the CSS replaced-element default
        (_svg(""), (300, 150)),
        # a huge intrinsic size is reported as-is; the gate is what refuses it
        (_svg('width="60000" height="60000"'), (60000, 60000)),
        (_svg('viewBox="0 0 20000 20000"'), (20000, 20000)),
        # exponent notation is a number, not a unit failure
        (_svg('width="1e3" height="500"'), (1000, 500)),
        # a degenerate viewBox falls back to the default rather than dividing by zero
        (_svg('viewBox="0 0 0 10"'), (300, 150)),
        # negative sizes are not usable; with one known side the result stays bounded
        (_svg('width="-5" height="10"'), (10, 10)),
        # NaN is not a size either
        (_svg('width="NaN" height="10"'), (10, 10)),
        # single quotes and unquoted values parse like double quotes
        (_svg("width='42' height=24"), (42, 24)),
    ],
)
def test_svg_intrinsic_size(svg, expected):
    assert svg_intrinsic_size(svg) == expected


def test_svg_intrinsic_size_reads_the_root_tag_only():
    """A nested <svg> with a huge size must not be mistaken for the root."""
    svg = _svg('width="100" height="100"', '<svg width="99999" height="99999"/>')
    assert svg_intrinsic_size(svg) == (100, 100)


def test_svg_intrinsic_size_needs_a_root_element():
    assert svg_intrinsic_size("not an svg at all") is None
    assert svg_intrinsic_size('<svg width="10"') is None  # unterminated tag


@pytest.mark.parametrize(
    "intrinsic, render_width, expected",
    [
        ((1000, 500), None, (1000, 500)),
        ((1000, 500), 200, (200, 100)),
        # an extreme aspect under a small render_width is still tall
        ((10, 10000), 100, (100, 100_000)),
        ((0, 0), 100, None),
        (None, 100, None),
    ],
)
def test_svg_render_dimensions(intrinsic, render_width, expected):
    assert svg_render_dimensions(intrinsic, render_width) == expected
