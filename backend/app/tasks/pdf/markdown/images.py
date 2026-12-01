"""Extract page images to ``images/`` and return relative Markdown links."""

from __future__ import annotations

from pathlib import Path

import pymupdf

from app.tasks.pdf.markdown.model import ImageLink
from app.tasks.pdf.markdown.warnings import IMAGE_PARSE_FAILED


def extract_page_images(
    doc: pymupdf.Document,
    page: pymupdf.Page,
    page_index: int,
    images_dir: Path,
    seen_xrefs: set[int],
    max_images: int,
) -> tuple[list[ImageLink], bool, list[str]]:
    links: list[ImageLink] = []
    warnings: list[str] = []
    truncated = False
    images_dir.mkdir(parents=True, exist_ok=True)

    for image in page.get_images(full=True):
        xref = int(image[0])
        if xref in seen_xrefs:
            continue
        if len(seen_xrefs) >= max_images:
            truncated = True
            break

        try:
            data = doc.extract_image(xref)
            ext = str(data.get("ext") or "png").lower()
            payload = data.get("image") or b""
            colorspace = str(data.get("cs-name") or "").lower()
            needs_conversion = (
                ext not in {"png", "jpeg", "jpg"}
                or bool(data.get("smask"))
                or "cmyk" in colorspace
            )

            if needs_conversion:
                pix = pymupdf.Pixmap(doc, xref)
                if pix.n - int(bool(pix.alpha)) >= 4:
                    pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                ext = "png"
                payload = pix.tobytes("png")

            name = f"p{page_index + 1}_{len(seen_xrefs) + 1}.{ext}"
            (images_dir / name).write_bytes(payload)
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
