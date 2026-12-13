"""Extract page images to ``images/`` and return relative Markdown links."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pymupdf

from app.limits import MAX_EXTRACTED_BYTES
from app.tasks.pdf.image_limits import check_dimensions, xref_within_dimension_limits
from app.tasks.pdf.markdown.model import ImageLink
from app.tasks.pdf.markdown.warnings import IMAGE_PARSE_FAILED, IMAGE_SIZE_LIMIT


@dataclass
class ImageExtractionBudget:
    max_bytes: int = MAX_EXTRACTED_BYTES
    written_bytes: int = 0
    size_truncated: bool = False


def extract_page_images(
    doc: pymupdf.Document,
    page: pymupdf.Page,
    page_index: int,
    images_dir: Path,
    seen_xrefs: set[int],
    max_images: int,
    *,
    budget: ImageExtractionBudget | None = None,
) -> tuple[list[ImageLink], bool, list[str]]:
    links: list[ImageLink] = []
    warnings: list[str] = []
    truncated = False
    active_budget = budget if budget is not None else ImageExtractionBudget()
    if active_budget.size_truncated:
        return links, truncated, warnings
    images_dir.mkdir(parents=True, exist_ok=True)

    for image in page.get_images(full=True):
        xref = int(image[0])
        if xref in seen_xrefs:
            continue
        if len(seen_xrefs) >= max_images:
            truncated = True
            break

        try:
            smask_hint = int(image[1] or 0) if len(image) > 1 else 0
            if not xref_within_dimension_limits(doc, xref) or (
                smask_hint and not xref_within_dimension_limits(doc, smask_hint, check_smask=False)
            ):
                if IMAGE_PARSE_FAILED not in warnings:
                    warnings.append(IMAGE_PARSE_FAILED)
                continue

            data = doc.extract_image(xref)
            if not data:
                continue

            width = int(data.get("width") or 0)
            height = int(data.get("height") or 0)
            check_dimensions(width, height)

            ext = str(data.get("ext") or "png").lower()
            payload = data.get("image") or b""
            smask = int(data.get("smask") or 0)
            colorspace = str(data.get("cs-name") or "").lower()
            needs_conversion = (
                ext not in {"png", "jpeg", "jpg"} or bool(smask) or "cmyk" in colorspace
            )

            if needs_conversion:
                if smask and not xref_within_dimension_limits(doc, smask, check_smask=False):
                    if IMAGE_PARSE_FAILED not in warnings:
                        warnings.append(IMAGE_PARSE_FAILED)
                    continue
                pix = pymupdf.Pixmap(doc, xref)
                check_dimensions(pix.width, pix.height)
                if pix.n - int(bool(pix.alpha)) >= 4:
                    pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                ext = "png"
                payload = pix.tobytes("png")

            if active_budget.written_bytes + len(payload) > active_budget.max_bytes:
                active_budget.size_truncated = True
                if IMAGE_SIZE_LIMIT not in warnings:
                    warnings.append(IMAGE_SIZE_LIMIT)
                break

            name = f"p{page_index + 1}_{len(seen_xrefs) + 1}.{ext}"
            (images_dir / name).write_bytes(payload)
            active_budget.written_bytes += len(payload)
            seen_xrefs.add(xref)
            try:
                rects = page.get_image_rects(xref)
                bbox = (
                    (float(rects[0].x0), float(rects[0].y0), float(rects[0].x1), float(rects[0].y1))
                    if rects
                    else None
                )
            except Exception:
                bbox = None
            links.append(
                ImageLink(
                    arcname=f"images/{name}",
                    alt=f"Page {page_index + 1} image {len(links) + 1}",
                    bbox=bbox,
                )
            )
        except Exception:
            if IMAGE_PARSE_FAILED not in warnings:
                warnings.append(IMAGE_PARSE_FAILED)

    return links, truncated, warnings
