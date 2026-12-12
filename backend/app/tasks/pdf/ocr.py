"""OCR via ocrmypdf, in-request.

Runs ``[sys.executable, "-m", "ocrmypdf"]`` so the venv console script does not have to be on
PATH, and turns ocrmypdf's known refusals into actionable 400s. The output keeps the input's
page count; the router names the download.
"""

import logging
import os
import subprocess
import sys
import uuid
from dataclasses import dataclass


from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.tasks.common import (
    FileArtifact,
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    cleanup_paths,
    resolve_path,
    run_tool,
    write_bytes,
)

from app.tasks.common import output_filename as output_name
logger = logging.getLogger(__name__)

from app.tasks.pdf.enhance_scan.spec import EnhanceOptions
from app.tasks.pdf.ocr_languages import ensure_ocr_languages, validate_ocr_language



# ocrmypdf refuses some inputs for reasons the user can actually act on. Those deserve a 400
# with the reason, not a 500 that says "maybe the engine is unavailable".
_OCR_USER_ERRORS: tuple[tuple[tuple[str, ...], str], ...] = (
    (
        ("encryptedpdferror", "input pdf is encrypted"),
        "This PDF is password-protected. Remove the password with the Unlock tool, then run OCR.",
    ),
    (
        ("digitalsignatureerror", "has a digital signature", "digital signature"),
        "This PDF is digitally signed, and OCR would invalidate the signature. "
        "Use an unsigned copy, or remove the signature first.",
    ),
    (
        ("not a pdf", "cannot identify image file"),
        "That file isn't a readable PDF.",
    ),
    (
        ("permission denied",),
        "The file couldn't be written. Check disk permissions or free space.",
    ),
    (
        (
            "traineddata",
            "error opening data file",
            "failed to load language",
            "could not load any languages",
        ),
        "The selected OCR language pack is not installed on this server. "
        "Choose English, or use the server image that includes Hindi and Bengali packs.",
    ),
)


def _ocr_user_message(raw: str) -> str | None:
    """The user-facing reason for a known refusal, or None when the cause is unknown."""
    low = (raw or "").lower()
    for needles, message in _OCR_USER_ERRORS:
        if any(needle in low for needle in needles):
            return message
    return None


def _ocr_error_summary(raw: str) -> str:
    """Turn ocrmypdf's DEBUG firehose into one sentence a user can act on.

    ocrmypdf writes hundreds of DEBUG lines before failing, so the raw tail is useless in a
    dialog. Known failure classes get a specific message; anything else falls back to the last
    real error line.
    """
    text = raw or ""
    known = _ocr_user_message(text)
    if known:
        return known
    for line in reversed(text.splitlines()):
        stripped = line.strip()
        if stripped.startswith("[ERROR]"):
            return stripped.replace("[ERROR]", "").strip()[:200] or "OCR failed."
    return "OCR failed. The file may be too complex, or the OCR engine may be unavailable."

def _ocrmypdf_argv() -> list[str]:
    """Run ocrmypdf as a module through the active interpreter.

    The console script lives in the venv's Scripts/bin directory, which is not always on PATH
    (running ``python -m pytest`` or a service with a minimal environment). ``-m`` works in the
    Windows venv, the Linux container and a frozen build alike.
    """
    return [sys.executable, "-m", "ocrmypdf"]

def _ocr_command(
    input_path: str,
    output_path: str,
    language: str,
    *,
    lossless: bool = False,
) -> list[str]:
    """Build the ocrmypdf argv from an already-validated language value.

    Workflow OCR runs after scan cleanup. ``--skip-text`` is mandatory there because the cleanup
    intentionally preserves digital pages; without it ocrmypdf raises ``PriorOcrFoundError`` as
    soon as it meets one. ``--output-type pdf --optimize 0`` prevents the enhanced scan images
    from being recompressed before recognition.
    """
    flags = ["--skip-text"]
    if lossless:
        flags.extend(["--output-type", "pdf", "--optimize", "0"])
    return [
        *_ocrmypdf_argv(),
        *flags,
        "-l",
        language,
        input_path,
        output_path,
    ]


def _run_ocrmypdf(
    input_path: str,
    output_path: str,
    language: str = "eng",
    *,
    lossless: bool = False,
) -> None:
    """Run ocrmypdf on ``input_path`` into ``output_path`` and require the output file."""
    language = validate_ocr_language(language)
    ensure_ocr_languages(language)
    cmd = _ocr_command(input_path, output_path, language, lossless=lossless)
    logger.info(f"Running OCR command: {' '.join(cmd)}")
    try:
        proc = run_tool(cmd, timeout=SUBPROCESS_TIMEOUT, check=False)
    except FileNotFoundError:
        logger.error(f"OCR could not run: argv={cmd!r}, executable={sys.executable!r}")
        raise

    # ocrmypdf can log a fatal error and still exit 0 when it is dispatched in-process
    # (frozen desktop build), so the exit code alone is not trustworthy: require output.
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()
        logger.error(f"OCR command failed (code {proc.returncode}): {tail[-2000:]}")
        reason = _ocr_user_message(tail)
        if reason:
            raise InvalidRequest(reason)
        raise Exception(_ocr_error_summary(tail))
    if not os.path.exists(output_path):
        tail = (proc.stderr or proc.stdout or "").strip()
        logger.error(f"OCR produced no output file. ocrmypdf said: {tail[-2000:]}")
        reason = _ocr_user_message(tail)
        if reason:
            raise InvalidRequest(reason)
        raise Exception(_ocr_error_summary(tail))

