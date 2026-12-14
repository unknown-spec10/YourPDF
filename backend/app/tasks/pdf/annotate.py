"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import contextlib
import io
import logging
import math
import os
import re
import uuid
from collections import OrderedDict

from pypdf import PdfReader, PdfWriter, Transformation

from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_reader
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import _parse_watermark_pages

logger = logging.getLogger(__name__)


# Fraction of the page kept clear around the rotated text box.
WATERMARK_MARGIN = 0.05
# Below this the mark is unreadable, so oversized text is allowed to clip instead.
MIN_WATERMARK_FONT_SIZE = 6.0
# Cap per-request overlay cache entries so a PDF with many distinct page sizes
# cannot retain unbounded parsed overlay PageObjects (especially sign overlays,
# where each entry embeds the signature PNG XObject).
MAX_OVERLAY_CACHE_ENTRIES = 64
# Bound decoded signature image dimensions before RGBA conversion (matching
# watermark_pdf_task) so large uploads cannot allocate huge full-size RGBA buffers.
MAX_SIGN_IMAGE_SIDE = 2000

WATERMARK_POSITIONS = {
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

WATERMARK_COLORS = {
    "red": "#DC2626",
    "green": "#16A34A",
    "blue": "#2563EB",
    "gray": "#808080",
    "black": "#111111",
}

WATERMARK_FONTS = frozenset(
    {
        "Helvetica",
        "Helvetica-Bold",
        "Helvetica-Oblique",
        "Helvetica-BoldOblique",
        "Times-Roman",
        "Times-Bold",
        "Times-Italic",
        "Times-BoldItalic",
        "Courier",
        "Courier-Bold",
        "Courier-Oblique",
        "Courier-BoldOblique",
    }
)

_HEX_COLOR_3_RE = re.compile(r"^#[0-9a-fA-F]{3}$")
_HEX_COLOR_6_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def resolve_watermark_color(color: str) -> str:
    """Resolve a preset watermark color name or #RGB/#RRGGBB hex string to #RRGGBB."""
    cleaned = (color or "").strip()
    preset = WATERMARK_COLORS.get(cleaned.lower())
    if preset is not None:
        return preset
    if _HEX_COLOR_3_RE.fullmatch(cleaned):
        return ("#" + "".join(ch * 2 for ch in cleaned[1:])).upper()
    if _HEX_COLOR_6_RE.fullmatch(cleaned):
        return cleaned.upper()
    raise InvalidRequest(
        "Invalid color. Choose red, green, blue, gray, black, or a #RGB/#RRGGBB hex color."
    )


def validate_watermark_font(font_name: str) -> str:
    """Validate that a watermark font name is one of the 12 standard PDF Type 1 fonts."""
    if font_name not in WATERMARK_FONTS:
        raise InvalidRequest(
            "Invalid font name. Choose one of: " + ", ".join(sorted(WATERMARK_FONTS)) + "."
        )
    return font_name


def _watermark_font_size(text, font_size, width, height, rotation, font_name="Helvetica"):
    """Largest size <= ``font_size`` whose rotated text box fits inside the page.

    ``drawCentredString`` has no layout of its own: a long mark at 48 pt runs past the
    page edge and the viewer clips it. A watermark is decorative, so shrinking beats
    clipping.
    """
    if not text:
        return font_size

    from reportlab.pdfbase.pdfmetrics import stringWidth

    angle = math.radians(rotation % 360)
    cos_a, sin_a = abs(math.cos(angle)), abs(math.sin(angle))
    text_width = stringWidth(text, font_name, font_size)
    # Standard Type 1 ascender + descender is roughly 1.2 em; the baseline sits at the centre.
    text_height = font_size * 1.2
    box_width = text_width * cos_a + text_height * sin_a
    box_height = text_width * sin_a + text_height * cos_a
    available_width = max(1.0, width * (1.0 - 2 * WATERMARK_MARGIN))
    available_height = max(1.0, height * (1.0 - 2 * WATERMARK_MARGIN))
    scale = min(1.0, available_width / box_width, available_height / box_height)
    return max(MIN_WATERMARK_FONT_SIZE, round(font_size * scale, 2))


def _resolve_watermark_coords(
    position: str,
    width: float,
    height: float,
    box_width: float,
    box_height: float,
) -> tuple[float, float]:
    """Return the PDF (x, y) draw center for one of the 9 grid anchors."""
    margin_x = width * WATERMARK_MARGIN
    margin_y = height * WATERMARK_MARGIN

    if "left" in position:
        x = min(width / 2.0, margin_x + box_width / 2.0)
    elif "right" in position:
        x = max(width / 2.0, width - margin_x - box_width / 2.0)
    else:
        x = width / 2.0

    if "top" in position:
        y = max(height / 2.0, height - margin_y - box_height / 2.0)
    elif "bottom" in position:
        y = min(height / 2.0, margin_y + box_height / 2.0)
    else:
        y = height / 2.0

    return x, y


def _tile_centers(
    width: float, height: float, cols: int = 3, rows: int = 3
) -> list[tuple[float, float]]:
    """Return evenly spaced grid centers for mosaic tiling."""
    cell_w = width / cols
    cell_h = height / rows
    centers: list[tuple[float, float]] = []
    for row in range(rows):
        cy = (row + 0.5) * cell_h
        for col in range(cols):
            cx = (col + 0.5) * cell_w
            centers.append((cx, cy))
    return centers


def create_watermark_pdf(
    output_path,
    text="",
    page_size=(612.0, 792.0),
    color="gray",
    opacity=0.3,
    rotation=45,
    font_size=48,
    *,
    font_name: str = "Helvetica",
    image_bytes: bytes | None = None,
    image_size: tuple[int, int] | None = None,
    position: str = "center",
    tile: bool = False,
    image_scale: float = 0.25,
):
    """Draw one watermark overlay (text or RGBA image) sized and positioned for ``page_size``.

    When ``image_bytes`` and ``image_size`` are supplied, the image watermark
    takes precedence over ``text``.
    """
    from reportlab.lib.colors import HexColor
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from reportlab.pdfgen import canvas

    width, height = page_size
    angle = math.radians(rotation % 360)
    cos_a, sin_a = abs(math.cos(angle)), abs(math.sin(angle))

    c = canvas.Canvas(output_path, pagesize=(width, height))

    if image_bytes is not None and image_size is not None:
        src_w, src_h = image_size
        aspect = float(src_h) / float(src_w) if src_w > 0 else 1.0
        img_w = max(1.0, width * float(image_scale))
        img_h = img_w * aspect
        max_h = height * (1.0 - 2 * WATERMARK_MARGIN)
        if not tile and img_h > max_h:
            img_h = max_h
            img_w = img_h / aspect if aspect > 0 else img_w
        if tile:
            # Mosaic tiles are cell-sized by definition; without this clamp a
            # scale of 1.0 draws page-width images at all nine centres.
            max_tile_w = width / 3.0
            max_tile_h = height / 3.0
            if img_w > max_tile_w:
                img_w = max_tile_w
                img_h = img_w * aspect
            if img_h > max_tile_h:
                img_h = max_tile_h
                img_w = img_h / aspect if aspect > 0 else img_w

        box_w = img_w * cos_a + img_h * sin_a
        box_h = img_w * sin_a + img_h * cos_a
        centers = (
            _tile_centers(width, height)
            if tile
            else [_resolve_watermark_coords(position, width, height, box_w, box_h)]
        )
        img_reader = ImageReader(io.BytesIO(image_bytes))
        for cx, cy in centers:
            c.saveState()
            c.translate(cx, cy)
            c.rotate(rotation)
            c.drawImage(
                img_reader,
                -img_w / 2.0,
                -img_h / 2.0,
                width=img_w,
                height=img_h,
                mask="auto",
            )
            c.restoreState()
    else:
        resolved_font = validate_watermark_font(font_name)
        hex_color = resolve_watermark_color(color)
        fit_w = width / 3.0 if tile else width
        fit_h = height / 3.0 if tile else height
        effective_size = _watermark_font_size(
            text, font_size, fit_w, fit_h, rotation, font_name=resolved_font
        )
        text_width = stringWidth(text, resolved_font, effective_size) if text else 0.0
        text_height = effective_size * 1.2
        box_w = text_width * cos_a + text_height * sin_a
        box_h = text_width * sin_a + text_height * cos_a
        centers = (
            _tile_centers(width, height)
            if tile
            else [_resolve_watermark_coords(position, width, height, box_w, box_h)]
        )
        for cx, cy in centers:
            c.saveState()
            c.translate(cx, cy)
            c.rotate(rotation)
            c.setFillAlpha(opacity)
            c.setFillColor(HexColor(hex_color))
            c.setFont(resolved_font, effective_size)
            c.drawCentredString(0, 0, text)
            c.restoreState()

    c.save()


PAGE_NUMBER_POSITIONS = frozenset(
    {"bottom-left", "bottom-center", "bottom-right", "top-left", "top-center", "top-right"}
)
PAGE_NUMBER_MODES = frozenset({"single", "facing"})
PAGE_NUMBER_FONTS = frozenset(
    {"Helvetica", "Helvetica-Bold", "Times-Roman", "Times-Bold", "Courier", "Courier-Bold"}
)
PAGE_NUMBER_COLORS = {
    "gray": "#808080",
    "black": "#000000",
    "dark-blue": "#1E3A8A",
    "blue": "#1D4ED8",
    "red": "#B91C1C",
}


def resolve_page_number_position(
    position: str,
    page_number: int,
    page_mode: str = "single",
) -> str:
    """Return the effective page-number position for a 1-based document page.

    In ``facing`` mode, even document pages mirror ``left`` and ``right`` while
    ``center`` positions remain unchanged.
    """
    if (page_mode or "single").strip().lower() == "facing" and page_number % 2 == 0:
        if position.endswith("-left"):
            return f"{position[:-5]}-right"
        if position.endswith("-right"):
            return f"{position[:-6]}-left"
    return position


def validate_page_number_options(
    position: str = "bottom-center",
    skip_first: int = 0,
    start_number: int = 1,
    format_template: str = "Page {n} of {total}",
    font_name: str = "Helvetica",
    font_size: int = 10,
    color: str = "gray",
    margin: float = 36.0,
    page_mode: str = "single",
) -> tuple[str, str]:
    """Validate page-number options and return normalized ``(color_key, template)``."""
    if position not in PAGE_NUMBER_POSITIONS:
        raise InvalidRequest("Invalid page number position.")
    mode_key = (page_mode or "").strip().lower()
    if mode_key not in PAGE_NUMBER_MODES:
        raise InvalidRequest(
            f"Invalid page mode '{page_mode}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_MODES))}."
        )
    if skip_first < 0:
        raise InvalidRequest("skip_first must be 0 or greater.")
    if start_number < 1 or start_number > 1_000_000:
        raise InvalidRequest("start_number must be between 1 and 1,000,000.")
    if not isinstance(format_template, str) or not format_template.strip():
        raise InvalidRequest("Format template cannot be empty.")
    if len(format_template) > 80:
        raise InvalidRequest("Format template must be 80 characters or fewer.")
    if font_name not in PAGE_NUMBER_FONTS:
        raise InvalidRequest(
            f"Invalid font '{font_name}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_FONTS))}."
        )
    if font_size < 6 or font_size > 72:
        raise InvalidRequest("Invalid font size. Must be between 6 and 72.")
    color_key = (color or "").strip().lower()
    if color_key not in PAGE_NUMBER_COLORS:
        raise InvalidRequest(
            f"Invalid color '{color}'. Choose one of: {', '.join(sorted(PAGE_NUMBER_COLORS))}."
        )
    margin_val = float(margin)
    if not math.isfinite(margin_val) or not (6.0 <= margin_val <= 144.0):
        raise InvalidRequest("Invalid margin. Must be between 6 and 144 points.")
    return color_key, format_template


def _format_page_number(template: str, current_page: int, total_pages: int) -> str:
    """Substitute ``{n}`` and ``{total}`` without interpreting other braces."""
    return template.replace("{n}", str(current_page)).replace("{total}", str(total_pages))


def _draw_page_number(
    c,
    width,
    height,
    current_page,
    total_pages,
    position,
    *,
    format_template: str = "Page {n} of {total}",
    font_name: str = "Helvetica",
    font_size: int = 10,
    color: str = "gray",
    margin: float = 36.0,
):
    from reportlab.lib.colors import HexColor

    c.setFont(font_name, font_size)
    c.setFillColor(HexColor(PAGE_NUMBER_COLORS.get((color or "gray").lower(), "#808080")))

    text = _format_page_number(format_template, current_page, total_pages)
    m = float(margin)
    x = width / 2.0
    y = m

    if "top" in position:
        y = height - m

    if "left" in position:
        x = m
        align = "left"
    elif "right" in position:
        x = width - m
        align = "right"
    else:
        x = width / 2.0
        align = "center"

    if align == "left":
        c.drawString(x, y, text)
    elif align == "right":
        c.drawRightString(x, y, text)
    else:
        c.drawCentredString(x, y, text)


def create_page_number_pdf(
    output_path,
    width,
    height,
    current_page,
    total_pages,
    position,
    *,
    format_template: str = "Page {n} of {total}",
    font_name: str = "Helvetica",
    font_size: int = 10,
    color: str = "gray",
    margin: float = 36.0,
):
    from reportlab.pdfgen import canvas

    c = canvas.Canvas(output_path, pagesize=(width, height))
    _draw_page_number(
        c,
        width,
        height,
        current_page,
        total_pages,
        position,
        format_template=format_template,
        font_name=font_name,
        font_size=font_size,
        color=color,
        margin=margin,
    )
    c.save()


def watermark_pdf_task(
    file_path: str,
    text: str = "",
    color: str = "gray",
    opacity: float = 0.3,
    rotation: int = 45,
    font_size: int = 48,
    pages: str = "all",
    original_filename: str | None = None,
    *,
    font_name: str = "Helvetica",
    image_path: str | None = None,
    position: str = "center",
    tile: bool = False,
    layer: str = "over",
    image_scale: float = 0.25,
) -> FileArtifact:
    """Apply a text or image watermark to selected PDF pages and return a FileArtifact.

    When both ``image_path`` and ``text`` are provided, ``image_path`` takes
    precedence over ``text``.
    """
    logger.info(f"Starting PDF watermarking task for {file_path}")

    file_path = resolve_path(file_path)
    resolved_image_path = resolve_path(image_path) if image_path else None

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"watermarked_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        image_bytes: bytes | None = None
        image_size: tuple[int, int] | None = None
        if resolved_image_path is not None:
            if not os.path.exists(resolved_image_path):
                raise InvalidRequest(
                    status_code=400, detail="Watermark image is invalid or unreadable."
                )
            try:
                from PIL import Image as PILImage, ImageOps as PILImageOps

                with PILImage.open(resolved_image_path) as im:
                    # Bound decode memory BEFORE full-size RGBA ops: an 8000x8000
                    # PNG (router allows <=5MB at 8000px) fully decoded + converted
                    # + split/merge held multiple ~256MB buffers at once on the
                    # one-job-at-a-time instance. Draft-decode (JPEG) + thumbnail to
                    # display relevance (<=2000px per side — the watermark never
                    # renders larger than a page) before transposing EXIF / RGBA.
                    with contextlib.suppress(Exception):
                        im.draft("RGB", (2000, 2000))
                    im.load()
                    src_w, src_h = im.size
                    if src_w <= 0 or src_h <= 0:
                        raise ValueError("empty image")
                    im.thumbnail((2000, 2000), PILImage.Resampling.LANCZOS)
                    oriented = PILImageOps.exif_transpose(im)
                    try:
                        rgba = oriented.convert("RGBA")
                    finally:
                        if oriented is not im:
                            oriented.close()
                    # Scale alpha in place via the band (no split/merge copies).
                    alpha = rgba.getchannel("A")
                    rgba.putalpha(alpha.point(lambda p: int(round(p * float(opacity)))))
                    png_buf = io.BytesIO()
                    rgba.save(png_buf, format="PNG")
                    image_bytes = png_buf.getvalue()
                    image_size = rgba.size
            except DomainError:
                raise
            except Exception:
                raise InvalidRequest(
                    status_code=400, detail="Watermark image is invalid or unreadable."
                )

        reader = PdfReader(file_path)
        # pypdf raises deep inside page access for encrypted input, which surfaced as an opaque
        # 500 instead of telling the user to unlock the file first.
        if reader.is_encrypted:
            raise InvalidRequest(
                "This PDF is password-protected. Unlock it first, then watermark it."
            )

        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        total_pages = len(reader.pages)
        # Watermark rewrites every source page into the output PDF even for a subset selection,
        # so its work is proportional to the full document rather than just the overlaid pages.
        validate_source_pages(total_pages)
        target_indices = set(_parse_watermark_pages(pages, total_pages))
        merge_over = layer == "over"

        writer = PdfWriter()
        overlay_cache = OrderedDict()
        for idx, page in enumerate(reader.pages):
            out_page = writer.add_page(page)
            if idx in target_indices:
                # The overlay used to be a Letter page merged with no transform. That put the
                # mark 25 pt below centre on A4 and left it in Letter's centre on larger or
                # landscape pages. Build one overlay per unique displayed size, and un-rotate
                # it for pages carrying /Rotate (same corner math as sign_pdf_task).
                rotation_deg = float(out_page.rotation or 0) % 360
                box = out_page.cropbox if "/CropBox" in out_page else out_page.mediabox
                x0, y0 = float(box.left), float(box.bottom)
                page_width, page_height = float(box.width), float(box.height)
                if rotation_deg % 180 == 90:
                    disp_w, disp_h = page_height, page_width
                else:
                    disp_w, disp_h = page_width, page_height

                size_key = (disp_w, disp_h)
                overlay_page = overlay_cache.get(size_key)
                if overlay_page is not None:
                    overlay_cache.move_to_end(size_key)
                else:
                    overlay_buffer = io.BytesIO()
                    create_watermark_pdf(
                        overlay_buffer,
                        text,
                        size_key,
                        color,
                        opacity,
                        rotation,
                        font_size,
                        font_name=font_name,
                        image_bytes=image_bytes,
                        image_size=image_size,
                        position=position,
                        tile=tile,
                        image_scale=image_scale,
                    )
                    overlay_buffer.seek(0)
                    overlay_page = PdfReader(overlay_buffer).pages[0]
                    if MAX_OVERLAY_CACHE_ENTRIES > 0:
                        while len(overlay_cache) >= MAX_OVERLAY_CACHE_ENTRIES:
                            overlay_cache.popitem(last=False)
                        overlay_cache[size_key] = overlay_page

                if rotation_deg == 0:
                    out_page.merge_page(overlay_page, over=merge_over)
                else:
                    rad = math.radians(rotation_deg)
                    cos_a = math.cos(rad)
                    sin_a = math.sin(rad)
                    corners = ((0, 0), (disp_w, 0), (disp_w, disp_h), (0, disp_h))
                    xs = [x * cos_a - y * sin_a for x, y in corners]
                    ys = [x * sin_a + y * cos_a for x, y in corners]
                    transform = (
                        Transformation().rotate(rotation_deg).translate(x0 - min(xs), y0 - min(ys))
                    )
                    out_page.merge_transformed_page(overlay_page, transform, over=merge_over)

        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name("watermarked", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    except Exception as e:
        logger.error(f"Watermark task failed: {e}")
        raise e
    finally:
        cleanup_paths(*(p for p in (file_path, resolved_image_path) if p))
        if not keep_output:
            cleanup_paths(output_path)


MAX_SIGN_PLACEMENTS = 100
MAX_SIGN_ASSETS = 10
MAX_SIGN_TEXT_LEN = 200
VALID_SIGN_FIELD_TYPES = frozenset({"signature", "initials", "date", "text", "checkmark"})
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _format_sign_date(dt) -> str:
    """Format like "Oct 5, 2026" (no leading zero on day)."""
    return f"{dt.strftime('%b')} {dt.day}, {dt.year}"


def _finite_float(value, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InvalidRequest(f"Invalid {name}. Must be a finite number.")
    fval = float(value)
    if not math.isfinite(fval):
        raise InvalidRequest(f"Invalid {name}. Must be a finite number.")
    return fval


def _strict_int(value, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidRequest(f"Invalid {name}. Must be an integer.")
    return value


def validate_sign_placements(
    raw_placements,
    asset_count: int,
    total_pages: int | None = None,
) -> list[dict]:
    """Validate and normalize a JSON placements manifest for POST /api/sign."""
    from datetime import datetime

    if not isinstance(raw_placements, list) or len(raw_placements) == 0:
        raise InvalidRequest("Placements must be a non-empty JSON array.")
    if len(raw_placements) > MAX_SIGN_PLACEMENTS:
        raise InvalidRequest(
            f"Too many placements ({len(raw_placements)}). Maximum is {MAX_SIGN_PLACEMENTS}."
        )
    if asset_count > MAX_SIGN_ASSETS:
        raise InvalidRequest(
            f"Too many signature assets ({asset_count}). Maximum is {MAX_SIGN_ASSETS}."
        )

    normalized: list[dict] = []
    for i, item in enumerate(raw_placements):
        if not isinstance(item, dict):
            raise InvalidRequest(f"Placement #{i + 1} must be an object.")

        field_type = item.get("type")
        if field_type not in VALID_SIGN_FIELD_TYPES:
            raise InvalidRequest(
                f"Placement #{i + 1} has invalid type '{field_type}'. "
                "Must be one of: signature, initials, date, text, checkmark."
            )

        page = _strict_int(item.get("page"), f"placement #{i + 1} page")
        if page < 1:
            raise InvalidRequest(f"Placement #{i + 1} page must be >= 1.")
        if total_pages is not None and page > total_pages:
            raise InvalidRequest(
                f"Placement #{i + 1} page {page} out of range: file has {total_pages} pages."
            )

        cx = _finite_float(item.get("cx"), f"placement #{i + 1} cx")
        cy = _finite_float(item.get("cy"), f"placement #{i + 1} cy")
        if not (0.0 <= cx <= 100.0):
            raise InvalidRequest(f"Placement #{i + 1} cx must be between 0 and 100.")
        if not (0.0 <= cy <= 100.0):
            raise InvalidRequest(f"Placement #{i + 1} cy must be between 0 and 100.")

        rotation = _finite_float(item.get("rotation", 0.0), f"placement #{i + 1} rotation")
        if not (-360.0 <= rotation <= 360.0):
            raise InvalidRequest(
                f"Placement #{i + 1} rotation must be between -360 and 360 degrees."
            )

        color = item.get("color", "#111827")
        if not isinstance(color, str) or not _HEX_COLOR_RE.match(color):
            raise InvalidRequest(
                f"Placement #{i + 1} color must be a 6-digit hex color like #1E3A8A."
            )

        entry: dict = {
            "type": field_type,
            "page": page,
            "cx": cx,
            "cy": cy,
            "rotation": rotation,
            "color": color,
        }

        if field_type in ("signature", "initials"):
            asset_index = _strict_int(item.get("asset_index"), f"placement #{i + 1} asset_index")
            if not (0 <= asset_index < asset_count):
                raise InvalidRequest(
                    f"Placement #{i + 1} asset_index {asset_index} is out of range "
                    f"(uploaded {asset_count} asset(s))."
                )
            default_w = 24.0 if field_type == "signature" else 12.0
            width = _finite_float(item.get("width", default_w), f"placement #{i + 1} width")
            if not (0.0 < width <= 100.0):
                raise InvalidRequest(
                    f"Placement #{i + 1} width must be between 0 and 100, excluding 0."
                )
            entry["asset_index"] = asset_index
            entry["width"] = width
        elif field_type in ("date", "text"):
            raw_text = item.get("text", "")
            if raw_text is None:
                raw_text = ""
            if not isinstance(raw_text, str):
                raise InvalidRequest(f"Placement #{i + 1} text must be a string.")
            text = raw_text.strip()
            if field_type == "date" and not text:
                text = _format_sign_date(datetime.now())
            if field_type == "text" and not text:
                raise InvalidRequest(f"Placement #{i + 1} text cannot be empty.")
            if len(text) > MAX_SIGN_TEXT_LEN:
                raise InvalidRequest(
                    f"Placement #{i + 1} text is too long (max {MAX_SIGN_TEXT_LEN} characters)."
                )
            font_size = _finite_float(item.get("font_size", 12.0), f"placement #{i + 1} font_size")
            if not (6.0 <= font_size <= 72.0):
                raise InvalidRequest(f"Placement #{i + 1} font_size must be between 6 and 72.")
            entry["text"] = text
            entry["font_size"] = font_size
        elif field_type == "checkmark":
            if "width" in item and item["width"] is not None:
                width = _finite_float(item["width"], f"placement #{i + 1} width")
                if not (0.0 < width <= 50.0):
                    raise InvalidRequest(
                        f"Placement #{i + 1} checkmark width must be between 0 and 50."
                    )
                entry["width"] = width
            elif "font_size" in item and item["font_size"] is not None:
                font_size = _finite_float(item["font_size"], f"placement #{i + 1} font_size")
                if not (6.0 <= font_size <= 72.0):
                    raise InvalidRequest(
                        f"Placement #{i + 1} checkmark font_size must be between 6 and 72."
                    )
                entry["font_size"] = font_size
            else:
                entry["width"] = 3.5

        normalized.append(entry)

    return normalized


def _load_rgba_png(image_path: str, max_side: int = MAX_SIGN_IMAGE_SIDE) -> tuple[bytes, int, int]:
    """Decode an image file with Pillow, bound its size, and return (rgba_png_bytes, width, height)."""
    try:
        from PIL import Image as PILImage, ImageOps as PILImageOps

        with PILImage.open(image_path) as im:
            with contextlib.suppress(Exception):
                im.draft("RGB", (max_side, max_side))
            im.load()
            src_w, src_h = im.size
            if src_w <= 0 or src_h <= 0:
                raise ValueError("empty image")
            im.thumbnail((max_side, max_side), PILImage.Resampling.LANCZOS)
            oriented = PILImageOps.exif_transpose(im)
            rgba = None
            try:
                rgba = oriented.convert("RGBA")
                png_buf = io.BytesIO()
                rgba.save(png_buf, format="PNG")
                out_w, out_h = rgba.size
                return png_buf.getvalue(), out_w, out_h
            finally:
                if rgba is not None and rgba is not oriented and rgba is not im:
                    rgba.close()
                if oriented is not im:
                    oriented.close()
    except DomainError:
        raise
    except Exception:
        raise InvalidRequest(status_code=400, detail="Signature image is invalid or unreadable.")


def _merge_display_overlay(
    page,
    overlay_page,
    rot_norm: float,
    x0: float,
    y0: float,
    disp_w: float,
    disp_h: float,
) -> None:
    """Merge a display-space overlay page onto ``page``, handling non-zero /Rotate."""
    if rot_norm == 0:
        page.merge_page(overlay_page)
        return
    # Un-rotate overlay (DISPLAY -> unrotated) with corner math,
    # same pattern as rotate_pdf_task's arbitrary-angle path.
    rad = math.radians(rot_norm)
    cos_a = math.cos(rad)
    sin_a = math.sin(rad)
    corners = ((0, 0), (disp_w, 0), (disp_w, disp_h), (0, disp_h))
    # Transformation.rotate(+R) is CCW: x'=cos*x - sin*y, y'=sin*x + cos*y.
    xs = [x * cos_a - y * sin_a for x, y in corners]
    ys = [x * sin_a + y * cos_a for x, y in corners]
    tx = x0 - min(xs)
    ty = y0 - min(ys)
    transform = Transformation().rotate(rot_norm).translate(tx, ty)
    page.merge_transformed_page(overlay_page, transform)


def sign_pdf_task(
    file_path: str,
    signature_path: str | None = None,
    pages: str = "all",
    cx: float = 50.0,
    cy: float = 50.0,
    width: float = 25.0,
    rotation: float = 0.0,
    add_date: bool = False,
    date_text: str | None = None,
    date_size: float = 12.0,
    date_position: str = "below",
    original_filename: str | None = None,
    placements: list[dict] | None = None,
    asset_paths: list[str] | None = None,
) -> FileArtifact:
    """Overlay signature / multi-field placements onto PDF pages and return a FileArtifact.

    Supports both:
    - Legacy single-signature mode (``placements is None``) for backward compatibility.
    - Multi-field per-page mode (``placements`` list + optional ``asset_paths``) supporting
      ``signature``, ``initials``, ``date``, ``text``, and ``checkmark`` fields rendered onto
      one ReportLab overlay canvas per page.

    ``cx``/``cy`` are the CENTER of each box as percentages of the page's DISPLAYED
    dimensions measured from the TOP-LEFT; ``width`` is the box width as a percentage of
    the displayed page width (height follows the image aspect); ``rotation`` is degrees
    clockwise around the box center. Pages with a non-zero ``/Rotate`` get a corner-math
    un-rotation transform (same approach as ``rotate_pdf_task``); ``/Rotate`` 0 uses direct merge.
    """
    from datetime import datetime

    logger.info(f"Starting PDF signing task for {file_path}")

    file_path = resolve_path(file_path)
    resolved_sig_path = resolve_path(signature_path) if signature_path else None
    resolved_asset_paths = [resolve_path(p) for p in (asset_paths or [])]

    output_dir = os.path.dirname(file_path)
    output_filename = f"signed_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        if not os.path.exists(file_path):
            raise FileNotFoundError(f"Input file not found: {file_path}")

        from reportlab.lib.colors import HexColor
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas

        if placements is not None:
            reader = PdfReader(file_path)
            total_pages = len(reader.pages)
            validate_source_pages(total_pages)
            signatures_invalidated = has_digital_signature_reader(reader, file_path)
            validated = validate_sign_placements(
                placements,
                asset_count=len(resolved_asset_paths),
                total_pages=total_pages,
            )

            # Decode only referenced assets once and reuse one ImageReader per asset.
            referenced_assets = {p["asset_index"] for p in validated if "asset_index" in p}
            decoded_assets: dict[int, tuple[ImageReader, int, int]] = {}
            for asset_idx in referenced_assets:
                path = resolved_asset_paths[asset_idx]
                if not os.path.exists(path):
                    raise InvalidRequest(
                        status_code=400,
                        detail="Signature image is invalid or unreadable.",
                    )
                png_bytes, src_w, src_h = _load_rgba_png(path)
                decoded_assets[asset_idx] = (ImageReader(io.BytesIO(png_bytes)), src_w, src_h)

            by_page: dict[int, list[dict]] = {}
            for p in validated:
                by_page.setdefault(p["page"] - 1, []).append(p)

            writer = PdfWriter()
            for idx, page in enumerate(reader.pages):
                page_items = by_page.get(idx)
                if not page_items:
                    writer.add_page(page)
                    continue

                existing_rot = float(page.rotation or 0)
                rot_norm = existing_rot % 360

                box = page.cropbox if "/CropBox" in page else page.mediabox
                x0, y0 = float(box.left), float(box.bottom)
                x1, y1 = float(box.right), float(box.top)
                w = x1 - x0
                h = y1 - y0

                if rot_norm % 180 == 90:
                    disp_w, disp_h = h, w
                else:
                    disp_w, disp_h = w, h

                overlay_buf = io.BytesIO()
                c = canvas.Canvas(overlay_buf, pagesize=(disp_w, disp_h))

                for item in page_items:
                    x_center = item["cx"] / 100.0 * disp_w
                    y_center = disp_h - item["cy"] / 100.0 * disp_h
                    c.saveState()
                    c.translate(x_center, y_center)
                    c.rotate(-item["rotation"])

                    ftype = item["type"]
                    if ftype in ("signature", "initials"):
                        img_reader, src_w, src_h = decoded_assets[item["asset_index"]]
                        box_w = max(1.0, disp_w * item["width"] / 100.0)
                        box_h = box_w * (float(src_h) / float(src_w))
                        c.drawImage(
                            img_reader,
                            -box_w / 2.0,
                            -box_h / 2.0,
                            width=box_w,
                            height=box_h,
                            mask="auto",
                        )
                    elif ftype in ("date", "text"):
                        font_size = item["font_size"]
                        c.setFont("Helvetica", font_size)
                        c.setFillColor(HexColor(item["color"]))
                        c.drawCentredString(0, -font_size * 0.35, item["text"])
                    elif ftype == "checkmark":
                        if "width" in item:
                            size = max(6.0, disp_w * item["width"] / 100.0)
                        else:
                            size = float(item["font_size"])
                        c.setStrokeColor(HexColor(item["color"]))
                        c.setLineWidth(max(1.5, size * 0.14))
                        c.setLineCap(1)
                        c.setLineJoin(1)
                        path = c.beginPath()
                        path.moveTo(-0.38 * size, 0.02 * size)
                        path.lineTo(-0.10 * size, -0.28 * size)
                        path.lineTo(0.40 * size, 0.32 * size)
                        c.drawPath(path, stroke=1, fill=0)

                    c.restoreState()

                c.showPage()
                c.save()
                overlay_buf.seek(0)
                overlay_page = PdfReader(overlay_buf).pages[0]

                # Merge onto the writer-attached page (pypdf 7 removed
                # replace_contents(), which merging onto a reader page used).
                out_page = writer.add_page(page)
                _merge_display_overlay(out_page, overlay_page, rot_norm, x0, y0, disp_w, disp_h)

            decoded_assets.clear()
            with open(output_path, "wb") as f:
                writer.write(f)

            download_name = output_name("signed", original_filename, extension=".pdf")
            keep_output = True
            return FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
                metadata={"signatures_invalidated": signatures_invalidated},
            )

        # Legacy single-signature path
        if not resolved_sig_path or not os.path.exists(resolved_sig_path):
            raise InvalidRequest(
                status_code=400, detail="Signature image is invalid or unreadable."
            )

        # Defensive range checks (router enforces the same).
        if not (0 <= float(cx) <= 100):
            raise InvalidRequest(status_code=400, detail="Invalid cx. Must be between 0 and 100.")
        if not (0 <= float(cy) <= 100):
            raise InvalidRequest(status_code=400, detail="Invalid cy. Must be between 0 and 100.")
        if not (0 < float(width) <= 100):
            raise InvalidRequest(
                status_code=400, detail="Invalid width. Must be between 0 and 100, excluding 0."
            )
        if not (-360 <= float(rotation) <= 360):
            raise InvalidRequest(
                status_code=400,
                detail="Invalid rotation angle. Must be between -360 and 360 degrees.",
            )
        if date_position not in ("below", "above"):
            raise InvalidRequest(
                status_code=400, detail="Invalid date_position. Must be 'below' or 'above'."
            )
        if not (6 <= float(date_size) <= 40):
            raise InvalidRequest(
                status_code=400, detail="Invalid date_size. Must be between 6 and 40."
            )
        _date_text = (date_text or "").strip()
        if len(_date_text) > 100:
            raise InvalidRequest(
                status_code=400, detail="Date text is too long (max 100 characters)."
            )
        if not _date_text:
            _date_text = _format_sign_date(datetime.now())

        png_bytes, src_w, src_h = _load_rgba_png(resolved_sig_path)

        reader = PdfReader(file_path)
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        total_pages = len(reader.pages)
        # Signing rewrites every source page into the output PDF even for a subset selection,
        # so its work is proportional to the full document rather than just the signed pages.
        validate_source_pages(total_pages)
        target_indices = set(_parse_watermark_pages(pages, total_pages))

        writer = PdfWriter()
        img_reader = ImageReader(io.BytesIO(png_bytes)) if target_indices else None
        overlay_cache = OrderedDict()
        for idx, page in enumerate(reader.pages):
            out_page = writer.add_page(page)
            if idx not in target_indices:
                continue

            existing_rot = float(out_page.rotation or 0)
            rot_norm = existing_rot % 360

            box = out_page.cropbox if "/CropBox" in out_page else out_page.mediabox
            x0, y0 = float(box.left), float(box.bottom)
            x1, y1 = float(box.right), float(box.top)
            w = x1 - x0
            h = y1 - y0

            # DISPLAY space (swap for /Rotate 90/270).
            if rot_norm % 180 == 90:
                disp_w, disp_h = h, w
            else:
                disp_w, disp_h = w, h

            size_key = (disp_w, disp_h)
            overlay_page = overlay_cache.get(size_key)
            if overlay_page is not None:
                overlay_cache.move_to_end(size_key)
            else:
                sig_box_w = disp_w * float(width) / 100.0
                # Guard against degenerate widths (router blocks 0, but be safe).
                if sig_box_w <= 0:
                    sig_box_w = 1.0
                sig_box_h = sig_box_w * (float(src_h) / float(src_w))

                x_center = float(cx) / 100.0 * disp_w
                y_center = disp_h - float(cy) / 100.0 * disp_h

                overlay_buf = io.BytesIO()
                c = canvas.Canvas(overlay_buf, pagesize=size_key)
                c.saveState()
                c.translate(x_center, y_center)
                # reportlab rotate() is CCW; clockwise `rotation` => rotate(-rotation).
                c.rotate(-float(rotation))
                c.drawImage(
                    img_reader,
                    -sig_box_w / 2.0,
                    -sig_box_h / 2.0,
                    width=sig_box_w,
                    height=sig_box_h,
                    mask="auto",
                )
                if add_date:
                    font_size = max(6.0, sig_box_w * float(date_size) / 100.0)
                    c.setFont("Helvetica", font_size)
                    c.setFillColor(HexColor("#444444"))
                    gap = 4.0
                    if date_position == "above":
                        y_date = sig_box_h / 2.0 + gap
                    else:
                        y_date = -sig_box_h / 2.0 - gap - font_size
                    c.drawCentredString(0, y_date, _date_text)
                c.restoreState()
                c.showPage()
                c.save()
                overlay_buf.seek(0)
                overlay_page = PdfReader(overlay_buf).pages[0]
                if MAX_OVERLAY_CACHE_ENTRIES > 0:
                    while len(overlay_cache) >= MAX_OVERLAY_CACHE_ENTRIES:
                        overlay_cache.popitem(last=False)
                    overlay_cache[size_key] = overlay_page

            _merge_display_overlay(out_page, overlay_page, rot_norm, x0, y0, disp_w, disp_h)

        img_reader = None
        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name("signed", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"Sign task failed: {e}")
        raise e
    finally:
        paths_to_clean = [file_path, *resolved_asset_paths]
        if resolved_sig_path:
            paths_to_clean.append(resolved_sig_path)
        cleanup_paths(*paths_to_clean)
        if not keep_output:
            cleanup_paths(output_path)


def add_page_numbers_task(
    file_path: str,
    position: str = "bottom-center",
    pages: str = "all",
    skip_first: int = 0,
    start_number: int = 1,
    format_template: str = "Page {n} of {total}",
    font_name: str = "Helvetica",
    font_size: int = 10,
    color: str = "gray",
    margin: float = 36.0,
    original_filename: str | None = None,
    page_mode: str = "single",
) -> FileArtifact:
    """Stamp configurable page numbers onto selected PDF pages and return a FileArtifact."""
    logger.info(
        f"Starting page numbering task for {file_path}. Position: {position}, mode: {page_mode}"
    )

    color_key, template = validate_page_number_options(
        position=position,
        skip_first=skip_first,
        start_number=start_number,
        format_template=format_template,
        font_name=font_name,
        font_size=font_size,
        color=color,
        margin=margin,
        page_mode=page_mode,
    )

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"numbered_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        # Shared 422/ENCRYPTED_PDF gate (UI branches on the code, not prose);
        # also maps unreadable bytes to an actionable 400 instead of a 500.
        require_pypdf_unlocked(file_path, "Unlock this PDF before adding page numbers.")
        reader = PdfReader(file_path)
        total_pages = len(reader.pages)
        validate_source_pages(total_pages)
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        writer = PdfWriter()
        raw_indices = _parse_watermark_pages(pages, total_pages)
        target_indices = sorted({i for i in raw_indices if i >= skip_first})
        if not target_indices:
            raise InvalidRequest(
                f"All selected pages were skipped (skip_first={skip_first} on a "
                f"{total_pages}-page document). Reduce skip_first or adjust the page range."
            )

        number_by_index = {
            page_idx: start_number + seq_idx for seq_idx, page_idx in enumerate(target_indices)
        }
        numbered_total = start_number + len(target_indices) - 1

        def _display_size(page) -> tuple[float, float, float]:
            rotation_deg = float(page.rotation or 0) % 360
            box = page.cropbox if "/CropBox" in page else page.mediabox
            page_width, page_height = float(box.width), float(box.height)
            if rotation_deg % 180 == 90:
                return rotation_deg, page_height, page_width
            return rotation_deg, page_width, page_height

        # Batched in-memory overlay (#21): one reportlab Canvas over a BytesIO,
        # one overlay page per input page, each sized to that page's DISPLAY
        # size so rotated/cropped pages get their number at the displayed
        # position (#73); the merge below applies the rotation/crop transform.
        from reportlab.pdfgen import canvas

        overlay_buf = io.BytesIO()
        c = canvas.Canvas(overlay_buf)
        for idx, page in enumerate(reader.pages):
            _, disp_w, disp_h = _display_size(page)
            c.setPageSize((disp_w, disp_h))
            if idx in number_by_index:
                effective_position = resolve_page_number_position(position, idx + 1, page_mode)
                _draw_page_number(
                    c,
                    disp_w,
                    disp_h,
                    number_by_index[idx],
                    numbered_total,
                    effective_position,
                    format_template=template,
                    font_name=font_name,
                    font_size=font_size,
                    color=color_key,
                    margin=margin,
                )
            c.showPage()
        c.save()
        overlay_buf.seek(0)

        num_reader = PdfReader(overlay_buf)
        for idx, page in enumerate(reader.pages):
            out_page = writer.add_page(page)
            if idx not in number_by_index:
                continue
            rotation_deg, disp_w, disp_h = _display_size(out_page)
            box = out_page.cropbox if "/CropBox" in out_page else out_page.mediabox
            x0, y0 = float(box.left), float(box.bottom)
            overlay_page = num_reader.pages[idx]
            if rotation_deg == 0 and x0 == 0 and y0 == 0:
                out_page.merge_page(overlay_page)
            else:
                rad = math.radians(rotation_deg)
                cos_a = math.cos(rad)
                sin_a = math.sin(rad)
                corners = ((0, 0), (disp_w, 0), (disp_w, disp_h), (0, disp_h))
                xs = [x * cos_a - y * sin_a for x, y in corners]
                ys = [x * sin_a + y * cos_a for x, y in corners]
                transform = (
                    Transformation().rotate(rotation_deg).translate(x0 - min(xs), y0 - min(ys))
                )
                out_page.merge_transformed_page(overlay_page, transform)

        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name("numbered", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"Page numbering task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
