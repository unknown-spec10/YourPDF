"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import io
import logging
import math
import os
import re
import uuid

from app.errors import DomainError, InvalidRequest
from pypdf import PdfReader, PdfWriter, Transformation

from app.tasks.common import (
    cleanup_paths,
    read_bytes,
    resolve_path,
)

from app.tasks.pdf.pages_spec import _parse_watermark_pages
from app.tasks.common import output_filename as output_name
logger = logging.getLogger(__name__)




# Fraction of the page kept clear around the rotated text box.
WATERMARK_MARGIN = 0.05
# Below this the mark is unreadable, so oversized text is allowed to clip instead.
MIN_WATERMARK_FONT_SIZE = 6.0


def _watermark_font_size(text, font_size, width, height, rotation):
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
    text_width = stringWidth(text, "Helvetica", font_size)
    # Helvetica ascender + descender is roughly 1.2 em; the baseline sits at the centre.
    text_height = font_size * 1.2
    box_width = text_width * cos_a + text_height * sin_a
    box_height = text_width * sin_a + text_height * cos_a
    available_width = max(1.0, width * (1.0 - 2 * WATERMARK_MARGIN))
    available_height = max(1.0, height * (1.0 - 2 * WATERMARK_MARGIN))
    scale = min(1.0, available_width / box_width, available_height / box_height)
    return max(MIN_WATERMARK_FONT_SIZE, round(font_size * scale, 2))


def create_watermark_pdf(
    output_path,
    text,
    page_size,
    color="gray",
    opacity=0.3,
    rotation=45,
    font_size=48,
):
    """Draw one watermark overlay sized and centred for ``page_size`` (points)."""
    from reportlab.pdfgen import canvas
    from reportlab.lib.colors import HexColor

    width, height = page_size
    effective_size = _watermark_font_size(text, font_size, width, height, rotation)

    c = canvas.Canvas(output_path, pagesize=(width, height))
    c.translate(width / 2.0, height / 2.0)
    c.rotate(rotation)
    c.setFillAlpha(opacity)

    colors_map = {
        "red": "#FF0000",
        "green": "#00FF00",
        "blue": "#0000FF",
        "gray": "#808080",
        "black": "#000000",
    }
    hex_color = colors_map.get(color.lower(), "#808080")
    c.setFillColor(HexColor(hex_color))
    c.setFont("Helvetica", effective_size)
    c.drawCentredString(0, 0, text)
    c.save()

def create_page_number_pdf(output_path, width, height, current_page, total_pages, position):
    from reportlab.pdfgen import canvas

    c = canvas.Canvas(output_path, pagesize=(width, height))
    c.setFont("Helvetica", 10)
    c.setFillColorRGB(0.5, 0.5, 0.5)

    text = f"Page {current_page} of {total_pages}"
    margin = 36
    x = width / 2.0
    y = margin

    if "top" in position:
        y = height - margin

    if "left" in position:
        x = margin
        align = "left"
    elif "right" in position:
        x = width - margin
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

    c.save()