def _validate_ocr_source_pages(file_path: str) -> None:
    """Fail-closed readability, encryption, and MAX_SOURCE_PAGES check before OCR.

    Refuses unreadable (400) or encrypted (422) PDFs upfront instead of falling through
    to ocrmypdf, so a parser differential between pypdf and qpdf/pikepdf cannot bypass
    MAX_SOURCE_PAGES.
    """
    from pypdf import PdfReader

    try:
        reader = PdfReader(file_path)
    except Exception:
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        )
    if reader.is_encrypted:
        raise InvalidRequest(
            "This PDF is password-protected. Remove the password with the Unlock tool, then run OCR.",
            status_code=422,
            code="ENCRYPTED_PDF",
        )
    try:
        page_count = len(reader.pages)
    except Exception:
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        )
    validate_source_pages(page_count)


def ocr_pdf_task(
    file_path: str,
    language: str = "eng",
    original_filename: str | None = None,
    *,
    lossless: bool = False,
) -> FileArtifact:
    """Run OCR via ocrmypdf and return a file-backed PDF artifact."""
    language = validate_ocr_language(language)
    logger.info(f"Starting OCR task for {file_path}. Language: {language}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"ocr_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        _validate_ocr_source_pages(file_path)
        _run_ocrmypdf(file_path, output_path, language, lossless=lossless)

        download_name = output_name("ocr", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(path=output_path, download_name=download_name)
    except FileNotFoundError as e:
        logger.error(f"OCR could not run: {e!r} (executable={sys.executable!r})")
        raise Exception(f"OCR tool could not be started on this machine: {e}")
    except subprocess.TimeoutExpired:
        logger.error("OCR timed out after %s seconds", SUBPROCESS_TIMEOUT)
        raise Exception(SUBPROCESS_TIMEOUT_MESSAGE)
    except subprocess.CalledProcessError as e:
        logger.error(f"OCR command failed (code {e.returncode}): {e.stderr}")
        raise Exception(f"OCR processing failed: {e.stderr or e.stdout}")
    except Exception as e:
        logger.error(f"OCR task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


class PreprocessedOcrResult:
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        mode: str = "ocr_clean",
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        cleanup_applied: bool = True,
        cleanup_skipped: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data = data
        self.artifact = artifact
        self.download_name = download_name or (artifact.download_name if artifact else "")
        self.mode = mode
        self.pages_processed = pages_processed
        self.pages_skipped_digital = pages_skipped_digital
        self.max_deskew_deg = max_deskew_deg
        self.signatures_invalidated = signatures_invalidated
        self.cleanup_applied = cleanup_applied
        self.cleanup_skipped = cleanup_skipped

    @property
    def output(self) -> FileArtifact | bytes:
        if self.artifact is not None:
            return self.artifact
        return self._data if self._data is not None else b""

    @property
    def data(self) -> bytes:
        if self._data is not None:
            return self._data
        if self.artifact is not None:
            return self.artifact.read_bytes()
        return b""


def preprocess_ocr_task(
    file_path: str,
    language: str = "eng",
    original_filename: str | None = None,
    *,
    options: EnhanceOptions | None = None,
) -> PreprocessedOcrResult:
    """Clean scanned pages, then run OCR with lossless page embedding.

    The cleanup worker is a separate child process. It owns PyMuPDF/OpenCV; this parent keeps
    the upload alive until OCR has consumed the enhanced copy.
    """
    from app.tasks.pdf.enhance_scan.spec import default_ocr_options
    from app.tasks.pdf.enhance_scan.task import enhance_scan_task

    resolved = resolve_path(file_path)
    enhanced_path = ""
    enhanced_artifact = None
    cleanup_skipped = False
    ocr_source = resolved
    try:
        _validate_ocr_source_pages(resolved)
        try:
            enhanced = enhance_scan_task(
                resolved,
                options=options or default_ocr_options(),
                keep_input=True,
            )
        except (DomainError, RuntimeError):
            # Cleanup is an optimization, not a gate. A 41-page scan, a slow page or a
            # crashed/unreadable cleanup worker must still get OCR on the original instead
            # of a 400/504 (RuntimeError is how the worker reports a crash).
            logger.warning("Scan cleanup skipped for %s", resolved)
            cleanup_skipped = True
        else:
            enhanced_artifact = getattr(enhanced, "artifact", None)
            if enhanced_artifact is not None and os.path.exists(enhanced_artifact.path):
                ocr_source = enhanced_artifact.path
            else:
                enhanced_path = os.path.join(
                    os.path.dirname(resolved), f"enhanced_{uuid.uuid4()}.pdf"
                )
                write_bytes(enhanced_path, enhanced.data)
                ocr_source = enhanced_path

        ocr_out = ocr_pdf_task(
            ocr_source,
            language,
            original_filename=original_filename,
            lossless=True,
        )
        if isinstance(ocr_out, FileArtifact):
            artifact = ocr_out
            data = None
            download_name = ocr_out.download_name
        else:
            data, download_name = ocr_out
            artifact = None
        if cleanup_skipped:
            return PreprocessedOcrResult(
                data=data,
                artifact=artifact,
                download_name=download_name,
                mode="ocr_clean",
                pages_processed=0,
                pages_skipped_digital=0,
                max_deskew_deg=0.0,
                signatures_invalidated=False,
                cleanup_applied=False,
                cleanup_skipped=True,
            )
        return PreprocessedOcrResult(
            data=data,
            artifact=artifact,
            download_name=download_name,
            mode=enhanced.mode,
            pages_processed=enhanced.pages_processed,
            pages_skipped_digital=enhanced.pages_skipped_digital,
            max_deskew_deg=enhanced.max_deskew_deg,
            signatures_invalidated=enhanced.signatures_invalidated,
        )
    finally:
        if enhanced_artifact is not None:
            enhanced_artifact.cleanup()
        cleanup_paths(enhanced_path, resolved)
