"""Ghostscript compression, in-request.

``compress_pdf_task`` returns a :class:`CompressResult`; the router streams ``result.data`` and
names the download from ``result.download_name``. When Ghostscript cannot make the file smaller
the original bytes come back instead, with a notice code the UI can branch on.
"""

import logging
import os
import shutil
import subprocess
import time
import uuid
from dataclasses import dataclass

from app.errors import DomainError, InvalidRequest
from app.limits import TARGET_KB_MAX, TARGET_KB_MIN, validate_source_pages
from app.notices import ALREADY_OPTIMIZED, TARGET_ALREADY_MET, TARGET_NOT_REACHED
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    output_filename as output_name,
    read_bytes,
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
class CompressResult:
    data: bytes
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


def _gs_command(
    file_path: str,
    output_path: str,
    resolution: int,
    preset: str,
    *,
    force_reencode: bool = False,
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
) -> tuple[str, int]:
    output_path = os.path.join(output_dir, f"target_{uuid.uuid4()}.pdf")
    # Registered before the tool runs: a timed-out or failing rung leaves a partial file on
    # disk, and only pre-registered paths reach the finally-block cleanup. Registering after
    # the run (as this used to) leaked every partial output in tmp, which is in-memory on
    # Cloud Run.
    outputs.append(output_path)
    run_tool(
        _gs_command(file_path, output_path, resolution, preset, force_reencode=force_reencode),
        timeout=timeout,
    )
    # An empty rung is a failed run, not a "miss": without this the ladder kept searching and
    # answered TARGET_NOT_REACHED ("smallest result returned") when nothing was ever produced.
    if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        raise DomainError("Ghostscript ran but produced no output.")
    return output_path, os.path.getsize(output_path)


def _compress_to_target(
    file_path: str, original_size: int, target_bytes: int, output_dir: str
) -> tuple[bytes, bool, str, str | None]:
    """Find a Ghostscript setting at or below ``target_bytes``, or the smallest it can make.

    Returns ``(data, reached, strategy, notice_code)``. Every attempt starts from the original
    file and writes a fresh output, and the whole search is bounded by wall-clock time so a
    pathological document cannot hold the request slot for the full subprocess timeout.
    """
    started = time.monotonic()
    outputs: list[str] = []
    best_path: str | None = None
    best_size = original_size
    hit_path: str | None = None
    hit_size = 0
    hit_dpi: int | None = None
    miss_dpi: int | None = None
    attempts = 0
    last_size = 0
    force_reencode = False

    def remaining() -> int:
        return int(TARGET_SEARCH_TIMEOUT_SEC - (time.monotonic() - started))

    try:
        for dpi, preset in _TARGET_LADDER:
            budget = remaining()
            if budget <= 2:
                break
            out, size = _target_attempt(
                file_path,
                output_dir,
                dpi,
                preset,
                min(60, max(5, budget)),
                outputs,
                force_reencode=force_reencode,
            )
            attempts += 1
            if size and last_size and size == last_size:
                # Two rungs produced the same bytes: pass-through is hiding the resolution
                # change. Force re-encoding for every subsequent (lower) rung.
                force_reencode = True
            last_size = size
            if size and size < best_size:
                best_path, best_size = out, size
            if size and size <= target_bytes:
                hit_path, hit_size, hit_dpi = out, size, dpi
                break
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
                )
                attempts += 1
                if size and last_size and size == last_size:
                    force_reencode = True
                last_size = size
                if size and size < best_size:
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
            return read_bytes(hit_path), True, f"target dpi={hit_dpi}, attempts={attempts}", None

        if best_path and best_size < original_size:
            logger.info(
                "Target compression missed %s bytes; best effort %s bytes after %s attempt(s)",
                target_bytes,
                best_size,
                attempts,
            )
            return (
                read_bytes(best_path),
                False,
                f"best_effort bytes={best_size}, attempts={attempts}",
                TARGET_NOT_REACHED,
            )

        logger.info("Target compression could not beat the original %s bytes", original_size)
        return read_bytes(file_path), False, "no_improvement", TARGET_NOT_REACHED
    finally:
        for path in outputs:
            if path and os.path.exists(path):
                try:
                    os.remove(path)
                except OSError as cleanup_err:
                    logger.warning("Failed to remove %s: %s", path, cleanup_err)


def _require_readable_pdf(file_path: str) -> None:
    """Refuse an input compress cannot honestly answer for.

    A corrupt file used to flow straight into the "already optimized / already below target"
    short-circuits and come back as a 200 carrying the broken bytes; an encrypted one made
    Ghostscript fail late. One cheap read here makes both a 4xx before any subprocess runs,
    and enforces MAX_SOURCE_PAGES because Ghostscript processes every page of the document.
    """
    try:
        from pypdf import PdfReader

        reader = PdfReader(file_path)
        if reader.is_encrypted:
            require_pypdf_unlocked(file_path, "Unlock this PDF before compressing it.")
        elif len(reader.pages) == 0:
            raise InvalidRequest("This PDF has no pages to compress.")
        else:
            validate_source_pages(len(reader.pages))
    except DomainError:
        raise
    except Exception:
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        )


