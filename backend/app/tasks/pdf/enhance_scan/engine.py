"""CPU-only page cleanup for scanned PDFs.

Imported **only** by ``app.workers.pdf_enhance_scan_worker`` and by the workflow worker's child
engine. The request process never loads PyMuPDF, NumPy or OpenCV from this module.

The pipeline is deliberately page-at-a-time: one page is rendered, normalized, deskewed and
encoded, then its pixel buffers are dropped before the next page is opened. The finished PDF is
written once at the end.
"""

from __future__ import annotations

import io
import math
import os
import shutil
import time

# Must be set before NumPy/OpenCV import. The workflow worker imports this engine directly, so
# this guard belongs here rather than only in the standalone enhancement worker.
for _thread_env in (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_thread_env, "1")

import cv2  # noqa: E402
import numpy as np  # noqa: E402
import pymupdf  # noqa: E402
from PIL import Image  # noqa: E402

cv2.setNumThreads(1)

from app.errors import DomainError  # noqa: E402
from app.limits import (  # noqa: E402
    MAX_ENHANCE_PIXELS,
    MAX_SCANNED_PAGES,
    validate_enhance_pixels,
    validate_render_budget,
    validate_source_pages,
)
from app.tasks.pdf.encrypted import open_unlocked  # noqa: E402
from app.tasks.pdf.enhance_scan.spec import (  # noqa: E402
    ENHANCE_TIME_BUDGET_SEC,
    EnhanceOptions,
    PageEnhanceMetrics,
)
from app.tasks.pdf.textlayer import page_is_scanned  # noqa: E402

# Live text lines produce strong row-sum variance when they are horizontal. Project foreground
# pixel coordinates from a downscaled binary mask directly with NumPy instead of warping the
# mask image for each candidate angle, and cap dense/inverted pages with a deterministic stride.
_SKEW_WIDTH = 1000
_MAX_SKEW_POINTS = 60_000
_DESKEW_GRID = 1.0
_DESKEW_FINE_GRID = 0.2
_DESKEW_NOOP_DEG = 0.3

# Blank scans (the back of a page, a separator sheet) become gray static if illumination
# division is allowed to amplify scanner grain. The guard runs before any normalization.
_BLANK_STD = 2.0


def _check_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise DomainError(
            "Scan cleanup timed out before OCR could start. Try a smaller document.",
            status_code=504,
            code="PROCESSING_TIMEOUT",
        )


def _page_pixels(page: pymupdf.Page, dpi: int) -> tuple[int, int]:
    width = max(1, int(round(page.rect.width / 72.0 * dpi)))
    height = max(1, int(round(page.rect.height / 72.0 * dpi)))
    return width, height


def _render_gray(
    page: pymupdf.Page, dpi: int, *, include_rgb: bool = False
) -> tuple[np.ndarray | None, np.ndarray]:
    """Return ``(rgb, gray)`` for the page at ``dpi``.

    PyMuPDF renders in the page's displayed orientation, which is also what the user saw in the
    preview. Rendering with alpha=False avoids an unnecessary fourth channel on scans, and
    ``include_rgb=False`` renders directly to single-channel grayscale so ``ocr_clean`` and
    ``bw_print`` skip the 3-channel allocation and ``cv2.cvtColor``.
    """
    if not include_rgb:
        pix = page.get_pixmap(dpi=dpi, colorspace=pymupdf.csGRAY, alpha=False)
        gray = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width).copy()
        return None, gray

    pix = page.get_pixmap(dpi=dpi, alpha=False)
    array = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
    if array.shape[2] == 4:
        array = array[:, :, :3]
    rgb = np.ascontiguousarray(array[:, :, :3])
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    return rgb, gray


