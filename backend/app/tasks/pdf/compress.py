"""Ghostscript compression, in-request.

``compress_pdf_task`` returns a :class:`CompressResult`; the router streams ``result.data`` and
names the download from ``result.download_name``. When Ghostscript cannot make the file smaller
the original bytes come back instead, with a notice code the UI can branch on.
"""

import logging
import os
import re
import shutil
import subprocess
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import ClassVar

from pypdf.generic import IndirectObject, NullObject

from app.errors import DomainError, InvalidRequest
from app.limits import TARGET_KB_MAX, TARGET_KB_MIN, validate_source_pages
from app.notices import ALREADY_OPTIMIZED, TARGET_ALREADY_MET, TARGET_NOT_REACHED
from app.pdf_signatures import has_digital_signature_reader
from app.tasks.artifacts import ArtifactResultMixin
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
    run_tool,
)
from app.tasks.pdf.encrypted import require_pypdf_unlocked

logger = logging.getLogger(__name__)

# `quality` -> (mono/gray/colour resolution, JPEG-encode photos). One table so a new level is a
# row rather than a fourth copy of an eleven-line argv block — the copy had already drifted
# (`high` used 60 DPI for colour and 100 DPI for mono).
QUALITY_PRESETS: dict[str, tuple[int, bool]] = {
    "low": (240, False),
    "medium": (100, True),
    "high": (60, True),
}

_GS_SETTINGS = {
    "low": "/printer",
    "medium": "/ebook",
    "high": "/screen",
}

# Target-size search. Each attempt re-reads the original file (never the previous output), so
# generational JPEG artifacts cannot compound. The ladder is deliberately short: a request has
# ~60 s on Cloud Run and each pass is a full Ghostscript run.
TARGET_SEARCH_TIMEOUT_SEC = 35
_MAX_XOBJECT_DEPTH = 32
_TARGET_LADDER: tuple[tuple[int, str], ...] = (
    (150, "/ebook"),
    (110, "/ebook"),
    (80, "/screen"),
    (60, "/screen"),
    (45, "/screen"),
)


def _resolve_ghostscript_binary() -> str:
    """Resolve the Ghostscript binary across platforms.

    On Windows the executable is ``gswin64c.exe``/``gswin32c.exe``, so probe ``shutil.which``
    first, then ``GHOSTSCRIPT_PATH``, then the well-known install locations. Never hardcode one
    developer's install directory: that only works on that machine.
    """
    configured = os.environ.get("GHOSTSCRIPT_PATH")
    if configured and os.path.exists(configured):
        return configured

    for name in ("gswin64c", "gswin32c", "gs"):
        found = shutil.which(name)
        if found:
            return found

    candidates = [
        r"C:\Program Files\gs\bin\gswin64c.exe",
        r"C:\Program Files (x86)\gs\bin\gswin32c.exe",
    ]
    for path in candidates:
        if os.path.exists(path):
            return path

    raise DomainError(
        "Ghostscript is not installed or not on PATH. "
        "Install Ghostscript (gswin64c/gswin32c on Windows, gs elsewhere) "
        "and ensure it is reachable via PATH."
    )


def _downsample_args(resolution: int, jpeg: bool) -> list[str]:
    args = [
        "-dDownsampleColorImages=true",
        "-dColorImageDownsampleType=/Bicubic",
        f"-dColorImageResolution={resolution}",
        "-dDownsampleGrayImages=true",
        "-dGrayImageDownsampleType=/Bicubic",
        f"-dGrayImageResolution={resolution}",
        "-dDownsampleMonoImages=true",
        "-dMonoImageDownsampleType=/Bicubic",
        f"-dMonoImageResolution={resolution}",
    ]
    if jpeg:
        args += ["-dColorImageFilter=/DCTEncode", "-dGrayImageFilter=/DCTEncode"]
    return args


@dataclass(frozen=True)
class PdfProfile:
    signatures_invalidated: bool
    has_images: bool
    total_image_bytes: int
    has_unsubsetted_fonts: bool = False


