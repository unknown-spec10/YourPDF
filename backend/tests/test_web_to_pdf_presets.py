from __future__ import annotations

import pytest

from app.tasks.pdf.web_to_pdf import presets


@pytest.mark.parametrize("preset_name", ["minimal", "github", "academic"])
def test_markdown_css_places_preset_after_base_css(preset_name: str):
    css = presets.markdown_css(
        size="A4",
        direction="portrait",
        margin_value="20mm",
        preset_name=preset_name,
    )

    base_idx = css.index(presets.BASE_CSS)
    preset_idx = css.index(presets.PRESET_CSS[preset_name])
    assert base_idx < preset_idx


@pytest.mark.parametrize("preset_name", ["minimal", "github", "academic"])
def test_markdown_css_places_page_rule_and_user_css_after_preset(preset_name: str):
    user_css = "body { color: #123456; } @page { size: A5; margin: 5mm; }"
    css = presets.markdown_css(
        size="A4",
        direction="portrait",
        margin_value="20mm",
        preset_name=preset_name,
        user_css=user_css,
    )

    base_idx = css.index(presets.BASE_CSS)
    preset_idx = css.index(presets.PRESET_CSS[preset_name])
    page_idx = css.index("@page { size: A4 portrait; margin: 20mm; }")
    user_idx = css.index(user_css)

    assert base_idx < preset_idx < page_idx < user_idx


def test_markdown_css_preset_overrides_follow_base_rules():
    minimal_css = presets.markdown_css(
        size="A4",
        direction="portrait",
        margin_value="20mm",
        preset_name="minimal",
    )
    assert minimal_css.index("color: #1f2328;") < minimal_css.index("color: #111;")
    assert minimal_css.index("color: #0969da;") < minimal_css.index("a { color: #111; }")
    assert minimal_css.index("background: #f6f8fa;") < minimal_css.index(
        "pre { background: #f7f7f7; border-color: #ddd; }"
    )

    academic_css = presets.markdown_css(
        size="A4",
        direction="portrait",
        margin_value="20mm",
        preset_name="academic",
    )
    assert academic_css.index('font-family: "Noto Sans"') < academic_css.index(
        'font-family: "Noto Serif"'
    )
    assert academic_css.index("line-height: 1.5;") < academic_css.index("line-height: 1.55;")
    assert academic_css.index("p { margin: 0 0 0.75em; }") < academic_css.index(
        "p { margin-bottom: 0.4em; text-indent: 1.5em; }"
    )