def _normalize_illumination(gray: np.ndarray) -> np.ndarray:
    """Remove slow lighting gradients with a downscaled background estimate.

    A full-resolution morphological close is expensive and needs a kernel large enough to erase
    text. A Gaussian background at roughly 1/4 resolution is the same idea with a fraction of the
    work; dividing by it normalizes phone-camera shadows while keeping stroke edges continuous.
    """
    if gray.size == 0:
        return gray.copy()

    height, width = gray.shape
    scale = min(1.0, 640.0 / max(height, width))
    small_w = max(1, int(round(width * scale)))
    small_h = max(1, int(round(height * scale)))
    small = cv2.resize(gray, (small_w, small_h), interpolation=cv2.INTER_AREA)

    # Close over text strokes first, then smooth the filled background. A pure Gaussian follows
    # dense text and leaves horizontal banding that corrupts the deskew projection profile.
    kernel_size = max(9, int(min(small_w, small_h) * 0.025))
    if kernel_size % 2 == 0:
        kernel_size += 1
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
    background_small = cv2.morphologyEx(small, cv2.MORPH_CLOSE, kernel)
    background_small = cv2.GaussianBlur(
        background_small, (0, 0), sigmaX=max(6.0, min(small_w, small_h) / 40.0)
    )
    background = cv2.resize(background_small, (width, height), interpolation=cv2.INTER_LINEAR)

    normalized = cv2.divide(gray, np.maximum(background, np.uint8(1)), scale=255.0)
    if normalized.size == 0:
        return normalized

    # Gentle 1%/99% stretch via a 256-bin histogram + LUT, only when there is real text contrast
    # to preserve. On a sparse-text page (or a blank back side) the low percentile is still
    # background; stretching that narrow band turns harmless scanner grain into visible gray bands.
    hist = np.bincount(normalized.ravel(), minlength=256)
    cdf = np.cumsum(hist)
    total = int(cdf[-1])
    low = int(min(255, max(0, np.searchsorted(cdf, 0.01 * (total - 1), side="right"))))
    high = int(min(255, max(0, np.searchsorted(cdf, 0.99 * (total - 1), side="right"))))
    if high - low >= 40 and low < 220:
        lut = np.clip(
            (np.arange(256, dtype=np.float32) - float(low)) * (255.0 / float(high - low)),
            0,
            255,
        ).astype(np.uint8)
        normalized = cv2.LUT(normalized, lut)
    return normalized


