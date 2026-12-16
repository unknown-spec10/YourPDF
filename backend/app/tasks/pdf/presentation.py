"""PDF to PowerPoint (.pptx) conversion using PyMuPDF and python-pptx."""

from __future__ import annotations

import io
import logging
import os
import re
import uuid

from app.errors import DomainError, InvalidRequest
from app.limits import (
    validate_render_budget,
    validate_render_page_pixels,
    validate_source_pages,
)
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.encrypted import (
    EncryptedPdf,
    classify_pdf_error,
    open_unlocked,
    require_pypdf_unlocked,
)

logger = logging.getLogger(__name__)

_XML_ILLEGAL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_MAX_IMAGES_PER_SLIDE = 50
_VALID_MODES = frozenset({"editable", "images"})
_PPTX_NATIVE_IMAGE_EXTS = frozenset({"png", "jpeg", "jpg", "bmp", "gif", "tiff", "tif"})
_MIN_SLIDE_PT = 72.0
_MAX_SLIDE_PT = 4032.0  # PowerPoint max slide dimension is 56 inches (4032 pt)


def _clean_xml_text(text: str) -> str:
    return _XML_ILLEGAL_CHARS_RE.sub("", text)


def _clamp_slide_pt(value: float) -> float:
    return max(_MIN_SLIDE_PT, min(_MAX_SLIDE_PT, float(value)))


def _add_page_as_image(page, slide, slide_width, slide_height, *, dpi: int = 150) -> None:
    validate_render_page_pixels(page.rect.width, page.rect.height, dpi, page_number=page.number + 1)
    pix = page.get_pixmap(dpi=dpi, alpha=False)
    img_bytes = pix.tobytes("jpeg")
    slide.shapes.add_picture(
        io.BytesIO(img_bytes),
        0,
        0,
        width=slide_width,
        height=slide_height,
    )


def _extract_image_stream(doc, xref: int) -> io.BytesIO | None:
    try:
        extracted = doc.extract_image(xref)
    except Exception:
        return None
    if not extracted or not extracted.get("image"):
        return None
    raw = extracted["image"]
    ext = (extracted.get("ext") or "").lower()
    if ext in _PPTX_NATIVE_IMAGE_EXTS:
        return io.BytesIO(raw)
    try:
        from PIL import Image

        with Image.open(io.BytesIO(raw)) as img:
            converted = io.BytesIO()
            img.convert("RGB").save(converted, format="PNG")
            converted.seek(0)
            return converted
    except Exception:
        return None