def compress_pdf_task(
    file_path: str,
    quality: str,
    original_filename: str = None,
    target_kb: int | None = None,
) -> CompressResult:
    """Run Ghostscript compression, never returning a larger PDF than the input.

    With ``target_kb`` the preset is ignored: the task searches a short resolution ladder for
    the first output at or below the target, then reports whether it got there.
    """
    logger.info(
        "Starting compression task for %s with quality %s target_kb %s",
        file_path,
        quality,
        target_kb,
    )

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        logger.error("Input file not found: %s", file_path)
        raise FileNotFoundError(f"Input file not found: {file_path}")

    # Compress answers with the upload's own bytes when nothing beats them, so an unreadable
    # input used to come back as a 200 with an "already optimized" notice. Refuse it here:
    # encrypted through the shared seam, corrupt/truncated or oversized as a plain 400.
    try:
        _require_readable_pdf(file_path)
    except Exception:
        if os.path.exists(file_path):
            try:
                os.remove(file_path)
            except OSError as cleanup_err:
                logger.warning("Failed to remove %s: %s", file_path, cleanup_err)
        raise

    original_size = os.path.getsize(file_path)
    download_name = output_name("compressed", original_filename, extension=".pdf")

    if target_kb is not None:
        if not (TARGET_KB_MIN <= target_kb <= TARGET_KB_MAX):
            raise InvalidRequest(
                f"Target size must be between {TARGET_KB_MIN} KB and {TARGET_KB_MAX} KB."
            )
        target_bytes = target_kb * 1024
        try:
            if original_size <= target_bytes:
                data = read_bytes(file_path)
                return CompressResult(
                    data=data,
                    download_name=download_name,
                    original_size=original_size,
                    output_size=len(data),
                    notice_code=TARGET_ALREADY_MET,
                    target_bytes=target_bytes,
                    target_reached=True,
                    strategy="already_below_target",
                    returned_original=True,
                )

            data, reached, strategy, notice_code = _compress_to_target(
                file_path, original_size, target_bytes, os.path.dirname(file_path)
            )
            # Defence in depth: pdfwrite rebuilds the document and can occasionally grow an
            # already-compact vector/text PDF. Never hand back a larger file than the upload.
            if len(data) >= original_size:
                logger.info(
                    "Target compression result %s bytes is not smaller than %s; returning original",
                    len(data),
                    original_size,
                )
                data = read_bytes(file_path)
                reached = False
                notice_code = TARGET_NOT_REACHED
                strategy = "no_improvement"
            return CompressResult(
                data=data,
                download_name=download_name,
                original_size=original_size,
                output_size=len(data),
                already_optimized=len(data) >= original_size,
                notice_code=notice_code,
                target_bytes=target_bytes,
                target_reached=reached,
                strategy=strategy,
                # "no_improvement" means the ladder never beat the upload, so the bytes
                # handed back are the original file, signature and all.
                returned_original=strategy == "no_improvement",
            )
        except subprocess.TimeoutExpired:
            logger.error("Target compression timed out")
            raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
        except subprocess.CalledProcessError as e:
            logger.error("Ghostscript failed during target compression: %s", e.stderr)
            raise DomainError("Ghostscript could not compress this PDF.") from e
        finally:
            if os.path.exists(file_path):
                try:
                    os.remove(file_path)
                except OSError as cleanup_err:
                    logger.warning("Failed to remove %s: %s", file_path, cleanup_err)

    level = quality.lower()
    resolution, jpeg = QUALITY_PRESETS.get(level, QUALITY_PRESETS["medium"])
    preset = _GS_SETTINGS.get(level, _GS_SETTINGS["medium"])

    output_path = os.path.join(os.path.dirname(file_path), f"compressed_{uuid.uuid4()}.pdf")

    gs_cmd = [
        _resolve_ghostscript_binary(),
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        f"-dPDFSETTINGS={preset}",
        *_downsample_args(resolution, jpeg),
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

        already_optimized = os.path.getsize(output_path) >= original_size
        data = read_bytes(file_path if already_optimized else output_path)
        notice_code = None
        if already_optimized:
            notice_code = ALREADY_OPTIMIZED
            logger.info(
                "Compression made no size improvement (%s -> %s bytes); returning original.",
                original_size,
                os.path.getsize(output_path),
            )

        download_name = output_name("compressed", original_filename, extension=".pdf")
        logger.info("PDF compression completed successfully.")
        return CompressResult(
            data=data,
            download_name=download_name,
            original_size=original_size,
            output_size=len(data),
            already_optimized=already_optimized,
            notice_code=notice_code,
            returned_original=already_optimized,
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
        for path in (file_path, output_path):
            if path and os.path.exists(path):
                try:
                    os.remove(path)
                except OSError as cleanup_err:
                    logger.warning("Failed to remove %s: %s", path, cleanup_err)