@dataclass(frozen=True)
class CompressResult(ArtifactResultMixin):
    _require_payload: ClassVar[bool] = True

    download_name: str
    original_size: int
    output_size: int
    already_optimized: bool = False
    notice_code: str | None = None
    target_bytes: int | None = None
    target_reached: bool | None = None
    strategy: str | None = None
    # True when the returned bytes are the untouched upload. The router uses it to decide
    # which advisory wins: a rewrite of a signed PDF invalidates the signature, the original
    # returned unchanged does not.
    returned_original: bool = True
    signatures_invalidated: bool = False
    artifact: FileArtifact | None = None
    _data: bytes | None = field(default=None, repr=False)

    def __init__(
        self,
        *,
        download_name: str,
        original_size: int,
        output_size: int,
        already_optimized: bool = False,
        notice_code: str | None = None,
        target_bytes: int | None = None,
        target_reached: bool | None = None,
        strategy: str | None = None,
        returned_original: bool = True,
        signatures_invalidated: bool = False,
        artifact: FileArtifact | None = None,
        data: bytes | None = None,
    ) -> None:
        object.__setattr__(self, "download_name", download_name)
        object.__setattr__(self, "original_size", original_size)
        object.__setattr__(self, "output_size", output_size)
        object.__setattr__(self, "already_optimized", already_optimized)
        object.__setattr__(self, "notice_code", notice_code)
        object.__setattr__(self, "target_bytes", target_bytes)
        object.__setattr__(self, "target_reached", target_reached)
        object.__setattr__(self, "strategy", strategy)
        object.__setattr__(self, "returned_original", returned_original)
        object.__setattr__(self, "signatures_invalidated", signatures_invalidated)
        object.__setattr__(self, "artifact", artifact)
        object.__setattr__(self, "_data", data)


def _transform_gs_args(
    *,
    grayscale: bool = False,
    linearize: bool = False,
    include_passthrough: bool = True,
) -> list[str]:
    args: list[str] = []
    if grayscale:
        args += [
            "-sColorConversionStrategy=Gray",
            "-dProcessColorModel=/DeviceGray",
        ]
        if include_passthrough:
            args.append("-dPassThroughJPEGImages=false")
    if linearize:
        args.append("-dFastWebView=true")
    return args


def _gs_command(
    file_path: str,
    output_path: str,
    resolution: int,
    preset: str,
    *,
    force_reencode: bool = False,
    grayscale: bool = False,
    linearize: bool = False,
) -> list[str]:
    args = [
        _resolve_ghostscript_binary(),
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        f"-dPDFSETTINGS={preset}",
        *_downsample_args(resolution, jpeg=True),
    ]
    if force_reencode:
        # Modern Ghostscript passes existing JPEGs through unless downsampling actually fires;
        # the 1.5x default threshold can leave two DPI rungs byte-identical. Force a re-encode
        # on the lower rungs once that is observed.
        args += [
            "-dColorImageDownsampleThreshold=1.0",
            "-dGrayImageDownsampleThreshold=1.0",
            "-dMonoImageDownsampleThreshold=1.0",
            "-dPassThroughJPEGImages=false",
        ]
    args += _transform_gs_args(
        grayscale=grayscale,
        linearize=linearize,
        include_passthrough=not force_reencode,
    )
    args += [
        "-dNOPAUSE",
        "-dQUIET",
        "-dBATCH",
        f"-sOutputFile={output_path}",
        file_path,
    ]
    return args


def _target_attempt(
    file_path: str,
    output_dir: str,
    resolution: int,
    preset: str,
    timeout: int,
    outputs: list[str],
    *,
    force_reencode: bool = False,
    grayscale: bool = False,
    linearize: bool = False,
) -> tuple[str, int]:
    output_path = os.path.join(output_dir, f"target_{uuid.uuid4()}.pdf")
    # Registered before the tool runs: a timed-out or failing rung leaves a partial file on
    # disk, and only pre-registered paths reach the finally-block cleanup. Registering after
    # the run (as this used to) leaked every partial output in tmp, which is in-memory on
    # Cloud Run.
    outputs.append(output_path)
    run_tool(
        _gs_command(
            file_path,
            output_path,
            resolution,
            preset,
            force_reencode=force_reencode,
            grayscale=grayscale,
            linearize=linearize,
        ),
        timeout=timeout,
    )
    # An empty rung is a failed run, not a "miss": without this the ladder kept searching and
    # answered TARGET_NOT_REACHED ("smallest result returned") when nothing was ever produced.
    if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        raise DomainError("Ghostscript ran but produced no output.")
    return output_path, os.path.getsize(output_path)


