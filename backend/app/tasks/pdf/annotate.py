"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

from collections import OrderedDict
import io
import logging
import math
import os
import uuid

from app.errors import DomainError, InvalidRequest
from app.pdf_signatures import has_digital_signature_reader
from pypdf import PdfReader, PdfWriter, Transformation

from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    resolve_path,
)

from app.tasks.pdf.pages_spec import _parse_watermark_pages
from app.tasks.common import output_filename as output_name
logger = logging.getLogger(__name__)




# Fraction of the page kept clear around the rotated text box.
WATERMARK_MARGIN = 0.05
# Below this the mark is unreadable, so oversized text is allowed to clip instead.
MIN_WATERMARK_FONT_SIZE = 6.0
# Cap per-request overlay cache entries so a PDF with many distinct page sizes
# cannot retain unbounded parsed overlay PageObjects (especially sign overlays,
# where each entry embeds the signature PNG XObject).
MAX_OVERLAY_CACHE_ENTRIES = 64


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

def _draw_page_number(c, width, height, current_page, total_pages, position):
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


def create_page_number_pdf(output_path, width, height, current_page, total_pages, position):
    from reportlab.pdfgen import canvas

    c = canvas.Canvas(output_path, pagesize=(width, height))
    _draw_page_number(c, width, height, current_page, total_pages, position)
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
) -> FileArtifact:
    """Apply a text watermark to selected PDF pages and return a FileArtifact."""
    logger.info(f"Starting PDF watermarking task for {file_path}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"watermarked_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        reader = PdfReader(file_path)
        # pypdf raises deep inside page access for encrypted input, which surfaced as an opaque
        # 500 instead of telling the user to unlock the file first.
        if reader.is_encrypted:
            raise InvalidRequest("This PDF is password-protected. Unlock it first, then watermark it.")

        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        total_pages = len(reader.pages)
        target_indices = set(_parse_watermark_pages(pages, total_pages))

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
                    )
                    overlay_buffer.seek(0)
                    overlay_page = PdfReader(overlay_buffer).pages[0]
                    if MAX_OVERLAY_CACHE_ENTRIES > 0:
                        while len(overlay_cache) >= MAX_OVERLAY_CACHE_ENTRIES:
                            overlay_cache.popitem(last=False)
                        overlay_cache[size_key] = overlay_page

                if rotation_deg == 0:
                    out_page.merge_page(overlay_page)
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
                    out_page.merge_transformed_page(overlay_page, transform)

        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name(
            "watermarked", original_filename, extension=".pdf"
        )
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
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)

def _format_sign_date(dt) -> str:
    """Format like "Oct 5, 2026" (no leading zero on day)."""
    return f"{dt.strftime('%b')} {dt.day}, {dt.year}"

def sign_pdf_task(
    file_path: str,
    signature_path: str,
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
) -> tuple[bytes, str]:
    """Overlay a signature image onto selected PDF pages and return the bytes.

    ``cx``/``cy`` are the CENTER of the signature box as percentages of the
    page's DISPLAYED dimensions measured from the TOP-LEFT; ``width`` is the
    box width as a percentage of the displayed page width (height follows the
    image aspect); ``rotation`` is degrees clockwise around the box center.
    Pages with a non-zero ``/Rotate`` get a corner-math un-rotation transform
    (same approach as ``rotate_pdf_task``); ``/Rotate`` 0 uses direct merge.
    """
    from datetime import datetime

    logger.info(f"Starting PDF signing task for {file_path}")

    file_path = resolve_path(file_path)
    signature_path = resolve_path(signature_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")
    if not os.path.exists(signature_path):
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

    # Load signature with Pillow: must decode, keep alpha as RGBA PNG bytes.
    try:
        from PIL import Image as PILImage

        with PILImage.open(signature_path) as im:
            im.load()
            src_w, src_h = im.size
            if src_w <= 0 or src_h <= 0:
                raise ValueError("empty image")
            rgba = im.convert("RGBA")
            png_buf = io.BytesIO()
            rgba.save(png_buf, format="PNG")
            png_bytes = png_buf.getvalue()
    except DomainError:
        raise
    except Exception:
        raise InvalidRequest(status_code=400, detail="Signature image is invalid or unreadable.")

    output_dir = os.path.dirname(file_path)
    output_filename = f"signed_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        from reportlab.lib.colors import HexColor
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas

        reader = PdfReader(file_path)
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        total_pages = len(reader.pages)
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

            if rot_norm == 0:
                out_page.merge_page(overlay_page)
            else:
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
                out_page.merge_transformed_page(overlay_page, transform)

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
        cleanup_paths(file_path, signature_path)
        if not keep_output:
            cleanup_paths(output_path)

def add_page_numbers_task(
    file_path: str, position: str = "bottom-center", original_filename: str | None = None
) -> FileArtifact:
    """Stamp page numbers onto all PDF pages and return a FileArtifact."""
    logger.info(f"Starting page numbering task for {file_path}. Position: {position}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"numbered_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        reader = PdfReader(file_path)
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        writer = PdfWriter()
        total_pages = len(reader.pages)

        if total_pages > 0:
            from reportlab.pdfgen import canvas

            overlay_buf = io.BytesIO()
            c = canvas.Canvas(overlay_buf)
            for idx, page in enumerate(reader.pages):
                box = page.mediabox
                width = float(box.width)
                height = float(box.height)
                c.setPageSize((width, height))
                _draw_page_number(c, width, height, idx + 1, total_pages, position)
                c.showPage()
            c.save()
            overlay_buf.seek(0)

            num_reader = PdfReader(overlay_buf)
            for idx, page in enumerate(reader.pages):
                out_page = writer.add_page(page)
                out_page.merge_page(num_reader.pages[idx])

        with open(output_path, "wb") as f:
            writer.write(f)

        download_name = output_name(
            "numbered", original_filename, extension=".pdf"
        )
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )
    except Exception as e:
        logger.error(f"Page numbering task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
