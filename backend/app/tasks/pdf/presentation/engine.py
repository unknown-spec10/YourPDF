"""PyMuPDF and python-pptx conversion engine. Imported only by the worker process and tests."""

from __future__ import annotations

import io
import logging
import re
from pathlib import Path

import pymupdf
from PIL import Image
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Pt

from app import notices
from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import (
    MAX_EXTRACTED_BYTES,
    MAX_EXTRACTED_IMAGES,
    validate_render_budget,
    validate_render_page_pixels,
    validate_source_pages,
)
from app.tasks.pdf.encrypted import EncryptedPdf, classify_pdf_error, open_unlocked
from app.tasks.pdf.image_limits import (
    check_dimensions,
    ensure_xref_within_dimension_limits,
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


def _validate_pdf_embedded_images(doc: pymupdf.Document) -> None:
    """Reject any embedded image XObject (or its ``/SMask``) exceeding ``MAX_IMAGE_DIMENSION``."""
    seen_xrefs: set[int] = set()
    seen_smasks: set[int] = set()
    for page in doc:
        for img_info in page.get_images(full=True):
            xref = int(img_info[0])
            if xref > 0 and xref not in seen_xrefs:
                ensure_xref_within_dimension_limits(doc, xref)
                seen_xrefs.add(xref)
            smask_hint = int(img_info[1] or 0) if len(img_info) > 1 else 0
            if smask_hint > 0 and smask_hint not in seen_smasks:
                ensure_xref_within_dimension_limits(doc, smask_hint, check_smask=False)
                seen_smasks.add(smask_hint)


def _dominant_full_page_image_xref(
    page: pymupdf.Page,
    page_images: list,
    page_w: float,
    page_h: float,
) -> int | None:
    """Return the xref of a dominant full-page scan image, if present."""
    best_xref: int | None = None
    best_area = 0.0
    best_width_cover = 0.0
    best_height_cover = 0.0
    for img_info in page_images:
        xref = int(img_info[0])
        rects = page.get_image_rects(xref)
        area = 0.0
        width_cover = 0.0
        height_cover = 0.0
        for rect in rects:
            width = max(0.0, min(float(rect.x1), page_w) - max(float(rect.x0), 0.0))
            height = max(0.0, min(float(rect.y1), page_h) - max(float(rect.y0), 0.0))
            area += width * height
            width_cover = max(width_cover, width / page_w if page_w > 0 else 0.0)
            height_cover = max(height_cover, height / page_h if page_h > 0 else 0.0)
        if area > best_area:
            best_area = area
            best_xref = xref
            best_width_cover = width_cover
            best_height_cover = height_cover
    if best_xref is None:
        return None
    page_area = page_w * page_h
    if (
        best_area >= 0.45 * page_area
        or (best_width_cover >= 0.9 and best_height_cover >= 0.25)
        or (best_height_cover >= 0.9 and best_width_cover >= 0.25)
    ):
        return best_xref
    return None


def _extract_image_stream(
    doc: pymupdf.Document,
    xref: int,
    *,
    smask_hint: int = 0,
) -> bytes | None:
    ensure_xref_within_dimension_limits(doc, xref)
    if smask_hint > 0:
        ensure_xref_within_dimension_limits(doc, smask_hint, check_smask=False)
    try:
        extracted = doc.extract_image(xref)
    except InvalidRequest:
        raise
    except Exception:
        return None
    if not extracted or not extracted.get("image"):
        return None

    width = int(extracted.get("width") or 0)
    height = int(extracted.get("height") or 0)
    check_dimensions(width, height)

    smask = int(extracted.get("smask") or 0)
    if smask > 0:
        ensure_xref_within_dimension_limits(doc, smask, check_smask=False)

    raw = extracted["image"]
    ext = (extracted.get("ext") or "").lower()
    if ext in _PPTX_NATIVE_IMAGE_EXTS:
        return raw if isinstance(raw, bytes) else bytes(raw)
    try:
        with Image.open(io.BytesIO(raw)) as img:
            check_dimensions(*img.size)
            converted = io.BytesIO()
            img.convert("RGB").save(converted, format="PNG")
            return converted.getvalue()
    except InvalidRequest:
        raise
    except Exception:
        return None


def convert(request: dict, output_path: Path) -> dict:
    """Convert a PDF into a PPTX file at ``output_path`` inside the worker process.

    Returns metadata for the parent (e.g. a truncation notice code when the cumulative image
    budget was exhausted and remaining images were skipped).
    """
    resolved_mode = str(request.get("mode") or "editable").strip().lower()
    if resolved_mode not in _VALID_MODES:
        raise InvalidRequest("Invalid conversion mode. Choose editable or images.")

    input_path = Path(str(request["input_path"]))
    ocr_applied = bool(request.get("ocr_applied", False))
    raw_ocr_pages = request.get("ocr_pages")
    ocr_pages: set[int] | None = (
        {int(i) for i in raw_ocr_pages} if isinstance(raw_ocr_pages, list) else None
    )
    raw_max_source = request.get("max_source_pages")
    max_source_pages = settings.max_source_pages if raw_max_source is None else int(raw_max_source)
    raw_max_render = request.get("max_render_pages")
    max_render_pages = settings.max_render_pages if raw_max_render is None else int(raw_max_render)
    max_images = int(request.get("max_images", MAX_EXTRACTED_IMAGES) or MAX_EXTRACTED_IMAGES)
    if max_images <= 0:
        max_images = MAX_EXTRACTED_IMAGES
    max_bytes = int(request.get("max_bytes", MAX_EXTRACTED_BYTES) or MAX_EXTRACTED_BYTES)
    if max_bytes <= 0:
        max_bytes = MAX_EXTRACTED_BYTES

    doc: pymupdf.Document | None = None
    try:
        try:
            doc = open_unlocked(input_path)
        except EncryptedPdf as exc:
            raise InvalidRequest(
                "This PDF is password-protected. Unlock it first, then convert it to PowerPoint.",
                status_code=422,
                code="ENCRYPTED_PDF",
            ) from exc

        page_count = len(doc)
        validate_source_pages(page_count, limit=max_source_pages)
        if page_count == 0:
            raise InvalidRequest("This PDF has no pages to convert.")
        if resolved_mode == "images":
            validate_render_budget(page_count, unit="slides", limit=max_render_pages)

        # Pre-check all embedded image XObjects and /SMask dictionaries before any decompression.
        _validate_pdf_embedded_images(doc)

        editable_pages: list[tuple[list, list[dict], bool]] = []
        if resolved_mode == "editable":
            # Pages with neither text nor images fall back to full-page rasterization
            # below — count them against the render budget up front so a long scanned
            # document cannot rasterize unbounded pages in editable mode.
            text_flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
            fallback_pages = 0
            for page in doc:
                page_images = page.get_images(full=True)
                text_blocks = [
                    block
                    for block in page.get_text("dict", flags=text_flags).get("blocks", [])
                    if block.get("type") == 0
                ]
                has_text = any(
                    span.get("text", "").strip()
                    for block in text_blocks
                    for line in block.get("lines") or ()
                    for span in line.get("spans") or ()
                )
                if not has_text and not page_images:
                    fallback_pages += 1
                editable_pages.append((page_images, text_blocks, has_text))
            validate_render_budget(fallback_pages, unit="slides", limit=max_render_pages)

        prs = Presentation()
        first_rect = doc[0].rect
        slide_w_pt = _clamp_slide_pt(first_rect.width)
        slide_h_pt = _clamp_slide_pt(first_rect.height)
        prs.slide_width = Pt(slide_w_pt)
        prs.slide_height = Pt(slide_h_pt)
        blank_layout = prs.slide_layouts[6]
        fallback_rasters = 0
        image_cache: dict[int, bytes | None] = {}
        total_extracted_images = 0
        total_extracted_bytes = 0
        image_budget_exhausted = False
        truncated_code: str | None = None

        for page_idx, page in enumerate(doc):
            slide = prs.slides.add_slide(blank_layout)
            if resolved_mode == "images":
                _add_page_as_image(page, slide, prs.slide_width, prs.slide_height)
                continue

            page_images, text_blocks, has_text = editable_pages[page_idx]
            page_w = max(1.0, float(page.rect.width))
            page_h = max(1.0, float(page.rect.height))
            scale_x = slide_w_pt / page_w
            scale_y = slide_h_pt / page_h
            font_scale = min(scale_x, scale_y)
            placed_anything = False
            skipped_for_image_budget = False
            skip_scan_images = (
                ocr_applied and has_text and (ocr_pages is None or page_idx in ocr_pages)
            )
            skip_scan_xref = (
                _dominant_full_page_image_xref(page, page_images, page_w, page_h)
                if skip_scan_images
                else None
            )

            # 1. Place embedded images at their page rects. On OCR'd scan pages, skip only the
            # dominant full-page scan image so logos/graphics on the same page are preserved.
            seen_xrefs: set[int] = set()
            images_placed = 0
            for img_info in page_images:
                if images_placed >= _MAX_IMAGES_PER_SLIDE:
                    break
                xref = int(img_info[0])
                if skip_scan_xref is not None and xref == skip_scan_xref:
                    continue
                smask_hint = int(img_info[1] or 0) if len(img_info) > 1 else 0
                if xref in seen_xrefs:
                    continue
                seen_xrefs.add(xref)
                rects = page.get_image_rects(xref)
                if not rects:
                    continue
                if xref in image_cache:
                    img_bytes = image_cache[xref]
                    if img_bytes is None:
                        continue
                else:
                    if image_budget_exhausted or total_extracted_images >= max_images:
                        image_budget_exhausted = True
                        skipped_for_image_budget = True
                        if truncated_code is None:
                            truncated_code = notices.IMAGES_TRUNCATED
                        break
                    img_bytes = _extract_image_stream(doc, xref, smask_hint=smask_hint)
                    if img_bytes is None:
                        image_cache[xref] = None
                        continue
                    stream_size = len(img_bytes)
                    if total_extracted_bytes + stream_size > max_bytes:
                        image_budget_exhausted = True
                        skipped_for_image_budget = True
                        if truncated_code is None:
                            truncated_code = notices.IMAGES_SIZE_TRUNCATED
                        break
                    image_cache[xref] = img_bytes
                    total_extracted_images += 1
                    total_extracted_bytes += stream_size
                for rect in rects:
                    if images_placed >= _MAX_IMAGES_PER_SLIDE:
                        break
                    rw = float(rect.width) * scale_x
                    rh = float(rect.height) * scale_y
                    if rw < 2.0 or rh < 2.0:
                        continue
                    left = max(0.0, float(rect.x0) * scale_x)
                    top = max(0.0, float(rect.y0) * scale_y)
                    try:
                        slide.shapes.add_picture(
                            io.BytesIO(img_bytes),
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
            for block in text_blocks:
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
            if not placed_anything and not skipped_for_image_budget:
                fallback_rasters += 1
                validate_render_budget(fallback_rasters, unit="slides", limit=max_render_pages)
                _add_page_as_image(page, slide, prs.slide_width, prs.slide_height)

        prs.save(str(output_path))
        return {"notice_code": truncated_code}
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