def _compress_to_target(
    file_path: str,
    original_size: int,
    target_bytes: int,
    output_dir: str,
    *,
    grayscale: bool = False,
    linearize: bool = False,
) -> tuple[str, bool, str, str | None]:
    """Find a Ghostscript setting at or below ``target_bytes``, or the smallest it can make.

    Returns ``(result_path, reached, strategy, notice_code)``. Every attempt starts from the
    original file and writes a fresh output, and the whole search is bounded by wall-clock time
    so a pathological document cannot hold the request slot for the full subprocess timeout.
    """
    started = time.monotonic()
    outputs: list[str] = []
    transform_requested = grayscale or linearize
    best_path: str | None = None
    best_size = original_size
    hit_path: str | None = None
    hit_size = 0
    hit_dpi: int | None = None
    miss_dpi: int | None = None
    attempts = 0
    last_size = 0
    force_reencode = False
    chosen_path: str | None = None

    def remaining() -> int:
        return int(TARGET_SEARCH_TIMEOUT_SEC - (time.monotonic() - started))

    try:
        for dpi, preset in _TARGET_LADDER:
            budget = remaining()
            if budget <= 2:
                break
            used_force_reencode = force_reencode
            out, size = _target_attempt(
                file_path,
                output_dir,
                dpi,
                preset,
                min(60, max(5, budget)),
                outputs,
                force_reencode=used_force_reencode,
                grayscale=grayscale,
                linearize=linearize,
            )
            attempts += 1
            if size and (
                (transform_requested and (best_path is None or size < best_size))
                or size < best_size
            ):
                best_path, best_size = out, size
            if size and size <= target_bytes:
                hit_path, hit_size, hit_dpi = out, size, dpi
                break
            if size and last_size:
                if used_force_reencode and size >= last_size:
                    # Forced JPEG re-encoding is already active and lowering DPI further
                    # produced identical or larger output; stop the ladder early.
                    logger.info(
                        "Target compression plateaued at %s bytes (prev %s) with force_reencode; "
                        "exiting ladder after %s attempt(s)",
                        size,
                        last_size,
                        attempts,
                    )
                    break
                if size == last_size:
                    # Two rungs produced the same bytes: pass-through is hiding the resolution
                    # change. Force re-encoding for every subsequent (lower) rung.
                    force_reencode = True
            last_size = size
            miss_dpi = dpi

        # A coarse ladder can overshoot (e.g. 110 misses, 80 hits). Two refinement steps recover
        # sharpness without turning the request into a long binary search.
        if hit_path and hit_dpi and miss_dpi:
            lo, hi = hit_dpi, miss_dpi
            for _ in range(2):
                budget = remaining()
                if budget <= 2:
                    break
                mid = (lo + hi) // 2
                if mid <= lo or mid >= hi:
                    break
                out, size = _target_attempt(
                    file_path,
                    output_dir,
                    mid,
                    "/ebook" if mid >= 90 else "/screen",
                    min(60, max(5, budget)),
                    outputs,
                    force_reencode=force_reencode,
                    grayscale=grayscale,
                    linearize=linearize,
                )
                attempts += 1
                if size and last_size and size == last_size:
                    force_reencode = True
                last_size = size
                if size and (
                    (transform_requested and (best_path is None or size < best_size))
                    or size < best_size
                ):
                    best_path, best_size = out, size
                if size and size <= target_bytes:
                    lo, hit_path, hit_size, hit_dpi = mid, out, size, mid
                else:
                    hi = mid

        if hit_path:
            logger.info(
                "Target compression hit %s bytes at %s DPI after %s attempt(s)",
                hit_size,
                hit_dpi,
                attempts,
            )
            chosen_path = hit_path
            return hit_path, True, f"target dpi={hit_dpi}, attempts={attempts}", None

        if best_path and (transform_requested or best_size < original_size):
            logger.info(
                "Target compression missed %s bytes; best effort %s bytes after %s attempt(s)",
                target_bytes,
                best_size,
                attempts,
            )
            chosen_path = best_path
            return (
                best_path,
                False,
                f"best_effort bytes={best_size}, attempts={attempts}",
                TARGET_NOT_REACHED,
            )

        logger.info("Target compression could not beat the original %s bytes", original_size)
        return file_path, False, "no_improvement", TARGET_NOT_REACHED
    finally:
        for path in outputs:
            if path and path != chosen_path and os.path.exists(path):
                try:
                    os.remove(path)
                except OSError as cleanup_err:
                    logger.warning("Failed to remove %s: %s", path, cleanup_err)


def _deref(obj: object) -> object:
    if isinstance(obj, IndirectObject):
        return obj.get_object()
    return obj


def _stream_byte_length(obj: object) -> int:
    data = getattr(obj, "_data", None)
    if isinstance(data, (bytes, bytearray)):
        return len(data)
    if isinstance(obj, Mapping):
        length = _deref(obj.get("/Length"))
        try:
            return int(length) if length is not None else 0
        except (TypeError, ValueError):
            return 0
    return 0


