"""OCR via ocrmypdf, in-request.

Runs ``[sys.executable, "-m", "ocrmypdf"]`` so the venv console script does not have to be on
PATH, and turns ocrmypdf's known refusals into actionable 400s. The output keeps the input's
page count; the router names the download.
"""

import logging
import os
import shutil
import subprocess
import sys
import uuid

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
from app.tasks.pdf.ocr_languages import (
    DEFAULT_OCR_MODE,
    DEFAULT_OCR_OUTPUT_FORMAT,
    OCR_MODE_FLAGS,
    OCR_OUTPUT_FORMATS,
    ensure_ocr_languages,
    validate_ocr_language,
    validate_ocr_mode,
    validate_ocr_output_format,
)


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
        "The selected OCR language pack is not installed on this server.",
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
    ocr_mode: str = DEFAULT_OCR_MODE,
    auto_rotate: bool = False,
    sidecar_path: str | None = None,
) -> list[str]:
    """Build the ocrmypdf argv from already-validated parameters.

    ``ocr_mode`` maps to ``--skip-text`` (default), ``--force-ocr``, or ``--redo-ocr``.
    ``auto_rotate`` adds ``--rotate-pages`` (using ``osd.traineddata``).
    ``sidecar_path`` adds ``--sidecar <path>`` to emit UTF-8 plain text alongside the PDF.
    ``--output-type pdf --optimize 0`` prevents enhanced scan images from being recompressed
    before recognition.
    """
    mode = validate_ocr_mode(ocr_mode)
    flags = [OCR_MODE_FLAGS[mode]]
    if auto_rotate:
        flags.append("--rotate-pages")
    if sidecar_path:
        flags.extend(["--sidecar", sidecar_path])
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
    ocr_mode: str = DEFAULT_OCR_MODE,
    auto_rotate: bool = False,
    sidecar_path: str | None = None,
) -> None:
    """Run ocrmypdf on ``input_path`` into ``output_path`` and require the output file."""
    language = validate_ocr_language(language)
    mode = validate_ocr_mode(ocr_mode)
    ensure_ocr_languages(language)
    cmd = _ocr_command(
        input_path,
        output_path,
        language,
        lossless=lossless,
        ocr_mode=mode,
        auto_rotate=auto_rotate,
        sidecar_path=sidecar_path,
    )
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
    expected_paths = (output_path, sidecar_path) if sidecar_path else (output_path,)
    missing_paths = [path for path in expected_paths if not os.path.exists(path)]
    if missing_paths:
        tail = (proc.stderr or proc.stdout or "").strip()
        logger.error(
            "OCR produced no output file (missing: %s). ocrmypdf said: %s",
            ", ".join(missing_paths),
            tail[-2000:],
        )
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
    ocr_mode: str = DEFAULT_OCR_MODE,
    auto_rotate: bool = False,
    output_format: str = DEFAULT_OCR_OUTPUT_FORMAT,
) -> FileArtifact:
    """Run OCR via ocrmypdf and return a file-backed PDF or UTF-8 plain text artifact."""
    language = validate_ocr_language(language)
    mode = validate_ocr_mode(ocr_mode)
    fmt = validate_ocr_output_format(output_format)
    logger.info(
        "Starting OCR task for %s. Language: %s, mode: %s, auto_rotate: %s, format: %s",
        file_path,
        language,
        mode,
        auto_rotate,
        fmt,
    )

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    run_id = uuid.uuid4()
    output_path = os.path.join(output_dir, f"ocr_{run_id}.pdf")
    sidecar_path = os.path.join(output_dir, f"ocr_{run_id}.txt") if fmt == "txt" else None
    keep_artifact_path: str | None = None

    try:
        _validate_ocr_source_pages(file_path)
        _run_ocrmypdf(
            file_path,
            output_path,
            language,
            lossless=lossless,
            ocr_mode=mode,
            auto_rotate=auto_rotate,
            sidecar_path=sidecar_path,
        )

        if fmt == "txt" and sidecar_path is not None:
            download_name = output_name("ocr", original_filename, extension=".txt")
            keep_artifact_path = sidecar_path
            return FileArtifact(path=sidecar_path, download_name=download_name)
        download_name = output_name("ocr", original_filename, extension=".pdf")
        keep_artifact_path = output_path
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
        if keep_artifact_path != output_path:
            cleanup_paths(output_path)
        if sidecar_path and keep_artifact_path != sidecar_path:
            cleanup_paths(sidecar_path)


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
    ocr_mode: str = DEFAULT_OCR_MODE,
    auto_rotate: bool = False,
    output_format: str = DEFAULT_OCR_OUTPUT_FORMAT,
) -> PreprocessedOcrResult:
    """Clean scanned pages, then run OCR with lossless page embedding.

    The cleanup worker is a separate child process. It owns PyMuPDF/OpenCV; this parent keeps
    the upload alive until OCR has consumed the enhanced copy.
    """
    from app.tasks.pdf.enhance_scan.spec import default_ocr_options
    from app.tasks.pdf.enhance_scan.task import enhance_scan_task

    language = validate_ocr_language(language)
    mode = validate_ocr_mode(ocr_mode)
    fmt = validate_ocr_output_format(output_format)
    ensure_ocr_languages(language)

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
                # Copy out of the worker's work dir before OCR: ocr_pdf_task writes
                # its output beside its input, and the finally below deletes the
                # enhanced artifact's work dir — which would take the OCR output
                # with it before the router can stream it (empty 200 in smoke).
                enhanced_path = os.path.join(
                    os.path.dirname(resolved), f"enhanced_{uuid.uuid4()}.pdf"
                )
                shutil.copyfile(enhanced_artifact.path, enhanced_path)
                ocr_source = enhanced_path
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
            ocr_mode=mode,
            auto_rotate=auto_rotate,
            output_format=fmt,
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
