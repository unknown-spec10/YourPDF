"""Shared helpers for the sync processing functions.

Centralizes the boilerplate shared across every processing module:

- path resolution relative to the backend root,
- ensuring the backend ``tmp/`` working directory exists,
- best-effort cleanup of temporary files,
- output file writing.
"""

import logging
import os
import re
import shutil
import subprocess
import sys

from app.errors import DomainError, InvalidRequest
from app.process import kill_tree as _kill_tree, popen_group_kwargs

logger = logging.getLogger(__name__)

# Shared timeout (seconds) for external tools (Ghostscript, LibreOffice, ocrmypdf)
# so crafted files can't hang a request slot forever.
SUBPROCESS_TIMEOUT = 600

# User-facing message raised when an external tool exceeds SUBPROCESS_TIMEOUT.
SUBPROCESS_TIMEOUT_MESSAGE = "Processing timed out, the file may be too complex."

BACKEND_ROOT = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)


def tmp_root() -> str:
    """Where uploads/outputs live. Delegates to :mod:`app.storage`, the single definition."""
    from app.storage import tmp_root as _tmp_root

    return _tmp_root()


def resolve_path(path_str: str) -> str:
    """Resolve an upload/tmp path to an absolute path under the backend root."""
    path_str = path_str.replace("\\", "/")
    if os.path.isabs(path_str):
        return path_str
    if path_str.startswith("tmp/"):
        return os.path.abspath(os.path.join(tmp_root(), path_str[4:]))
    return os.path.abspath(os.path.join(BACKEND_ROOT, path_str))


def resolve_paths(paths: list[str]) -> list[str]:
    """Resolve a list of upload/tmp paths relative to the backend root."""
    return [resolve_path(fp) for fp in paths]


def ensure_tmp_dir() -> str:
    """Return the backend ``tmp/`` directory, creating it if needed."""
    tmp_dir = tmp_root()
    os.makedirs(tmp_dir, exist_ok=True)
    return tmp_dir


def cleanup_paths(*paths: str | None) -> None:
    """Best-effort removal of temporary files, ignoring missing/failed deletes."""
    for path in paths:
        if path and os.path.exists(path):
            try:
                os.remove(path)
            except Exception:
                pass


def read_bytes(path: str) -> bytes:
    """Read a file's bytes from disk."""
    with open(path, "rb") as f:
        return f.read()


def write_bytes(path: str, data: bytes) -> None:
    """Write bytes to ``path``."""
    with open(path, "wb") as f:
        f.write(data)


def write_text(path: str, text: str) -> None:
    """Write UTF-8 text to ``path``."""
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def count_pdf_pages(path: str) -> int:
    """Page count of a PDF on disk, used to enforce the render budget.

    Imported lazily: this module is shared by every task, and pypdf is only needed by the
    rasterisers.
    """
    from pypdf import PdfReader

    return len(PdfReader(path).pages)


def run_tool(cmd: list[str], *, timeout: int, check: bool = True) -> subprocess.CompletedProcess:
    """Run an external tool so that a timeout kills its whole tree, not just the launcher.

    ``subprocess.run(timeout=...)`` kills the direct child only. Ghostscript, LibreOffice and
    Tesseract all spawn grandchildren, and at concurrency 1 a single orphan keeps the instance's
    only vCPU busy for the rest of its life. Starting the tool in its own session (POSIX) or
    process group (Windows) makes the group killable.
    """
    posix = os.name != "nt"
    kwargs: dict[str, object] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        **popen_group_kwargs(),
    }

    process = subprocess.Popen(cmd, **kwargs)
    try:
        out, err = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_tree(process.pid, posix)
        try:
            process.communicate(timeout=10)  # reap so the zombie does not linger
        except subprocess.TimeoutExpired:
            process.kill()
        raise

    completed = subprocess.CompletedProcess(cmd, process.returncode, out, err)
    if check and process.returncode != 0:
        raise subprocess.CalledProcessError(process.returncode, cmd, out, err)
    return completed


_DEFAULT_CONVERSION_ERROR = (
    "This document could not be converted. The file may be corrupt or use "
    "unsupported features."
)


def convert_office_to_pdf(
    file_path: str,
    output_dir: str,
    *,
    missing_binary_message: str = (
        "LibreOffice soffice command not found. Cannot perform document conversion."
    ),
    conversion_error_message: str = _DEFAULT_CONVERSION_ERROR,
    missing_output_message: str = _DEFAULT_CONVERSION_ERROR,
    log_prefix: str = "Running LibreOffice conversion command:",
    log: logging.Logger | None = None,
) -> str:
    """Convert an Office document (DOCX/PPTX) to PDF via headless LibreOffice.

    Returns the path to the generated ``<basename>.pdf`` inside ``output_dir``.
    """
    active_log = log or logger
    soffice_cmd = None
    if sys.platform == "win32":
        paths = [
            r"C:\Program Files\LibreOffice\program\soffice.exe",
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ]
        for p in paths:
            if os.path.exists(p):
                soffice_cmd = p
                break

    if not soffice_cmd:
        for cmd_name in ["soffice", "libreoffice"]:
            if shutil.which(cmd_name):
                soffice_cmd = cmd_name
                break

    if not soffice_cmd:
        raise Exception(missing_binary_message)

    cmd = [soffice_cmd, "--headless", "--convert-to", "pdf", "--outdir", output_dir, file_path]
    active_log.info(f"{log_prefix} {' '.join(cmd)}")
    try:
        run_tool(cmd, timeout=SUBPROCESS_TIMEOUT)
    except subprocess.TimeoutExpired:
        active_log.error("LibreOffice conversion timed out after %s seconds", SUBPROCESS_TIMEOUT)
        raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
    except subprocess.CalledProcessError:
        # A package that passes the marker gate can still be unconvertible (a hand-built or
        # truncated zip). That is a property of the upload, so it answers 400 with copy a
        # user can act on, not a request-id-less 500.
        raise InvalidRequest(conversion_error_message)

    base_name = os.path.splitext(os.path.basename(file_path))[0]
    generated_pdf = os.path.join(output_dir, f"{base_name}.pdf")
    if not os.path.exists(generated_pdf):
        raise InvalidRequest(missing_output_message)

    return generated_pdf


_UNSAFE_FILENAME_CHARS = re.compile(r'[\x00-\x1f\x7f"\\/]+')


def _clean_stem(value: str) -> str:
    """Keep a user-visible stem without header-breaking characters or directory parts."""
    stem = re.split(r"[\\/]", value.strip())[-1]
    stem = _UNSAFE_FILENAME_CHARS.sub("_", stem).strip(" .")
    return stem[:100] or "document"


def output_filename(
    operation: str,
    original_filename: str | None,
    *,
    extension: str,
    fallback_stem: str = "document",
) -> str:
    """Return the one convention every tool uses: ``<operation>_<input stem><extension>``.

    Examples: ``merged_quarterly-report.pdf``, ``compressed_scan.pdf``,
    ``images_photo-set.zip``. The input stem is sanitised because it becomes a response
    header value, and the operation stays first so downloads sort by what was done to them.
    """
    if original_filename:
        stem = re.split(r"[\\/]", original_filename)[-1]
        stem = os.path.splitext(stem)[0]
    else:
        stem = fallback_stem
    return f"{operation}_{_clean_stem(stem)}{extension}"