def _page_resources(page: object) -> object:
    current = page
    seen_nodes: set[int] = set()
    for _ in range(_MAX_XOBJECT_DEPTH):
        node = _deref(current)
        if not isinstance(node, Mapping):
            return None
        node_id = id(node)
        if node_id in seen_nodes:
            return None
        seen_nodes.add(node_id)
        resources = node.get("/Resources")
        if resources is not None:
            return resources
        parent = node.get("/Parent")
        if parent is None:
            return None
        current = parent
    return None


def _inspect_resources_for_images(
    resources_ref: object,
    visited: set[tuple[int, int] | tuple[str, int]],
    depth: int,
) -> tuple[bool, int] | None:
    """Return ``(has_images, total_image_bytes)`` or ``None`` if depth exceeds the safe cap."""
    if depth > _MAX_XOBJECT_DEPTH:
        return None
    resources = _deref(resources_ref)
    if not isinstance(resources, Mapping):
        return False, 0
    xobjects = _deref(resources.get("/XObject"))
    if not isinstance(xobjects, Mapping):
        return False, 0

    has_images = False
    total_bytes = 0
    for xobj_ref in xobjects.values():
        key: tuple[int, int] | tuple[str, int] | None = (
            (xobj_ref.idnum, xobj_ref.generation) if isinstance(xobj_ref, IndirectObject) else None
        )
        xobj = _deref(xobj_ref)
        if key is None:
            key = ("id", id(xobj))
        if key in visited:
            continue
        visited.add(key)
        if not isinstance(xobj, Mapping):
            continue
        subtype = _deref(xobj.get("/Subtype"))
        subtype_name = str(subtype) if subtype is not None else ""
        if subtype_name == "/Image":
            has_images = True
            total_bytes += _stream_byte_length(xobj)
        elif subtype_name == "/Form":
            # A Form XObject without its own /Resources inherits the resources of the
            # page (or enclosing form) that invokes it; recursing with the containing
            # dict covers that case. `visited` still bounds re-entry per XObject.
            nested_resources = xobj.get("/Resources")
            nested = _inspect_resources_for_images(
                nested_resources if nested_resources is not None else resources,
                visited,
                depth + 1,
            )
            if nested is None:
                return None
            child_has_images, child_bytes = nested
            has_images = has_images or child_has_images
            total_bytes += child_bytes
    return has_images, total_bytes


def _inspect_pdf_images(reader: object) -> tuple[bool, int]:
    """Detect embedded image XObjects across all pages, falling back to ``True`` on anomalies.

    Known blind spots (misclassification only loses compression opportunity — the lossless
    path clones every object, so output stays valid and never larger): inline images
    (``BI … EI`` in content streams, no XObject exists), annotation appearance streams,
    tiling patterns, and Type3 CharProcs are not inspected.
    """
    visited: set[tuple[int, int] | tuple[str, int]] = set()
    has_images = False
    total_bytes = 0
    try:
        for page in getattr(reader, "pages", ()):
            resources = _page_resources(page)
            if resources is None:
                continue
            result = _inspect_resources_for_images(resources, visited, depth=0)
            if result is None:
                logger.warning(
                    "PDF XObject nesting exceeded depth %s; falling back to Ghostscript",
                    _MAX_XOBJECT_DEPTH,
                )
                return True, 0
            page_has_images, page_bytes = result
            has_images = has_images or page_has_images
            total_bytes += page_bytes
        return has_images, total_bytes
    except Exception as exc:
        logger.warning("PDF image preflight failed (%s); falling back to Ghostscript", exc)
        return True, 0


_SUBSET_FONT_PREFIX_RE = re.compile(r"^[A-Z]{6}\+.+")
_EMBEDDED_FONT_STREAM_KEYS = ("/FontFile", "/FontFile2", "/FontFile3")


def _has_subset_font_prefix(base_font: object) -> bool:
    if base_font is None:
        return False
    name = str(base_font).lstrip("/")
    return bool(_SUBSET_FONT_PREFIX_RE.match(name))