def _text_mask(gray: np.ndarray) -> np.ndarray:
    height, width = gray.shape
    scale = min(1.0, _SKEW_WIDTH / max(1, width))
    if scale < 1.0:
        thumb = cv2.resize(
            gray,
            (max(1, int(round(width * scale))), max(1, int(round(height * scale)))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        thumb = gray
    _, mask = cv2.threshold(thumb, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    # Border artifacts from a phone photo should not vote in the projection profile.
    margin = max(2, min(mask.shape) // 80)
    mask[:margin, :] = 0
    mask[-margin:, :] = 0
    mask[:, :margin] = 0
    mask[:, -margin:] = 0
    return mask


def _foreground_coords(mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return centered foreground ``(dx, dy)`` float32 coordinates, stride-capped for dense pages."""
    ys, xs = np.nonzero(mask)
    count = ys.size
    if count == 0:
        empty = np.empty(0, dtype=np.float32)
        return empty, empty

    if count > _MAX_SKEW_POINTS:
        stride = (count + _MAX_SKEW_POINTS - 1) // _MAX_SKEW_POINTS
        ys = ys[::stride]
        xs = xs[::stride]

    height, width = mask.shape
    dx = xs.astype(np.float32) - np.float32(width / 2.0)
    dy = ys.astype(np.float32) - np.float32(height / 2.0)
    return dx, dy


def _projection_variance(
    dx: np.ndarray,
    dy: np.ndarray,
    angle: float,
    *,
    offset: float,
    num_bins: int,
) -> float:
    """Score horizontal line alignment by projecting foreground coordinates onto rotated rows."""
    rad = math.radians(angle)
    neg_sin = np.float32(-math.sin(rad))
    cos_a = np.float32(math.cos(rad))
    # Matches cv2.getRotationMatrix2D((width / 2, height / 2), angle, 1.0) row transform:
    # y' - cy = -sin(angle) * (x - cx) + cos(angle) * (y - cy).
    rows = (neg_sin * dx + cos_a * dy + np.float32(offset)).astype(np.intp)
    counts = np.bincount(rows, minlength=num_bins)
    return float(counts.var())


def _detect_skew(gray: np.ndarray, deadline: float) -> float:
    mask = _text_mask(gray)
    dx, dy = _foreground_coords(mask)
    if dx.size == 0:
        return 0.0

    height, width = mask.shape
    pad = int(math.ceil(math.hypot(width / 2.0, height / 2.0))) + 1
    offset = pad + 0.5
    num_bins = 2 * pad + 2

    coarse = np.arange(-12.0, 12.0 + _DESKEW_GRID / 2.0, _DESKEW_GRID)
    best_angle = 0.0
    best_score = -1.0
    for angle in coarse:
        _check_deadline(deadline)
        score = _projection_variance(dx, dy, float(angle), offset=offset, num_bins=num_bins)
        if score > best_score:
            best_score = score
            best_angle = float(angle)

    fine = np.arange(
        best_angle - 1.2,
        best_angle + 1.2 + _DESKEW_FINE_GRID / 2.0,
        _DESKEW_FINE_GRID,
    )
    for angle in fine:
        _check_deadline(deadline)
        score = _projection_variance(dx, dy, float(angle), offset=offset, num_bins=num_bins)
        if score > best_score:
            best_score = score
            best_angle = float(angle)
    return best_angle


def _rotate(
    gray: np.ndarray, rgb: np.ndarray | None, angle: float
) -> tuple[np.ndarray, np.ndarray | None, float]:
    if abs(angle) < _DESKEW_NOOP_DEG:
        return gray, rgb, 0.0

    height, width = gray.shape
    matrix = cv2.getRotationMatrix2D((width / 2.0, height / 2.0), angle, 1.0)
    rotated_gray = cv2.warpAffine(
        gray,
        matrix,
        (width, height),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=255,
    )
    rotated_rgb = None
    if rgb is not None:
        rotated_rgb = cv2.warpAffine(
            rgb,
            matrix,
            (width, height),
            flags=cv2.INTER_CUBIC,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=(255, 255, 255),
        )
    return rotated_gray, rotated_rgb, angle


def _recombine_chroma(rgb: np.ndarray, gray: np.ndarray) -> np.ndarray:
    """Put the normalized luminance back into the original colour image.

    LAB keeps the a/b chroma planes independent of brightness, so stamps, highlights and logos
    survive on a white background instead of being tinted by the shadow that was removed.
    """
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB)
    lab[:, :, 0] = gray
    return cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)


def _binary(gray: np.ndarray) -> np.ndarray:
    width = gray.shape[1]
    block = max(15, int(round(width * 0.015)))
    if block % 2 == 0:
        block += 1
    binary = cv2.adaptiveThreshold(
        gray,
        255,
        cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY,
        block,
        11,
    )
    kernel = np.ones((2, 2), dtype=np.uint8)
    return cv2.morphologyEx(binary, cv2.MORPH_OPEN, kernel)


def _encode_page(array: np.ndarray, options: EnhanceOptions) -> bytes:
    image = Image.fromarray(array)
    buffer = io.BytesIO()
    if options.mode == "bw_print":
        image.convert("1").save(buffer, format="PNG", optimize=False)
    elif options.mode == "color_clean" and not options.lossless_pdf:
        image.convert("RGB").save(buffer, format="JPEG", quality=92, optimize=False)
    else:
        image.save(buffer, format="PNG", optimize=False)
    return buffer.getvalue()


def _enhance_array(
    rgb: np.ndarray | None, gray: np.ndarray, options: EnhanceOptions, deadline: float
) -> tuple[np.ndarray, float, bool]:
    """Return ``(array, deskew_deg, blank)`` for one rendered page."""
    _check_deadline(deadline)
    gray = cv2.medianBlur(gray, 3)

    blank = float(gray.std()) < _BLANK_STD
    if blank:
        # Keep the page white rather than amplifying scanner grain into dark static.
        gray = np.full_like(gray, 255)
        if options.mode == "color_clean":
            assert rgb is not None
            return _recombine_chroma(rgb, gray), 0.0, True
        return gray, 0.0, True

    if options.remove_shadows:
        gray = _normalize_illumination(gray)

    angle = 0.0
    enhanced_rgb: np.ndarray | None = rgb if options.mode == "color_clean" else None
    if options.deskew:
        detected = _detect_skew(gray, deadline)
        gray, enhanced_rgb, angle = _rotate(gray, enhanced_rgb, detected)

    if options.mode == "bw_print":
        return _binary(gray), angle, False
    if options.mode == "color_clean":
        assert enhanced_rgb is not None
        return _recombine_chroma(enhanced_rgb, gray), angle, False
    return gray, angle, False


def _insert_encoded_page(
    output: pymupdf.Document,
    source: pymupdf.Page,
    encoded: bytes,
) -> None:
    page = output.new_page(width=source.rect.width, height=source.rect.height)
    page.insert_image(page.rect, stream=encoded)


def enhance_scan_path(
    input_path: str,
    output_path: str,
    *,
    options: EnhanceOptions,
    time_budget_sec: int = ENHANCE_TIME_BUDGET_SEC,
    max_scanned_pages: int = MAX_SCANNED_PAGES,
    max_page_pixels: int = MAX_ENHANCE_PIXELS,
) -> dict:
    """Enhance a PDF on disk and return metrics; raises ``EncryptedPdf`` for locked input."""
    deadline = time.monotonic() + max(1, int(time_budget_sec))
    metrics: list[PageEnhanceMetrics] = []
    signatures_invalidated = False

    document = open_unlocked(input_path)
    try:
        validate_source_pages(document.page_count, unit="pages")
        candidates: list[int] = []
        for page in document:
            _check_deadline(deadline)
            if options.only_scanned_pages:
                # A vector diagram or blank page is not a scan; leave it crisp instead of
                # rasterising it. A scanned page must also actually contain an image.
                if not (bool(page.get_images()) and page_is_scanned(page)):
                    metrics.append(PageEnhanceMetrics(page.number, True, 0.0))
                    continue
            candidates.append(page.number)

        validate_source_pages(len(candidates), unit="scanned pages", limit=max_scanned_pages)
        validate_render_budget(len(candidates), "scanned pages")

        # All-digital PDFs are returned byte-for-byte. This is the only path that can preserve
        # an existing signature and every outline/link exactly.
        if not candidates:
            shutil.copyfile(input_path, output_path)
            return {
                "mode": options.mode,
                "pages_processed": 0,
                "pages_skipped_digital": document.page_count,
                "max_deskew_deg": 0.0,
                "signatures_invalidated": False,
            }

        from app.pdf_signatures import has_digital_signature_pymupdf

        signatures_invalidated = has_digital_signature_pymupdf(document, input_path)

        output = pymupdf.open()
        try:
            for page in document:
                _check_deadline(deadline)
                if page.number not in candidates:
                    output.insert_pdf(document, from_page=page.number, to_page=page.number)
                    continue

                width, height = _page_pixels(page, options.dpi)
                validate_enhance_pixels(width, height, max_pixels=max_page_pixels)
                rgb, gray = _render_gray(
                    page, options.dpi, include_rgb=(options.mode == "color_clean")
                )
                enhanced, angle, _blank = _enhance_array(rgb, gray, options, deadline)
                encoded = _encode_page(enhanced, options)
                _insert_encoded_page(output, page, encoded)
                metrics.append(PageEnhanceMetrics(page.number, False, angle))
                # Drop the largest buffers before the next page is rendered.
                del rgb, gray, enhanced, encoded

            _check_deadline(deadline)
            # Pillow already encodes enhanced page images and every caller deletes this
            # temporary PDF after ocrmypdf rewrites it; keep deflate=True only for small
            # non-image content streams.
            output.save(
                output_path,
                garbage=0,
                deflate=True,
                deflate_images=False,
                clean=False,
            )
        finally:
            output.close()
    finally:
        document.close()

    processed = [item for item in metrics if not item.skipped_digital]
    max_angle = max((abs(item.deskew_deg) for item in processed), default=0.0)
    return {
        "mode": options.mode,
        "pages_processed": len(processed),
        "pages_skipped_digital": sum(1 for item in metrics if item.skipped_digital),
        "max_deskew_deg": max_angle,
        "signatures_invalidated": bool(signatures_invalidated),
    }
