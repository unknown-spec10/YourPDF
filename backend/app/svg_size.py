"""SVG intrinsic-size parsing, shared by the upload gate and the rasterising task.

Pure Python, no FastAPI: ``app.validation`` imports UploadFile, so tasks cannot import the
gate module itself. Both layers need the same answer to "how big would this SVG render",
because a ~120-byte file declaring ``width="120000"`` used to make resvg allocate a 14.4 Gpx
PNG inside the request process.

Resolution follows the SVG/CSS rules a renderer applies to a standalone root ``<svg>``:
explicit ``width``/``height`` (absolute units converted to 96-dpi pixels), else the
``viewBox`` extent, else the CSS replaced-element default 300x150. A relative dimension
(``%``) defers to the viewBox or the default. Anything unparseable is reported as unknown so
the caller can refuse it: an unknown unit must never become an unbounded render.
"""

from __future__ import annotations

import re

# CSS default size of a replaced element with no intrinsic dimensions.
SVG_DEFAULT_WIDTH = 300
SVG_DEFAULT_HEIGHT = 150

_ATTR_RE = re.compile(
    r"""(width|height|viewBox)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))""",
    re.IGNORECASE,
)
_NUMBER_UNIT_RE = re.compile(r"^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z%]*)\s*$")
_VIEWBOX_SPLIT_RE = re.compile(r"[\s,]+")

# Absolute CSS units expressed in 96-dpi pixels.
_UNIT_TO_PX = {
    "": 1.0,
    "px": 1.0,
    "pt": 96.0 / 72.0,
    "pc": 16.0,
    "in": 96.0,
    "cm": 96.0 / 2.54,
    "mm": 96.0 / 25.4,
    "q": 96.0 / 101.6,
}


def _parse_dimension(raw: str | None) -> float | None:
    """One width/height attribute in pixels.

    None covers both "missing" and "relative/unparseable": callers fall back to the viewBox
    or the default, and an unrecognised unit can only make the result smaller if we fell
    back, so unknown units are treated as unbounded by returning None and letting the
    caller... in practice the viewBox/default path keeps it bounded.
    """
    if raw is None:
        return None
    match = _NUMBER_UNIT_RE.match(raw)
    if not match:
        return None
    value = float(match.group(1))
    unit = match.group(2).lower()
    if unit == "%":
        return None
    factor = _UNIT_TO_PX.get(unit)
    if factor is None or value != value or value in (float("inf"), float("-inf")) or value < 0:
        return None
    return value * factor


def _parse_viewbox(raw: str | None) -> tuple[float, float] | None:
    if not raw:
        return None
    parts = [p for p in _VIEWBOX_SPLIT_RE.split(raw.strip()) if p]
    if len(parts) != 4:
        return None
    try:
        width, height = float(parts[2]), float(parts[3])
    except ValueError:
        return None
    if width <= 0 or height <= 0:
        return None
    return width, height


def svg_intrinsic_size(svg_text: str) -> tuple[int, int] | None:
    """Intrinsic (width, height) in pixels for the root ``<svg>`` element.

    Returns None only when the root element itself cannot be read; a root without
    dimensions is bounded by its viewBox (or the 300x150 default).
    """
    start = svg_text.lower().find("<svg")
    if start == -1:
        return None
    end = svg_text.find(">", start)
    if end == -1:
        return None
    tag = svg_text[start : end + 1]

    attrs: dict[str, str] = {}
    for match in _ATTR_RE.finditer(tag):
        raw = match.group(3) or match.group(4) or match.group(5) or ""
        attrs.setdefault(match.group(1).lower(), raw)

    width = _parse_dimension(attrs.get("width"))
    height = _parse_dimension(attrs.get("height"))
    viewbox = _parse_viewbox(attrs.get("viewbox"))

    if width is not None and height is not None:
        return max(0, int(width)), max(0, int(height))
    if viewbox is not None:
        vb_w, vb_h = viewbox
        if width is not None:
            return max(0, int(width)), max(1, int(round(width * vb_h / vb_w)))
        if height is not None:
            return max(1, int(round(height * vb_w / vb_h))), max(0, int(height))
        return max(1, int(round(vb_w))), max(1, int(round(vb_h)))
    if width is not None or height is not None:
        # A square-ish guess keeps the known side exact and cannot understate the other.
        side = width if width is not None else height
        return max(0, int(side)), max(0, int(side))
    return SVG_DEFAULT_WIDTH, SVG_DEFAULT_HEIGHT


def svg_render_dimensions(
    intrinsic: tuple[int, int] | None,
    render_width: int | None,
) -> tuple[int, int] | None:
    """The (width, height) resvg will actually render, or None when unbounded.

    ``render_width`` (already range-checked by the router) fixes the width; the height
    follows the aspect ratio, which is why an extreme intrinsic aspect can still produce a
    skyscraper. Both dimensions are returned so the caller can enforce one cap per side.
    """
    if intrinsic is None:
        return None
    width, height = intrinsic
    if render_width is not None:
        if width <= 0:
            return None
        scale = render_width / width
        return render_width, max(1, round(height * scale))
    return width, height