def _inspect_font_for_unsubsetted(
    font_ref: object,
    visited_fonts: set[tuple[int, int] | tuple[str, int]],
    parent_base_font: object = None,
) -> bool:
    key: tuple[int, int] | tuple[str, int] | None = (
        (font_ref.idnum, font_ref.generation) if isinstance(font_ref, IndirectObject) else None
    )
    font = _deref(font_ref)
    if key is None:
        key = ("id", id(font))
    if key in visited_fonts:
        return False
    visited_fonts.add(key)
    if not isinstance(font, Mapping):
        return False

    base_font = _deref(font.get("/BaseFont"))
    effective_base_font = base_font if base_font is not None else parent_base_font

    descriptor = _deref(font.get("/FontDescriptor"))
    if isinstance(descriptor, Mapping):
        has_embedded_stream = any(
            (stream := _deref(descriptor.get(stream_key))) is not None
            and not isinstance(stream, NullObject)
            for stream_key in _EMBEDDED_FONT_STREAM_KEYS
        )
        if has_embedded_stream:
            font_name = (
                effective_base_font
                if effective_base_font is not None
                else _deref(descriptor.get("/FontName"))
            )
            if not _has_subset_font_prefix(font_name):
                return True

    descendants = _deref(font.get("/DescendantFonts"))
    if isinstance(descendants, (list, tuple)):
        for desc_ref in descendants:
            if _inspect_font_for_unsubsetted(
                desc_ref, visited_fonts, parent_base_font=effective_base_font
            ):
                return True
    return False


def _inspect_resources_for_fonts(
    resources_ref: object,
    visited_xobjects: set[tuple[int, int] | tuple[str, int]],
    visited_fonts: set[tuple[int, int] | tuple[str, int]],
    depth: int,
) -> bool | None:
    """Return ``True`` if an un-subsetted embedded font is found, or ``None`` on depth overflow."""
    if depth > _MAX_XOBJECT_DEPTH:
        return None
    resources = _deref(resources_ref)
    if not isinstance(resources, Mapping):
        return False

    fonts = _deref(resources.get("/Font"))
    if isinstance(fonts, Mapping):
        for font_ref in fonts.values():
            if _inspect_font_for_unsubsetted(font_ref, visited_fonts):
                return True

    xobjects = _deref(resources.get("/XObject"))
    if not isinstance(xobjects, Mapping):
        return False

    for xobj_ref in xobjects.values():
        key: tuple[int, int] | tuple[str, int] | None = (
            (xobj_ref.idnum, xobj_ref.generation) if isinstance(xobj_ref, IndirectObject) else None
        )
        xobj = _deref(xobj_ref)
        if key is None:
            key = ("id", id(xobj))
        if key in visited_xobjects:
            continue
        visited_xobjects.add(key)
        if not isinstance(xobj, Mapping):
            continue
        subtype = _deref(xobj.get("/Subtype"))
        if str(subtype) == "/Form":
            nested_resources = xobj.get("/Resources")
            nested = _inspect_resources_for_fonts(
                nested_resources if nested_resources is not None else resources,
                visited_xobjects,
                visited_fonts,
                depth + 1,
            )
            if nested is None:
                return None
            if nested:
                return True
    return False


def _inspect_pdf_fonts(reader: object) -> bool:
    """Detect un-subsetted embedded fonts across all pages, falling back to ``True`` on anomalies.

    Known blind spots (mirroring ``_inspect_pdf_images``; a miss only loses the Ghostscript
    compression opportunity — output stays valid and never larger): fonts reachable only via
    AcroForm ``/DR``, annotation appearance streams, tiling patterns, or Type3 CharProcs are
    not inspected.
    """
    visited_xobjects: set[tuple[int, int] | tuple[str, int]] = set()
    visited_fonts: set[tuple[int, int] | tuple[str, int]] = set()
    try:
        for page in getattr(reader, "pages", ()):
            resources = _page_resources(page)
            if resources is None:
                continue
            result = _inspect_resources_for_fonts(
                resources, visited_xobjects, visited_fonts, depth=0
            )
            if result is None:
                logger.warning(
                    "PDF font inspection exceeded XObject depth %s; falling back to Ghostscript",
                    _MAX_XOBJECT_DEPTH,
                )
                return True
            if result:
                return True
        return False
    except Exception as exc:
        logger.warning("PDF font preflight failed (%s); falling back to Ghostscript", exc)
        return True


def _compress_lossless_pypdf(file_path: str, output_path: str) -> int | None:
    """Run an in-process lossless optimization pass with ``pypdf`` for zero-image PDFs."""
    try:
        from pypdf import PdfWriter

        writer = PdfWriter(clone_from=file_path)
        for page in writer.pages:
            page.compress_content_streams()
        writer.compress_identical_objects()
        with open(output_path, "wb") as handle:
            writer.write(handle)
        if not os.path.exists(output_path):
            return None
        size = os.path.getsize(output_path)
        return size if size > 0 else None
    except Exception as exc:
        logger.warning("In-process pypdf lossless optimization failed: %s", exc)
        return None


