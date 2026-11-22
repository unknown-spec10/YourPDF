"""Ghostscript compression, in-request.

``compress_pdf_task`` returns a :class:`CompressResult`; the router streams ``result.data`` and
names the download from ``result.download_name``. When Ghostscript cannot make the file smaller
the original bytes come back instead, with a notice code the UI can branch on.
"""

import logging
import os
import shutil
import subprocess
import uuid
from dataclasses import dataclass

from app.errors import DomainError
from app.notices import ALREADY_OPTIMIZED
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    read_bytes,
    resolve_path,
    run_tool,
)

from app.tasks.common import output_filename as output_name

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


def compress_pdf_task(
    file_path: str, quality: str, original_filename: str = None
) -> CompressResult:
    """Run Ghostscript compression, never returning a larger PDF than the input."""
    logger.info("Starting compression task for %s with quality %s", file_path, quality)

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        logger.error("Input file not found: %s", file_path)
        raise FileNotFoundError(f"Input file not found: {file_path}")

    original_size = os.path.getsize(file_path)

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
