"""The pure option contract for scan cleanup.

No FastAPI, NumPy, OpenCV or PyMuPDF imports live here: the router validates an upload with this
module, and the OCR worker revalidates the same normalized values before it allocates a page.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from app.errors import InvalidRequest
from app.limits import MAX_ENHANCE_PIXELS, MAX_SCANNED_PAGES

# Re-exported by enhance_scan/__init__ so callers read the caps from the package.
__all__ = ["MAX_ENHANCE_PIXELS", "MAX_SCANNED_PAGES"]

EnhanceMode = Literal["ocr_clean", "bw_print", "color_clean"]

ENHANCE_MODES: tuple[EnhanceMode, ...] = ("ocr_clean", "bw_print", "color_clean")

# OCR wants clean grayscale, not a hard binary image. The other modes are kept in the engine for
# direct tests and future tools, but the OCR entry point only exposes the ocr_clean default.
DEFAULT_MODE: EnhanceMode = "ocr_clean"

MIN_ENHANCE_DPI = 150
MAX_ENHANCE_DPI = 300
DEFAULT_ENHANCE_DPI = 300

# The inner budget is cooperative (checked between pages); the runner keeps the hard 60-second
# kill as the final backstop. A full enhance + OCR chain gets a larger workflow timeout.
ENHANCE_TIME_BUDGET_SEC = 45
ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC = 120


@dataclass(frozen=True)
class EnhanceOptions:
    mode: EnhanceMode = DEFAULT_MODE
    deskew: bool = True
    remove_shadows: bool = True
    dpi: int = DEFAULT_ENHANCE_DPI
    only_scanned_pages: bool = True
    # Internal: OCR must not recompress enhanced pages with JPEG before ocrmypdf sees them.
    lossless_pdf: bool = True


@dataclass(frozen=True)
class PageEnhanceMetrics:
    page_index: int
    skipped_digital: bool
    deskew_deg: float


def default_ocr_options() -> EnhanceOptions:
    """The fixed pipeline used when OCR asks for scan cleanup."""
    return EnhanceOptions(
        mode=DEFAULT_MODE,
        deskew=True,
        remove_shadows=True,
        dpi=DEFAULT_ENHANCE_DPI,
        only_scanned_pages=True,
        lossless_pdf=True,
    )


def _empty(value: object) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def parse_bool(value: object, field: str, default: bool, *, strict: bool = False) -> bool:
    """Parse a form/JSON boolean.

    Empty optional multipart fields are dropped by the parser in most clients, but a literal
    empty string can still arrive. It means "use the default", matching the rest of the API.
    Workflow JSON passes ``strict=True`` so ``"true"`` is not silently accepted as a boolean.
    """
    if _empty(value):
        return default
    if isinstance(value, bool):
        return value
    if strict:
        raise InvalidRequest(f"{field} must be true or false.")
    if isinstance(value, str):
        text = value.strip().lower()
        if text in {"1", "true", "yes", "on"}:
            return True
        if text in {"0", "false", "no", "off"}:
            return False
    raise InvalidRequest(f"{field} must be true or false.")


def parse_mode(value: object, default: EnhanceMode = DEFAULT_MODE) -> EnhanceMode:
    if _empty(value):
        return default
    if not isinstance(value, str):
        raise InvalidRequest("mode must be ocr_clean, bw_print or color_clean.")
    mode = value.strip().lower()
    if mode not in ENHANCE_MODES:
        raise InvalidRequest("mode must be ocr_clean, bw_print or color_clean.")
    return mode  # type: ignore[return-value]


def parse_dpi(value: object, default: int = DEFAULT_ENHANCE_DPI) -> int:
    if _empty(value):
        return default
    if isinstance(value, bool):
        raise InvalidRequest(f"dpi must be between {MIN_ENHANCE_DPI} and {MAX_ENHANCE_DPI}.")
    try:
        dpi = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError) as exc:
        raise InvalidRequest(
            f"dpi must be between {MIN_ENHANCE_DPI} and {MAX_ENHANCE_DPI}."
        ) from exc
    if not (MIN_ENHANCE_DPI <= dpi <= MAX_ENHANCE_DPI):
        raise InvalidRequest(
            f"dpi must be between {MIN_ENHANCE_DPI} and {MAX_ENHANCE_DPI}."
        )
    return dpi


def parse_options(
    *,
    mode: object = None,
    deskew: object = None,
    remove_shadows: object = None,
    only_scanned_pages: object = None,
    dpi: object = None,
    lossless_pdf: bool = True,
    strict_bools: bool = False,
) -> EnhanceOptions:
    """Normalize form values or a workflow options object.

    ``strict_bools`` is used for workflow JSON. The router keeps the friendly form parsing that
    accepts ``true``/``false``/``1``/``0``.
    """
    return EnhanceOptions(
        mode=parse_mode(mode),
        deskew=parse_bool(
            deskew, "deskew", True, strict=strict_bools
        ),
        remove_shadows=parse_bool(
            remove_shadows, "remove_shadows", True, strict=strict_bools
        ),
        only_scanned_pages=parse_bool(
            only_scanned_pages, "only_scanned_pages", True, strict=strict_bools
        ),
        dpi=parse_dpi(dpi),
        lossless_pdf=lossless_pdf,
    )