def watermark_pdf_task(
    file_path: str,
    text: str,
    color: str = "gray",
    opacity: float = 0.3,
    rotation: int = 45,
    font_size: int = 48,
    pages: str = "all",
    original_filename: str | None = None,
) -> tuple[bytes, str]:
    """Apply a text watermark to selected PDF pages and return the bytes."""
    logger.info(f"Starting PDF watermarking task for {file_path}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"watermarked_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)

    try:
        reader = PdfReader(file_path)
        # pypdf raises deep inside page access for encrypted input, which surfaced as an opaque
        # 500 instead of telling the user to unlock the file first.
        if reader.is_encrypted:
            raise InvalidRequest("This PDF is password-protected. Unlock it first, then watermark it.")

        total_pages = len(reader.pages)
        target_indices = set(_parse_watermark_pages(pages, total_pages))

        writer = PdfWriter()
        for idx, page in enumerate(reader.pages):
            if idx in target_indices:
                # The overlay used to be a Letter page merged with no transform. That put the
                # mark 25 pt below centre on A4 and left it in Letter's centre on larger or
                # landscape pages. Build one overlay per page instead, and un-rotate it for
                # pages carrying /Rotate (same corner math as sign_pdf_task).
                rotation_deg = float(page.rotation or 0) % 360
                box = page.cropbox if "/CropBox" in page else page.mediabox
                x0, y0 = float(box.left), float(box.bottom)
                page_width, page_height = float(box.width), float(box.height)
                if rotation_deg % 180 == 90:
                    disp_w, disp_h = page_height, page_width
                else:
                    disp_w, disp_h = page_width, page_height

                overlay_buffer = io.BytesIO()
                create_watermark_pdf(
                    overlay_buffer,
                    text,
                    (disp_w, disp_h),
                    color,
                    opacity,
                    rotation,
                    font_size,
                )
                overlay_buffer.seek(0)
                overlay_page = PdfReader(overlay_buffer).pages[0]

                if rotation_deg == 0:
                    page.merge_page(overlay_page)
                else:
                    rad = math.radians(rotation_deg)
                    cos_a = math.cos(rad)
                    sin_a = math.sin(rad)
                    corners = ((0, 0), (disp_w, 0), (disp_w, disp_h), (0, disp_h))
                    xs = [x * cos_a - y * sin_a for x, y in corners]
                    ys = [x * sin_a + y * cos_a for x, y in corners]
                    transform = Transformation().rotate(rotation_deg).translate(
                        x0 - min(xs), y0 - min(ys)
                    )
                    page.merge_transformed_page(overlay_page, transform)
            writer.add_page(page)

        with open(output_path, "wb") as f:
            writer.write(f)

        data = read_bytes(output_path)
        download_name = output_name(
            "watermarked", original_filename, extension=".pdf"
        )
        return data, download_name
    except Exception as e:
        logger.error(f"Watermark task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, output_path)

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
                raise InvalidRequest(
                    f"Placement #{i + 1} font_size must be between 6 and 72."
                )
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


def _load_rgba_png(image_path: str) -> tuple[bytes, int, int]:
    """Decode an image file with Pillow and return (rgba_png_bytes, width, height)."""
    try:
        from PIL import Image as PILImage

        with PILImage.open(image_path) as im:
            im.load()
            src_w, src_h = im.size
            if src_w <= 0 or src_h <= 0:
                raise ValueError("empty image")
            rgba = im.convert("RGBA")
            png_buf = io.BytesIO()
            rgba.save(png_buf, format="PNG")
            return png_buf.getvalue(), src_w, src_h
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
) -> tuple[bytes, str]:
    """Overlay signature / multi-field placements onto PDF pages and return the bytes.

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

    try:
        if not os.path.exists(file_path):
            raise FileNotFoundError(f"Input file not found: {file_path}")

        from reportlab.lib.colors import HexColor
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas

        if placements is not None:
            reader = PdfReader(file_path)
            total_pages = len(reader.pages)
            validated = validate_sign_placements(
                placements,
                asset_count=len(resolved_asset_paths),
                total_pages=total_pages,
            )

            # Decode only referenced assets once.
            referenced_assets = {
                p["asset_index"] for p in validated if "asset_index" in p
            }
            decoded_assets: dict[int, tuple[bytes, int, int]] = {}
            for asset_idx in referenced_assets:
                path = resolved_asset_paths[asset_idx]
                if not os.path.exists(path):
                    raise InvalidRequest(
                        status_code=400,
                        detail="Signature image is invalid or unreadable.",
                    )
                decoded_assets[asset_idx] = _load_rgba_png(path)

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
                        png_bytes, src_w, src_h = decoded_assets[item["asset_index"]]
                        box_w = max(1.0, disp_w * item["width"] / 100.0)
                        box_h = box_w * (float(src_h) / float(src_w))
                        img_reader = ImageReader(io.BytesIO(png_bytes))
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

            with open(output_path, "wb") as f:
                writer.write(f)

            data = read_bytes(output_path)
            download_name = output_name("signed", original_filename, extension=".pdf")
            return data, download_name

        # Legacy single-signature path
        if not resolved_sig_path or not os.path.exists(resolved_sig_path):
            raise InvalidRequest(status_code=400, detail="Signature image is invalid or unreadable.")

        # Defensive range checks (router enforces the same).
        if not (0 <= float(cx) <= 100):
            raise InvalidRequest(status_code=400, detail="Invalid cx. Must be between 0 and 100.")
        if not (0 <= float(cy) <= 100):
            raise InvalidRequest(status_code=400, detail="Invalid cy. Must be between 0 and 100.")
        if not (0 < float(width) <= 100):
            raise InvalidRequest(status_code=400, detail="Invalid width. Must be between 0 and 100, excluding 0.")
        if not (-360 <= float(rotation) <= 360):
            raise InvalidRequest(status_code=400, detail="Invalid rotation angle. Must be between -360 and 360 degrees.")
        if date_position not in ("below", "above"):
            raise InvalidRequest(status_code=400, detail="Invalid date_position. Must be 'below' or 'above'.")
        if not (6 <= float(date_size) <= 40):
            raise InvalidRequest(status_code=400, detail="Invalid date_size. Must be between 6 and 40.")
        _date_text = (date_text or "").strip()
        if len(_date_text) > 100:
            raise InvalidRequest(status_code=400, detail="Date text is too long (max 100 characters).")
        if not _date_text:
            _date_text = _format_sign_date(datetime.now())

        png_bytes, src_w, src_h = _load_rgba_png(resolved_sig_path)

        reader = PdfReader(file_path)
        total_pages = len(reader.pages)
        target_indices = set(_parse_watermark_pages(pages, total_pages))

        writer = PdfWriter()
        for idx, page in enumerate(reader.pages):
            if idx not in target_indices:
                writer.add_page(page)
                continue

            existing_rot = float(page.rotation or 0)
            rot_norm = existing_rot % 360

            box = page.cropbox if "/CropBox" in page else page.mediabox
            x0, y0 = float(box.left), float(box.bottom)
            x1, y1 = float(box.right), float(box.top)
            w = x1 - x0
            h = y1 - y0

            # DISPLAY space (swap for /Rotate 90/270).
            if rot_norm % 180 == 90:
                disp_w, disp_h = h, w
            else:
                disp_w, disp_h = w, h

            sig_box_w = disp_w * float(width) / 100.0
            # Guard against degenerate widths (router blocks 0, but be safe).
            if sig_box_w <= 0:
                sig_box_w = 1.0
            sig_box_h = sig_box_w * (float(src_h) / float(src_w))

            x_center = float(cx) / 100.0 * disp_w
            y_center = disp_h - float(cy) / 100.0 * disp_h

            overlay_buf = io.BytesIO()
            c = canvas.Canvas(overlay_buf, pagesize=(disp_w, disp_h))
            c.saveState()
            c.translate(x_center, y_center)
            # reportlab rotate() is CCW; clockwise `rotation` => rotate(-rotation).
            c.rotate(-float(rotation))
            img_reader = ImageReader(io.BytesIO(png_bytes))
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

            out_page = writer.add_page(page)
            _merge_display_overlay(out_page, overlay_page, rot_norm, x0, y0, disp_w, disp_h)

        with open(output_path, "wb") as f:
            writer.write(f)

        data = read_bytes(output_path)
        download_name = output_name("signed", original_filename, extension=".pdf")
        return data, download_name
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"Sign task failed: {e}")
        raise e
    finally:
        paths_to_clean = [file_path, output_path, *resolved_asset_paths]
        if resolved_sig_path:
            paths_to_clean.append(resolved_sig_path)
        cleanup_paths(*paths_to_clean)

def add_page_numbers_task(
    file_path: str, position: str = "bottom-center", original_filename: str | None = None
) -> tuple[bytes, str]:
    """Stamp page numbers onto all PDF pages and return the bytes."""
    logger.info(f"Starting page numbering task for {file_path}. Position: {position}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"numbered_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)

    try:
        reader = PdfReader(file_path)
        writer = PdfWriter()
        total_pages = len(reader.pages)

        for idx, page in enumerate(reader.pages):
            box = page.mediabox
            width = float(box.width)
            height = float(box.height)

            temp_pagenum_pdf = os.path.join(output_dir, f"temp_num_{uuid.uuid4()}.pdf")
            create_page_number_pdf(temp_pagenum_pdf, width, height, idx + 1, total_pages, position)

            num_reader = PdfReader(temp_pagenum_pdf)
            page.merge_page(num_reader.pages[0])
            writer.add_page(page)

            if os.path.exists(temp_pagenum_pdf):
                os.remove(temp_pagenum_pdf)

        with open(output_path, "wb") as f:
            writer.write(f)

        data = read_bytes(output_path)
        download_name = output_name(
            "numbered", original_filename, extension=".pdf"
        )
        return data, download_name
    except Exception as e:
        logger.error(f"Page numbering task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, output_path)
