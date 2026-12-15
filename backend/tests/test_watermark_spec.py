"""Unit tests for the pure leaf module ``app.tasks.watermark_spec``."""

from __future__ import annotations

import ast
import sys
from pathlib import Path

import pytest

from app.errors import InvalidRequest
from app.tasks import watermark_spec
from app.tasks.watermark_spec import (
    WATERMARK_FONTS,
    WATERMARK_MARGIN,
    WATERMARK_POSITIONS,
    parse_hex_color,
    parse_hex_rgb,
    resolve_watermark_coords,
    tile_centers,
    validate_watermark_font,
)


def test_watermark_spec_is_pure_leaf_module():
    """watermark_spec.py must import only Python stdlib modules and app.errors."""
    source = (
        Path(__file__).resolve().parent.parent / "app" / "tasks" / "watermark_spec.py"
    ).read_text(encoding="utf-8")
    tree = ast.parse(source)

    top_level_imports: set[str] = set()
    full_imports: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top_level_imports.add(alias.name.split(".")[0])
                full_imports.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            top_level_imports.add(node.module.split(".")[0])
            full_imports.add(node.module)

    for forbidden in ("pypdf", "reportlab", "PIL", "fastapi", "starlette"):
        assert forbidden not in top_level_imports

    for mod in full_imports:
        top = mod.split(".")[0]
        assert top in sys.stdlib_module_names or mod == "app.errors", (
            f"unexpected import in watermark_spec.py: {mod}"
        )


def test_watermark_positions_and_margin():
    assert WATERMARK_POSITIONS == frozenset(
        {
            "top-left",
            "top-center",
            "top-right",
            "middle-left",
            "center",
            "middle-right",
            "bottom-left",
            "bottom-center",
            "bottom-right",
        }
    )
    assert WATERMARK_MARGIN == 0.05


def test_watermark_fonts_parity_with_image_font_candidates():
    from app.tasks import image_tasks

    assert WATERMARK_FONTS == frozenset(image_tasks._WATERMARK_FONT_CANDIDATES)
    assert image_tasks.IMAGE_WATERMARK_FONTS is WATERMARK_FONTS


def test_validate_watermark_font_accepts_all_and_rejects_unknown():
    for font in WATERMARK_FONTS:
        assert validate_watermark_font(font) == font

    with pytest.raises(InvalidRequest) as exc_info:
        validate_watermark_font("ComicSans")
    assert exc_info.value.detail == (
        "Invalid font name. Choose one of: " + ", ".join(sorted(WATERMARK_FONTS)) + "."
    )


@pytest.mark.parametrize(
    ("raw", "expected_hex", "expected_rgb"),
    [
        ("#abc", "#AABBCC", (0xAA, 0xBB, 0xCC)),
        ("  #0f8  ", "#00FF88", (0x00, 0xFF, 0x88)),
        ("#1e3a8a", "#1E3A8A", (0x1E, 0x3A, 0x8A)),
        ("#FFFFFF", "#FFFFFF", (255, 255, 255)),
        ("#000000", "#000000", (0, 0, 0)),
    ],
)
def test_hex_color_parsing_valid(raw: str, expected_hex: str, expected_rgb: tuple[int, int, int]):
    assert parse_hex_color(raw) == expected_hex
    assert parse_hex_rgb(raw) == expected_rgb


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "   ",
        "red",
        "#",
        "#12",
        "#1234",
        "#12345",
        "#1234567",
        "#GGGGGG",
        "#ggg",
        "123456",
        "abc",
    ],
)
def test_hex_color_parsing_invalid(raw: str):
    assert parse_hex_color(raw) is None
    assert parse_hex_rgb(raw) is None


@pytest.mark.parametrize(
    ("position", "expected_pdf", "expected_pillow"),
    [
        ("top-left", (150.0, 330.0), (150.0, 70.0)),
        ("top-center", (500.0, 330.0), (500.0, 70.0)),
        ("top-right", (850.0, 330.0), (850.0, 70.0)),
        ("middle-left", (150.0, 200.0), (150.0, 200.0)),
        ("center", (500.0, 200.0), (500.0, 200.0)),
        ("middle-right", (850.0, 200.0), (850.0, 200.0)),
        ("bottom-left", (150.0, 70.0), (150.0, 330.0)),
        ("bottom-center", (500.0, 70.0), (500.0, 330.0)),
        ("bottom-right", (850.0, 70.0), (850.0, 330.0)),
    ],
)
def test_resolve_watermark_coords_both_origins(
    position: str,
    expected_pdf: tuple[float, float],
    expected_pillow: tuple[float, float],
):
    # width=1000 -> margin_x=50, box_w=200 -> left=150, center=500, right=850
    # height=400 -> margin_y=20, box_h=100 -> near_edge=70, center=200, far_edge=330
    assert (
        resolve_watermark_coords(position, 1000.0, 400.0, 200.0, 100.0, y_origin_top=False)
        == expected_pdf
    )
    assert (
        resolve_watermark_coords(position, 1000.0, 400.0, 200.0, 100.0, y_origin_top=True)
        == expected_pillow
    )


@pytest.mark.parametrize("y_origin_top", [False, True])
def test_resolve_watermark_coords_clamps_oversized_box_to_center(y_origin_top: bool):
    for position in WATERMARK_POSITIONS:
        assert resolve_watermark_coords(
            position, 200.0, 100.0, 400.0, 200.0, y_origin_top=y_origin_top
        ) == (100.0, 50.0)


def test_tile_centers_default_3x3_and_custom_grid():
    centers = tile_centers(300.0, 600.0)
    assert len(centers) == 9
    assert centers == [
        (50.0, 100.0),
        (150.0, 100.0),
        (250.0, 100.0),
        (50.0, 300.0),
        (150.0, 300.0),
        (250.0, 300.0),
        (50.0, 500.0),
        (150.0, 500.0),
        (250.0, 500.0),
    ]

    custom = tile_centers(200.0, 100.0, cols=2, rows=1)
    assert custom == [(50.0, 50.0), (150.0, 50.0)]


def test_public_reexports_stay_intact():
    import app.tasks as tasks_pkg
    import app.tasks.pdf as pdf_pkg
    from app.tasks.pdf import annotate, annotate_spec

    assert annotate_spec.WATERMARK_POSITIONS is watermark_spec.WATERMARK_POSITIONS
    assert annotate.WATERMARK_POSITIONS is watermark_spec.WATERMARK_POSITIONS
    assert annotate.WATERMARK_MARGIN == watermark_spec.WATERMARK_MARGIN
    assert annotate.WATERMARK_FONTS is watermark_spec.WATERMARK_FONTS
    assert pdf_pkg.WATERMARK_FONTS is watermark_spec.WATERMARK_FONTS
    assert pdf_pkg.validate_watermark_font is watermark_spec.validate_watermark_font
    assert tasks_pkg.validate_watermark_font is watermark_spec.validate_watermark_font
    assert tasks_pkg.validate_image_watermark_font is watermark_spec.validate_watermark_font
    assert callable(tasks_pkg.resolve_watermark_color)
    assert callable(tasks_pkg.resolve_image_watermark_color)
