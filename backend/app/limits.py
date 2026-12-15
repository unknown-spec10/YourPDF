"""Upload and render limits, as domain rules rather than HTTP concerns.

Why this module exists separately from ``validation.py`` and from the routers:

- the caps have to be enforced *inside tasks* (the render budget can only be known after a
  DOCX is paginated), so the task layer needs them without importing FastAPI;
- they used to be a literal ``30`` at every call site plus two dead constants, so moving a
  limit meant touching twenty-odd files.

Failures are domain exceptions. ``main.py`` maps them to responses once, so a limit hit in a
task still produces the right status code instead of a generic 500.
"""

from __future__ import annotations

import math
from typing import Any

from app.config import settings
from app.errors import DomainError, InvalidRequest

# The editor-text cap for markdown-to-pdf / html-to-pdf. It is deliberately *fixed*, not a
# setting: 5 MB of Markdown is already far past what the renderer accepts in reasonable time,
# and the UI quotes the number. One definition, imported by the router, the worker and
# `frontend/src/lib/limits.ts`.
WEB_CONTENT_MAX_MB = 5

# A single pathological line (e.g. 5 MB of "A") renders for minutes and hits the worker
# deadline even though the document is under the byte cap. Reject it with actionable copy.
WEB_CONTENT_MAX_LINE_CHARS = 100_000

# PII redaction stops after this many matches; the API mutates the number into its notice, so
# the cap and the sentence share one definition.
MAX_PII_MATCHES = 500

# Embedded image extraction stops after this many deduplicated images per job; the API notice
# and worker share this constant so the cap and message cannot drift.
MAX_EXTRACTED_IMAGES = 200
# Cumulative extracted-output budget per extraction job. The worker writes every extracted file
# (then a ZIP copy) into tmp before streaming, and Cloud Run tmp is RAM — a 30 MB PDF of highly
# compressible 8000px images could otherwise expand without bound. Over budget: truncate with
# the IMAGES_SIZE_TRUNCATED notice, like the count cap.
MAX_EXTRACTED_BYTES = 200 * 1024 * 1024

# Image geometry is bounded on input and output. 8000 px matches /image/convert's long-standing
# render_width ceiling; an unbounded resize can allocate tens of GB before Pillow raises.
MAX_IMAGE_DIMENSION = 8000
# Compression is the one tool where a larger-than-working-size photo is a legitimate input: a
# 48 MP phone photo is 8064x6048, just over the working ceiling. Accept up to this and downscale
# the output back to MAX_IMAGE_DIMENSION, so decoded memory stays bounded (~430 MB RGBA at the
# cap) without rejecting the file the user actually wanted to shrink.
MAX_COMPRESS_IMAGE_DIMENSION = 12_000

# The upload gate fully decodes an image to prove it is readable. Above this many pixels it
# only reads the header and leaves the one decode to the task (which downscales as it decodes),
# because decoding a 12 000 px image twice peaks at ~830 MB in the request process.
MAX_GATE_DECODE_PIXELS = MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION

# Animated images (WebP, GIF, APNG, etc.) can pack hundreds of megapixels across frames in a
# tiny compressed upload. Bound frame count, per-frame dimensions (at MAX_IMAGE_DIMENSION
# because animated images are not downscaled), and cumulative decoded pixels across all frames
# so in-process light-lane encoding stays bounded.
MAX_ANIMATED_FRAMES = 100
MAX_ANIMATED_TOTAL_PIXELS = MAX_GATE_DECODE_PIXELS

_HEIF_AVIF_EXTS = frozenset({".heic", ".heif", ".avif"})
_HEIF_AVIF_FORMATS = frozenset({"HEIF", "AVIF"})


def _is_heif_avif(image: Any, ext: str = "") -> bool:
    """Return True when ``image`` is a HEIF/AVIF container (which only decodes frame 0)."""
    fmt = getattr(image, "format", None)
    if isinstance(fmt, str) and fmt.strip():
        return fmt.strip().upper() in _HEIF_AVIF_FORMATS
    return ext.lower() in _HEIF_AVIF_EXTS


def _safe_frame_count(image: Any) -> int:
    """Read ``n_frames`` defensively, falling back to 1 for missing or malformed values."""
    raw = getattr(image, "n_frames", 1)
    if isinstance(raw, bool) or raw is None:
        return 1
    try:
        if isinstance(raw, float) and not math.isfinite(raw):
            return 1
        count = int(raw)
    except (TypeError, ValueError, OverflowError):
        return 1
    return count if count >= 1 else 1