def _require_readable_pdf(file_path: str) -> PdfProfile:
    """Refuse an input compress cannot honestly answer for, and profile signatures & images.

    A corrupt file used to flow straight into the "already optimized / already below target"
    short-circuits and come back as a 200 carrying the broken bytes; an encrypted one made
    Ghostscript fail late. One cheap read here makes both a 4xx before any subprocess runs,
    enforces MAX_SOURCE_PAGES (Ghostscript processes every page), and fuses digital signature
    and image-object detection into the same ``PdfReader`` open.
    """
    try:
        from pypdf import PdfReader

        reader = PdfReader(file_path)
        if reader.is_encrypted:
            require_pypdf_unlocked(file_path, "Unlock this PDF before compressing it.")
        elif len(reader.pages) == 0:
            raise InvalidRequest("This PDF has no pages to compress.")
        validate_source_pages(len(reader.pages))
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        has_images, total_image_bytes = _inspect_pdf_images(reader)
        has_unsubsetted_fonts = _inspect_pdf_fonts(reader)
        return PdfProfile(
            signatures_invalidated=signatures_invalidated,
            has_images=has_images,
            total_image_bytes=total_image_bytes,
            has_unsubsetted_fonts=has_unsubsetted_fonts,
        )
    except DomainError:
        raise
    except Exception:
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        )


