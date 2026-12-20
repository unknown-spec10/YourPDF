"""Pixel-level page diff for the Visual Diff mode.

Imported only by the compare worker. PyMuPDF renders; NumPy finds changed pixels; Pillow
encodes the PNG. The image is a dimmed grayscale composite with changed pixels in the
brand terracotta, so the eye lands on the differences rather than on two page scans.
"""

from __future__ import annotations

import io
import math

import numpy as np
import pymupdf
from PIL import Image

from app.errors import DomainError
from app.tasks.pdf.compare.engine import EncryptedPdf, _open_unlocked

DPI = 150
CHANGE_THRESHOLD = 25
CHANGE_COLOR = (212, 101, 55)  # --accent-signal
CONTOUR_COLOR = (31, 33, 31)  # --foreground (1px dark charcoal outline for non-color contrast)
MAX_VISUAL_PIXELS = 25_000_000
MAX_VISUAL_DIMENSION = 16_384


def _render(page: pymupdf.Page) -> np.ndarray:
    pix = page.get_pixmap(dpi=DPI, alpha=False)
    array = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
    if array.shape[2] == 4:
        array = array[:, :, :3]
    return array.copy()


def _pad_to(array: np.ndarray, height: int, width: int) -> np.ndarray:
    if array.shape[0] == height and array.shape[1] == width:
        return array
    padded = np.full((height, width, 3), 255, dtype=np.uint8)
    padded[: array.shape[0], : array.shape[1]] = array
    return padded


def _estimated_pixel_size(page: pymupdf.Page) -> tuple[int, int]:
    width = max(0, math.ceil(page.rect.width / 72.0 * DPI))
    height = max(0, math.ceil(page.rect.height / 72.0 * DPI))
    return width, height


def _check_canvas_size(width: int, height: int, *, combined: bool = False) -> None:
    if (
        width > MAX_VISUAL_DIMENSION
        or height > MAX_VISUAL_DIMENSION
        or width * height > MAX_VISUAL_PIXELS
    ):
        if combined:
            raise DomainError(
                "These pages are too large to compare visually together at 150 DPI. "
                "Reduce the page size or compare them as text."
            )
        raise DomainError(
            "This page is too large to compare visually at 150 DPI. "
            "Reduce the page size or compare it as text."
        )


def _check_page_pair_size(page_a: pymupdf.Page, page_b: pymupdf.Page) -> None:
    width_a, height_a = _estimated_pixel_size(page_a)
    width_b, height_b = _estimated_pixel_size(page_b)
    _check_canvas_size(width_a, height_a)
    _check_canvas_size(width_b, height_b)
    _check_canvas_size(max(width_a, width_b), max(height_a, height_b), combined=True)


def _compose(a: np.ndarray, b: np.ndarray, changed: np.ndarray) -> np.ndarray:
    gray = (
        a[:, :, 0].astype(np.float32) * 0.299
        + a[:, :, 1].astype(np.float32) * 0.587
        + a[:, :, 2].astype(np.float32) * 0.114
        + b[:, :, 0].astype(np.float32) * 0.299
        + b[:, :, 1].astype(np.float32) * 0.587
        + b[:, :, 2].astype(np.float32) * 0.114
    ) / 2.0
    dimmed = np.clip(gray * 0.45 + 100.0, 0, 255).astype(np.uint8)
    output = np.repeat(dimmed[:, :, None], 3, axis=2)
    if not np.any(changed):
        return output
    output[changed] = CHANGE_COLOR
    dilated = changed.copy()
    if changed.shape[0] > 1:
        dilated[1:, :] |= changed[:-1, :]
        dilated[:-1, :] |= changed[1:, :]
    if changed.shape[1] > 1:
        dilated[:, 1:] |= changed[:, :-1]
        dilated[:, :-1] |= changed[:, 1:]
    contour = dilated & ~changed
    output[contour] = CONTOUR_COLOR
    return output


def visual_diff(
    input_a: str,
    input_b: str,
    *,
    page_a: int,
    page_b: int,
) -> tuple[bytes, float]:
    """Render one page pair, return ``(png_bytes, changed_percent)``."""
    doc_a = _open_unlocked(input_a, field="file_a", label="Original PDF")
    try:
        doc_b = _open_unlocked(input_b, field="file_b", label="Modified PDF")
    except Exception:
        doc_a.close()
        raise
    try:
        for label, document, index in (
            ("Original", doc_a, page_a),
            ("Modified", doc_b, page_b),
        ):
            if index < 0 or index >= document.page_count:
                raise DomainError(
                    f"{label} page {index + 1} is outside this document "
                    f"({document.page_count} pages)."
                )

        source_a = doc_a[page_a]
        source_b = doc_b[page_b]
        _check_page_pair_size(source_a, source_b)

        image_a = _render(source_a)
        image_b = _render(source_b)
        height = max(image_a.shape[0], image_b.shape[0])
        width = max(image_a.shape[1], image_b.shape[1])
        _check_canvas_size(width, height, combined=True)
        image_a = _pad_to(image_a, height, width)
        image_b = _pad_to(image_b, height, width)

        delta = np.abs(image_a.astype(np.int16) - image_b.astype(np.int16)).max(axis=2)
        changed = delta > CHANGE_THRESHOLD
        changed_percent = round(float(changed.mean()) * 100.0, 2)

        composite = _compose(image_a, image_b, changed)
        buffer = io.BytesIO()
        Image.fromarray(composite).save(buffer, format="PNG")
        return buffer.getvalue(), changed_percent
    finally:
        doc_a.close()
        doc_b.close()


__all__ = ["EncryptedPdf", "visual_diff"]