def pdf_to_pptx_task(
    file_path: str,
    *,
    original_filename: str | None = None,
    mode: str = "editable",
) -> FileArtifact:
    """Convert a PDF document into a PowerPoint (.pptx) presentation.

    ``mode="editable"`` recreates text blocks as editable PowerPoint text boxes and places
    embedded images at their original coordinates (falling back to a slide image on pages
    with no extractable text or images). ``mode="images"`` renders each PDF page as a
    full-slide image.
    """
    resolved_mode = (mode or "editable").strip().lower()
    if resolved_mode not in _VALID_MODES:
        raise InvalidRequest("Invalid conversion mode. Choose editable or images.")

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, f"converted_{uuid.uuid4()}.pptx")
    keep_output = False
    doc = None

    try:
        reader = require_pypdf_unlocked(
            resolved_path,
            "This PDF is password-protected. Unlock it first, then convert it to PowerPoint.",
        )
        page_count = len(reader.pages)
        validate_source_pages(page_count)
        if page_count == 0:
            raise InvalidRequest("This PDF has no pages to convert.")
        if resolved_mode == "images":
            validate_render_budget(page_count, unit="slides")

        from pptx import Presentation
        from pptx.dml.color import RGBColor
        from pptx.util import Pt

        try:
            doc = open_unlocked(resolved_path)
        except EncryptedPdf as exc:
            raise InvalidRequest(
                "This PDF is password-protected. Unlock it first, then convert it to PowerPoint.",
                status_code=422,
                code="ENCRYPTED_PDF",
            ) from exc
        if len(doc) == 0:
            raise InvalidRequest("This PDF has no pages to convert.")

        if resolved_mode == "editable":
            # Pages with neither text nor images fall back to full-page rasterization
            # below — count them against the render budget up front so a long scanned
            # document cannot rasterize unbounded pages in editable mode.
            fallback_pages = sum(
                1
                for page in doc
                if not page.get_text("text").strip() and len(page.get_images()) == 0
            )
            validate_render_budget(fallback_pages, unit="slides")

        prs = Presentation()
        first_rect = doc[0].rect
        slide_w_pt = _clamp_slide_pt(first_rect.width)
        slide_h_pt = _clamp_slide_pt(first_rect.height)
        prs.slide_width = Pt(slide_w_pt)
        prs.slide_height = Pt(slide_h_pt)
        blank_layout = prs.slide_layouts[6]
        fallback_rasters = 0

        for page in doc:
            slide = prs.slides.add_slide(blank_layout)
            if resolved_mode == "images":
                _add_page_as_image(page, slide, prs.slide_width, prs.slide_height)
                continue

            page_w = max(1.0, float(page.rect.width))
            page_h = max(1.0, float(page.rect.height))
            scale_x = slide_w_pt / page_w
            scale_y = slide_h_pt / page_h
            font_scale = min(scale_x, scale_y)
            placed_anything = False

            # 1. Place embedded images at their page rects.
            seen_xrefs: set[int] = set()
            images_placed = 0
            for img_info in page.get_images(full=True):
                if images_placed >= _MAX_IMAGES_PER_SLIDE:
                    break
                xref = img_info[0]
                if xref in seen_xrefs:
                    continue
                seen_xrefs.add(xref)
                rects = page.get_image_rects(xref)
                if not rects:
                    continue
                stream = _extract_image_stream(doc, xref)
                if stream is None:
                    continue
                for rect in rects:
                    if images_placed >= _MAX_IMAGES_PER_SLIDE:
                        break
                    rw = float(rect.width) * scale_x
                    rh = float(rect.height) * scale_y
                    if rw < 2.0 or rh < 2.0:
                        continue
                    left = max(0.0, float(rect.x0) * scale_x)
                    top = max(0.0, float(rect.y0) * scale_y)
                    stream.seek(0)
                    try:
                        slide.shapes.add_picture(
                            stream,
                            Pt(left),
                            Pt(top),
                            width=Pt(min(rw, slide_w_pt - left)),
                            height=Pt(min(rh, slide_h_pt - top)),
                        )
                        images_placed += 1
                        placed_anything = True
                    except Exception:
                        continue

            # 2. Place editable text blocks.
            text_dict = page.get_text("dict")
            for block in text_dict.get("blocks", []):
                if block.get("type") != 0:
                    continue
                lines = block.get("lines") or []
                non_empty_lines = [
                    line
                    for line in lines
                    if any(_clean_xml_text(span.get("text", "")) for span in line.get("spans", []))
                ]
                if not non_empty_lines:
                    continue

                bx0, by0, bx1, by1 = block.get("bbox", (0.0, 0.0, page_w, page_h))
                left = max(0.0, min(slide_w_pt - 12.0, float(bx0) * scale_x))
                top = max(0.0, min(slide_h_pt - 12.0, float(by0) * scale_y))
                width = max(12.0, min(slide_w_pt - left, float(bx1 - bx0) * scale_x + 4.0))
                height = max(12.0, min(slide_h_pt - top, float(by1 - by0) * scale_y + 4.0))

                textbox = slide.shapes.add_textbox(Pt(left), Pt(top), Pt(width), Pt(height))
                tf = textbox.text_frame
                tf.word_wrap = True
                tf.margin_left = 0
                tf.margin_right = 0
                tf.margin_top = 0
                tf.margin_bottom = 0

                for line_idx, line in enumerate(non_empty_lines):
                    paragraph = tf.paragraphs[0] if line_idx == 0 else tf.add_paragraph()
                    for span in line.get("spans", []):
                        raw_text = _clean_xml_text(span.get("text", ""))
                        if not raw_text:
                            continue
                        run = paragraph.add_run()
                        run.text = raw_text
                        span_size = float(span.get("size") or 12.0) * font_scale
                        run.font.size = Pt(max(6.0, min(144.0, span_size)))
                        flags = int(span.get("flags") or 0)
                        if flags & 16:
                            run.font.bold = True
                        if flags & 2:
                            run.font.italic = True
                        color = span.get("color")
                        if isinstance(color, int):
                            run.font.color.rgb = RGBColor(
                                (color >> 16) & 0xFF,
                                (color >> 8) & 0xFF,
                                color & 0xFF,
                            )
                placed_anything = True

            # 3. Fallback for vector-only or scanned pages so slides are never blank.
            if not placed_anything:
                fallback_rasters += 1
                validate_render_budget(fallback_rasters, unit="slides")
                _add_page_as_image(page, slide, prs.slide_width, prs.slide_height)

        prs.save(output_path)
        download_name = output_name("converted", original_filename, extension=".pptx")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except DomainError:
        raise
    except OSError:
        raise
    except Exception as e:
        logger.exception("PDF to PPTX conversion failed")
        raise classify_pdf_error(
            e,
            corrupt_message="This PDF could not be converted to PowerPoint. It may be corrupt or truncated.",
            fallback_message="This PDF could not be converted to PowerPoint. It may be corrupt or unsupported.",
        ) from e
    finally:
        if doc is not None:
            doc.close()
        cleanup_paths(resolved_path)
        if not keep_output:
            cleanup_paths(output_path)