def compress_pdf_task(
    file_path: str,
    quality: str,
    original_filename: str | None = None,
    target_kb: int | None = None,
    *,
    grayscale: bool = False,
    linearize: bool = False,
) -> CompressResult:
    """Run Ghostscript compression, never returning a larger PDF than the input.

    With ``target_kb`` the preset is ignored: the task searches a short resolution ladder for
    the first output at or below the target, then reports whether it got there. When
    ``grayscale`` or ``linearize`` is requested, the transformed Ghostscript output is always
    kept rather than falling back to the untouched original or lossless-only pass.
    """
    logger.info(
        "Starting compression task for %s with quality %s target_kb %s grayscale %s linearize %s",
        file_path,
        quality,
        target_kb,
        grayscale,
        linearize,
    )

    transform_requested = grayscale or linearize

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        logger.error("Input file not found: %s", file_path)
        raise FileNotFoundError(f"Input file not found: {file_path}")

    # Compress answers with the upload's own bytes when nothing beats them, so an unreadable
    # input used to come back as a 200 with an "already optimized" notice. Refuse it here:
    # encrypted through the shared seam, corrupt/truncated or oversized as a plain 400.
    try:
        profile = _require_readable_pdf(file_path)
    except Exception:
        cleanup_paths(file_path)
        raise
    signatures_invalidated = profile.signatures_invalidated

    original_size = os.path.getsize(file_path)
    download_name = output_name("compressed", original_filename, extension=".pdf")
    output_dir = os.path.dirname(file_path)

    if target_kb is not None:
        if not (TARGET_KB_MIN <= target_kb <= TARGET_KB_MAX):
            raise InvalidRequest(
                f"Target size must be between {TARGET_KB_MIN} KB and {TARGET_KB_MAX} KB."
            )
        target_bytes = target_kb * 1024
        output_path = os.path.join(output_dir, f"compressed_{uuid.uuid4()}.pdf")
        result_path: str | None = None
        keep_output = False
        try:
            if original_size <= target_bytes and not transform_requested:
                os.replace(file_path, output_path)
                keep_output = True
                return CompressResult(
                    artifact=FileArtifact(
                        path=output_path,
                        download_name=download_name,
                        cleanup_paths=(output_path,),
                    ),
                    download_name=download_name,
                    original_size=original_size,
                    output_size=original_size,
                    notice_code=TARGET_ALREADY_MET,
                    target_bytes=target_bytes,
                    target_reached=True,
                    strategy="already_below_target",
                    returned_original=True,
                    signatures_invalidated=signatures_invalidated,
                )

            lossless_size: int | None = None
            if not profile.has_images and not transform_requested:
                lossless_size = _compress_lossless_pypdf(file_path, output_path)
                if (
                    lossless_size is not None
                    and lossless_size < original_size
                    and lossless_size <= target_bytes
                ):
                    keep_output = True
                    return CompressResult(
                        artifact=FileArtifact(
                            path=output_path,
                            download_name=download_name,
                            cleanup_paths=(output_path,),
                        ),
                        download_name=download_name,
                        original_size=original_size,
                        output_size=lossless_size,
                        already_optimized=False,
                        notice_code=None,
                        target_bytes=target_bytes,
                        target_reached=True,
                        strategy="lossless_pypdf",
                        returned_original=False,
                        signatures_invalidated=signatures_invalidated,
                    )
                if lossless_size is not None and not profile.has_unsubsetted_fonts:
                    if lossless_size < original_size:
                        keep_output = True
                        return CompressResult(
                            artifact=FileArtifact(
                                path=output_path,
                                download_name=download_name,
                                cleanup_paths=(output_path,),
                            ),
                            download_name=download_name,
                            original_size=original_size,
                            output_size=lossless_size,
                            already_optimized=False,
                            notice_code=TARGET_NOT_REACHED,
                            target_bytes=target_bytes,
                            target_reached=False,
                            strategy=f"lossless_pypdf bytes={lossless_size}",
                            returned_original=False,
                            signatures_invalidated=signatures_invalidated,
                        )
                    os.replace(file_path, output_path)
                    keep_output = True
                    return CompressResult(
                        artifact=FileArtifact(
                            path=output_path,
                            download_name=download_name,
                            cleanup_paths=(output_path,),
                        ),
                        download_name=download_name,
                        original_size=original_size,
                        output_size=original_size,
                        already_optimized=True,
                        notice_code=TARGET_NOT_REACHED,
                        target_bytes=target_bytes,
                        target_reached=False,
                        strategy="no_improvement",
                        returned_original=True,
                        signatures_invalidated=signatures_invalidated,
                    )
                # Fall through to Ghostscript: lossless failed or the PDF embeds
                # un-subsetted fonts that Ghostscript can subset. The ladder starts
                # from the untouched original; the smaller result is picked below.
                logger.info(
                    "Lossless pass did not reach target (%s -> %s, target %s bytes); "
                    "falling through to Ghostscript.",
                    original_size,
                    lossless_size,
                    target_bytes,
                )

            result_path, reached, strategy, notice_code = _compress_to_target(
                file_path,
                original_size,
                target_bytes,
                output_dir,
                grayscale=grayscale,
                linearize=linearize,
            )
            result_size = os.path.getsize(result_path)
            if (
                lossless_size is not None
                and lossless_size < original_size
                and lossless_size < result_size
            ):
                # Lossless beat every ladder rung (or the ladder never improved on the
                # original): hand back the lossless bytes, still honestly unreached.
                if result_path != file_path:
                    cleanup_paths(result_path)
                final_path = output_path
                final_size = lossless_size
                reached = False
                notice_code = TARGET_NOT_REACHED
                strategy = f"lossless_pypdf bytes={lossless_size}"
            # Defence in depth: pdfwrite rebuilds the document and can occasionally grow an
            # already-compact vector/text PDF. Never hand back a larger file than the upload
            # unless the caller explicitly requested a grayscale or linearization transform.
            elif result_size >= original_size and not transform_requested:
                logger.info(
                    "Target compression result %s bytes is not smaller than %s; returning original",
                    result_size,
                    original_size,
                )
                if result_path != file_path:
                    cleanup_paths(result_path)
                os.replace(file_path, output_path)
                final_path = output_path
                final_size = original_size
                reached = False
                notice_code = TARGET_NOT_REACHED
                strategy = "no_improvement"
            elif result_path == file_path:
                os.replace(file_path, output_path)
                final_path = output_path
                final_size = original_size
            else:
                if result_path != output_path:
                    cleanup_paths(output_path)
                final_path = result_path
                final_size = result_size

            keep_output = True
            return CompressResult(
                artifact=FileArtifact(
                    path=final_path,
                    download_name=download_name,
                    cleanup_paths=(final_path,),
                ),
                download_name=download_name,
                original_size=original_size,
                output_size=final_size,
                already_optimized=False if transform_requested else final_size >= original_size,
                notice_code=notice_code,
                target_bytes=target_bytes,
                target_reached=reached,
                strategy=strategy,
                # "no_improvement" means the ladder never beat the upload, so the bytes
                # handed back are the original file, signature and all.
                returned_original=strategy == "no_improvement",
                signatures_invalidated=signatures_invalidated,
            )
        except subprocess.TimeoutExpired:
            logger.error("Target compression timed out")
            raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
        except subprocess.CalledProcessError as e:
            logger.error("Ghostscript failed during target compression: %s", e.stderr)
            raise DomainError("Ghostscript could not compress this PDF.") from e
        finally:
            cleanup_paths(file_path)
            if not keep_output:
                cleanup_paths(output_path, result_path if result_path != file_path else None)

    level = quality.lower()
    resolution, jpeg = QUALITY_PRESETS.get(level, QUALITY_PRESETS["medium"])
    preset = _GS_SETTINGS.get(level, _GS_SETTINGS["medium"])

    output_path = os.path.join(output_dir, f"compressed_{uuid.uuid4()}.pdf")
    keep_output = False

    if not profile.has_images and not transform_requested:
        lossless_size = _compress_lossless_pypdf(file_path, output_path)
        if lossless_size is not None and lossless_size < original_size:
            keep_output = True
            try:
                return CompressResult(
                    artifact=FileArtifact(
                        path=output_path,
                        download_name=download_name,
                        cleanup_paths=(output_path,),
                    ),
                    download_name=download_name,
                    original_size=original_size,
                    output_size=lossless_size,
                    already_optimized=False,
                    notice_code=None,
                    strategy="lossless_pypdf",
                    returned_original=False,
                    signatures_invalidated=signatures_invalidated,
                )
            finally:
                cleanup_paths(file_path)
        if lossless_size is not None and not profile.has_unsubsetted_fonts:
            logger.info(
                "Lossless optimization made no improvement (%s -> %s bytes) on compact "
                "zero-image PDF; returning original.",
                original_size,
                lossless_size,
            )
            try:
                os.replace(file_path, output_path)
                keep_output = True
                return CompressResult(
                    artifact=FileArtifact(
                        path=output_path,
                        download_name=download_name,
                        cleanup_paths=(output_path,),
                    ),
                    download_name=download_name,
                    original_size=original_size,
                    output_size=original_size,
                    already_optimized=True,
                    notice_code=ALREADY_OPTIMIZED,
                    strategy=None,
                    returned_original=True,
                    signatures_invalidated=signatures_invalidated,
                )
            finally:
                cleanup_paths(file_path)
                if not keep_output:
                    cleanup_paths(output_path)
        # Lossless failed or the PDF has un-subsetted embedded fonts: Ghostscript can
        # still shrink via font subsetting or stream recompression, so fall through to
        # it. Its own finally owns cleanup.
        logger.info(
            "Lossless optimization failed or made no improvement (%s -> %s bytes); "
            "falling through to Ghostscript.",
            original_size,
            lossless_size,
        )
        cleanup_paths(output_path)

    gs_cmd = [
        _resolve_ghostscript_binary(),
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        f"-dPDFSETTINGS={preset}",
        *_downsample_args(resolution, jpeg),
        *_transform_gs_args(grayscale=grayscale, linearize=linearize),
        "-dNOPAUSE",
        "-dQUIET",
        "-dBATCH",
        f"-sOutputFile={output_path}",
        file_path,
    ]

    try:
        logger.info("Running command: %s", " ".join(gs_cmd))
        run_tool(gs_cmd, timeout=SUBPROCESS_TIMEOUT)

        if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
            raise DomainError("Ghostscript ran but produced no output.")

        compressed_size = os.path.getsize(output_path)
        already_optimized = (not transform_requested) and compressed_size >= original_size
        notice_code = None
        if already_optimized:
            notice_code = ALREADY_OPTIMIZED
            logger.info(
                "Compression made no size improvement (%s -> %s bytes); returning original.",
                original_size,
                compressed_size,
            )
            os.replace(file_path, output_path)
            final_size = original_size
        else:
            final_size = compressed_size

        download_name = output_name("compressed", original_filename, extension=".pdf")
        logger.info("PDF compression completed successfully.")
        keep_output = True
        return CompressResult(
            artifact=FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
            ),
            download_name=download_name,
            original_size=original_size,
            output_size=final_size,
            already_optimized=already_optimized,
            notice_code=notice_code,
            returned_original=already_optimized,
            signatures_invalidated=signatures_invalidated,
        )

    except subprocess.TimeoutExpired:
        logger.error("Ghostscript timed out after %s seconds", SUBPROCESS_TIMEOUT)
        raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
    except subprocess.CalledProcessError as e:
        logger.error("Ghostscript failed (exit code %s): %s", e.returncode, e.stderr)
        raise DomainError("Ghostscript could not compress this PDF.") from e
    except FileNotFoundError as e:
        logger.error("Ghostscript binary not found: %s", e)
        raise DomainError(str(e)) from e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