def validate_animated_image_budget(
    image: Any,
    *,
    ext: str = "",
    max_dimension: int = MAX_IMAGE_DIMENSION,
    max_frames: int = MAX_ANIMATED_FRAMES,
    max_total_pixels: int = MAX_ANIMATED_TOTAL_PIXELS,
) -> None:
    """Reject non-HEIF/AVIF animated images that exceed frame, dimension, or total-pixel caps."""
    if _is_heif_avif(image, ext):
        return
    n_frames = _safe_frame_count(image)
    is_animated = n_frames > 1 or bool(getattr(image, "is_animated", False))
    if not is_animated:
        return
    width, height = image.size
    if width > max_dimension or height > max_dimension:
        raise InvalidRequest(
            f"Animated image dimensions must be at most {max_dimension} pixels on each side."
        )
    if max_frames > 0 and n_frames > max_frames:
        raise InvalidRequest(
            f"Animated image has {n_frames} frames, but the limit is {max_frames} frames."
        )
    total_pixels = max(0, int(width)) * max(0, int(height)) * n_frames
    if max_total_pixels > 0 and total_pixels > max_total_pixels:
        raise InvalidRequest(
            f"Animated image total pixels ({total_pixels:,} across {n_frames} frames) exceeds "
            f"the limit of {max_total_pixels:,} pixels."
        )


# Scan cleanup used by OCR. A4/Letter at 300 DPI is ~8.7 MP and Legal is ~10.7 MP, so 16 MP
# leaves room for common page sizes without allowing the 64 MP an 8000x8000 source could create.
MAX_ENHANCE_PIXELS = 16_000_000
MAX_SCANNED_PAGES = 40

# Per-page rasterization pixel cap for pdf-to-images and office-to-images. Matches
# MAX_VISUAL_PIXELS in visual diff: A4 (8.7 MP), Letter (8.4 MP), and Legal (10.7 MP) at
# 300 DPI fit comfortably under 25 MP, while crafted huge MediaBox/CropBox pages are
# rejected before Poppler allocates multi-GB buffers.
MAX_RENDER_PAGE_PIXELS = 25_000_000

# Extracted-workbook shape caps for PDF-to-Excel: Excel's hard per-cell/sheet limits.
# Extraction truncates at these instead of failing the whole conversion, keeping the
# in-memory workbook bounded on adversarial table dimensions.
MAX_EXCEL_CELL_CHARS = 32_767
MAX_EXCEL_ROWS = 1_048_576
MAX_EXCEL_COLS = 16_384


def validate_enhance_pixels(
    width: int, height: int, *, max_pixels: int = MAX_ENHANCE_PIXELS
) -> None:
    """Reject a page before a full-resolution raster allocation."""
    pixels = max(0, int(width)) * max(0, int(height))
    if max_pixels > 0 and pixels > max_pixels:
        raise RenderBudgetExceeded(
            f"This page would render {pixels:,} pixels for scan cleanup, but the limit is "
            f"{max_pixels:,}. Reduce its size or use a lower DPI."
        )


def validate_render_page_pixels(
    width_pt: float,
    height_pt: float,
    dpi: int,
    *,
    page_number: int | None = None,
    max_pixels: int = MAX_RENDER_PAGE_PIXELS,
) -> None:
    """Reject a page before rasterization when its rendered pixel count exceeds the budget."""
    try:
        dpi_int = max(0, int(dpi))
        raw_width = float(width_pt)
        raw_height = float(height_pt)
    except (TypeError, ValueError) as exc:
        raise InvalidRequest("This page has invalid dimensions and was refused.") from exc
    # Check finiteness on the raw values: max(0.0, nan) would silently sanitize NaN to 0.
    if not (math.isfinite(raw_width) and math.isfinite(raw_height)):
        raise InvalidRequest("This page has invalid dimensions and was refused.")
    width_px = max(0.0, raw_width) / 72.0 * dpi_int
    height_px = max(0.0, raw_height) / 72.0 * dpi_int
    rendered_pixels = width_px * height_px
    if max_pixels > 0 and rendered_pixels > max_pixels:
        pixels = int(round(rendered_pixels))
        subject = f"Page {page_number}" if page_number is not None else "This page"
        raise RenderBudgetExceeded(
            f"{subject} would render {pixels:,} pixels at {dpi} DPI, but the limit is "
            f"{max_pixels:,} pixels per page. Lower the DPI or reduce the page dimensions."
        )


def validate_pdf_page_pixels(
    page: Any,
    dpi: int,
    *,
    page_number: int | None = None,
    max_pixels: int = MAX_RENDER_PAGE_PIXELS,
) -> None:
    """Validate a pypdf page using max(mediabox, cropbox) dimensions in points."""
    widths: list[float] = []
    heights: list[float] = []
    try:
        for box_attr in ("mediabox", "cropbox"):
            box = getattr(page, box_attr, None)
            if box is not None:
                width = abs(float(box.width))
                height = abs(float(box.height))
                if not (math.isfinite(width) and math.isfinite(height)):
                    raise ValueError("non-finite page box dimension")
                widths.append(width)
                heights.append(height)
        user_unit = max(1.0, abs(float(getattr(page, "user_unit", 1.0) or 1.0)))
        if not math.isfinite(user_unit):
            raise ValueError("non-finite user_unit")
    except (TypeError, ValueError, AttributeError) as exc:
        # A crafted non-numeric/non-finite box or /UserUnit is bad input (400),
        # not a server error: never let the conversion escape as a bare 500.
        raise InvalidRequest("This PDF has invalid page dimensions and was refused.") from exc
    width_pt = (max(widths) if widths else 0.0) * user_unit
    height_pt = (max(heights) if heights else 0.0) * user_unit
    validate_render_page_pixels(
        width_pt,
        height_pt,
        dpi,
        page_number=page_number,
        max_pixels=max_pixels,
    )


# Target-size compression: the UI offers quick chips and a custom field; this is the accepted
# range. Upper bound is below the 30 MB upload cap so the target is always meaningful.
TARGET_KB_MIN = 10
TARGET_KB_MAX = 20_480

# Office packages are zips, and the 30 MB cap counts only the *compressed* upload. Deflate can
# expand ~1000:1, so the gate refuses an archive whose declared contents exceed these budgets
# before any entry is decompressed: per part, in total, and in part count. A legitimate
# DOCX/PPTX has well under 100 parts and unpacks to little more than its compressed size.
MAX_OFFICE_PART_MB = 200
MAX_OFFICE_TOTAL_MB = 400
MAX_OFFICE_ENTRIES = 4_096
MAX_OFFICE_MERGE_FILES = 50

# In-request pypdf work is bounded by what a request asks for, not only by what it uploads: a
# ~200 KB form field could name 100,000 organize outputs (a 49 MB answer from a 2 KB PDF) or a
# merge plan with unbounded blocks. Page selections are capped by the source-page limit (see
# source_page_cap and parse_page_selection); a merge plan gets its own block and output-page
# budgets. Raw page-spec strings are also length-capped upfront before splitting.
MAX_MERGE_PLAN_BLOCKS = 200
MAX_MERGE_PLAN_PAGES = 3_000
MAX_SPLIT_RANGES = 200
MAX_PAGES_SPEC_CHARS = 16_384


def source_page_cap() -> int:
    """The configured source-page cap shared by selections and text jobs (0 = disabled)."""
    return int(settings.max_source_pages)


class LimitExceeded(DomainError):
    """Base for a request that is valid but too large to serve."""

    http_status = 400


class UploadTooLarge(LimitExceeded):
    http_status = 413


class RenderBudgetExceeded(LimitExceeded):
    http_status = 400


class SourceBudgetExceeded(LimitExceeded):
    """Too many source pages for a text-only job (Markdown, diff, redact)."""

    http_status = 400


def file_size_mb() -> int:
    return settings.max_file_size_mb


def _size_of(file: Any) -> int:
    """Byte size of an uploaded file, leaving its read position at the start."""
    file.file.seek(0, 2)
    size = file.file.tell()
    file.file.seek(0)
    return size


def validate_file_size(file: Any, max_size_mb: int | None = None) -> None:
    """Per-file cap. ``max_size_mb`` overrides the configured default when a field needs its
    own limit (a signature image is capped at 5 MB, not 30)."""
    limit = file_size_mb() if max_size_mb is None else max_size_mb
    if limit and _size_of(file) > limit * 1024 * 1024:
        raise UploadTooLarge(f"File size exceeds the maximum limit of {limit}MB.")


def validate_total_size(files: list[Any], max_size_mb: int | None = None) -> None:
    """Cap the sum of every upload in one request.

    The host rejects an HTTP/1.1 request above 32 MiB before the app sees it, so a request that
    adds up past the cap would fail with an opaque infrastructure error. Refusing it here keeps
    the message actionable and leaves headroom for multipart framing.
    """
    limit = settings.max_total_upload_mb if max_size_mb is None else max_size_mb
    if limit <= 0:
        return

    total = sum(_size_of(file) for file in files)
    if total > limit * 1024 * 1024:
        raise UploadTooLarge(
            f"These files total {total / (1024 * 1024):.1f} MB, over the {limit} MB limit "
            "for one request. Remove a file or split the work into smaller batches."
        )


def validate_render_budget(page_count: int, unit: str = "pages") -> None:
    """Cap how many pages/slides one job may rasterise.

    Rasterising turns a small upload into an unbounded download (100 pages at 150 DPI is
    roughly 100-150 MB), and the archive is built in memory before it streams. The cap keeps
    one job from exhausting an instance or a browser tab.
    """
    limit = settings.max_render_pages
    if limit <= 0 or page_count <= limit:
        return

    raise RenderBudgetExceeded(
        f"This job would render {page_count} {unit}, but the limit is {limit} per job. "
        "Render a smaller page range, or split the document into parts."
    )


def validate_source_pages(page_count: int, unit: str = "pages", limit: int | None = None) -> None:
    """Cap how many source pages a text-only job may inspect."""
    cap = settings.max_source_pages if limit is None else limit
    if cap <= 0 or page_count <= cap:
        return

    raise SourceBudgetExceeded(
        f"This job would process {page_count} {unit}, but the limit is {cap} per job. "
        "Select a smaller page range, or split the document into parts."
    )
