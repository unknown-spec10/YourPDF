"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import io
import logging
import os
import shutil
import subprocess
import uuid

from pypdf import PdfReader

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import validate_pdf_page_pixels, validate_source_pages
from app.tasks.artifacts import ArtifactResultBase, run_worker_session
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
    write_bytes,
)
from app.tasks.libreoffice import convert_office_to_pdf
from app.tasks.pdf import ocr as ocr_tasks
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.ocr_languages import validate_doc_ocr_preprocess, validate_ocr_language
from app.tasks.pdf.textlayer import page_is_scanned as _page_is_scanned, page_text_flags
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


def extract_text_task(
    file_path: str, export_txt: bool, original_filename: str | None = None
) -> tuple[bytes | str, str | None]:
    """Extract text; export_txt=True returns (txt bytes, name), else (text, None)."""
    logger.info(f"Starting text extraction task. export_txt: {export_txt}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File not found: {file_path}")

    try:
        reader = PdfReader(file_path)
        # pypdf raises deep inside page access for encrypted input, which surfaced as an opaque
        # 500 instead of telling the user to unlock the file first.
        if reader.is_encrypted:
            raise InvalidRequest(
                "This PDF is password-protected. Unlock it first, then extract its text."
            )
        validate_source_pages(len(reader.pages))
        extracted_content = ""
        for i, page in enumerate(reader.pages):
            try:
                text = page.extract_text(extraction_mode="layout")
            except TypeError:
                try:
                    text = page.extract_text(layout_mode=True)
                except Exception:
                    logger.warning(
                        f"Layout extraction failed for page {i + 1}; falling back to plain mode."
                    )
                    text = page.extract_text()
            except Exception:
                logger.warning(
                    f"Layout extraction failed for page {i + 1}; falling back to plain mode."
                )
                text = page.extract_text()
            if text:
                extracted_content += f"--- Page {i + 1} ---\n{text}\n\n"

        if not extracted_content:
            extracted_content = "No text could be extracted from this document."

        # The bytes go straight back in the response; writing them to a temp file first was a
        # full-document write into the RAM-backed tmp dir that nothing ever read.
        download_name = (
            output_name("extracted", original_filename, extension=".txt") if export_txt else None
        )
        if export_txt:
            return extracted_content.encode("utf-8"), download_name
        return extracted_content, None
    except DomainError:
        raise
    except OSError:
        # The upload vanished or cannot be read from disk (FileNotFoundError included): an
        # infrastructure fault, not bad input, so it stays a 500-class failure.
        raise
    except Exception as e:
        # A corrupt/non-PDF upload is a client error; the library's message is a stack detail,
        # so log it and answer with user-facing copy instead of leaking it into a 500.
        logger.exception("Text extraction could not read the uploaded PDF")
        raise InvalidRequest(
            "This PDF could not be read. It may be corrupt or password-protected.",
            status_code=422,
            code="CORRUPT_PDF",
        ) from e
    finally:
        cleanup_paths(file_path)


class PdfToDocxResult(ArtifactResultBase):
    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        ocr_applied: bool = False,
        notice: str | None = None,
        cleanup_applied: bool = False,
        enhance_mode: str | None = None,
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        cleanup_skipped: bool = False,
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name, artifact=artifact)
        self.ocr_applied = ocr_applied
        self.notice = notice
        self.cleanup_applied = cleanup_applied
        self.enhance_mode = enhance_mode
        self.pages_processed = pages_processed
        self.pages_skipped_digital = pages_skipped_digital
        self.max_deskew_deg = max_deskew_deg
        self.signatures_invalidated = signatures_invalidated
        self.cleanup_skipped = cleanup_skipped


def _page_text_flags(page) -> tuple[bool, bool]:
    """Return ``(displayed, hidden)`` for one PyMuPDF page.

    Thin wrapper over :mod:`app.tasks.pdf.textlayer` so existing callers keep working while the
    engine-side copy no longer imports this module.
    """
    return page_text_flags(page)


def page_is_scanned(page) -> bool:
    """True when this page has neither displayed nor hidden text.

    `_pdf_text_layout` classifies a whole document; redaction and Markdown need the
    per-page answer, and an OCR layer (invisible text) is not a scan.
    """
    return _page_is_scanned(page)


_DOCX_PAGE_BUDGET_DPI = 150
_PDF_DOCX_WORKER = "app.workers.pdf_docx_worker"


def _pdf_text_layout(file_path: str, *, validate_images: bool = False) -> str:
    """Classify a PDF's text layer as ``digital``, ``ocr``, ``scan`` or ``mixed``.

    Runs inside ``app.workers.pdf_docx_worker`` so PyMuPDF stays out of the main FastAPI process.
    """
    with run_worker_session(
        _PDF_DOCX_WORKER,
        {
            "version": 1,
            "action": "layout",
            "input_path": file_path,
            "validate_images": validate_images,
        },
        timeout_sec=settings.heavy_task_timeout_sec,
        worker=run_json_worker,
    ) as session:
        return str(session.payload.get("layout") or "digital")


def validate_pdf_embedded_images(file_path: str) -> None:
    """Validate all embedded image XObjects in ``file_path`` inside the worker process."""
    with run_worker_session(
        _PDF_DOCX_WORKER,
        {
            "version": 1,
            "action": "validate_images",
            "input_path": file_path,
        },
        timeout_sec=settings.heavy_task_timeout_sec,
        worker=run_json_worker,
    ):
        pass


def _docx_has_text(source: str | os.PathLike[str] | bytes) -> bool:
    from docx import Document
    from docx.oxml.ns import qn

    doc_source = io.BytesIO(source) if isinstance(source, bytes) else source
    body = Document(doc_source).element.body
    return any(t.text.strip() for t in body.iter(qn("w:t")) if t.text)


_PDF_TO_DOCX_OCR_MODES = frozenset({"auto", "always", "off"})


def pdf_to_docx_task(
    file_path: str,
    original_filename: str | None = None,
    *,
    preprocess: bool = True,
    language: str = "eng",
    ocr_mode: str = "auto",
) -> PdfToDocxResult:
    """Convert a PDF to DOCX with configurable OCR mode, language, and scan cleanup.

    ``ocr_mode`` controls when OCR runs:
    - ``"auto"``: OCRs full scans and mixed PDFs (with ``--skip-text`` so digital pages stay intact).
    - ``"always"``: Forces OCR on all pages regardless of existing text.
    - ``"off"``: Skips scan cleanup and OCR; mixed pages stay as images and unreadable scans fail 422.
    """
    logger.info(f"Starting PDF to DOCX task for {file_path}")

    resolved_ocr_mode = (ocr_mode or "").strip().lower() or "auto"
    if resolved_ocr_mode not in _PDF_TO_DOCX_OCR_MODES:
        raise InvalidRequest("Invalid OCR mode. Choose auto, always, or off.")
    validate_doc_ocr_preprocess(preprocess, resolved_ocr_mode)
    if resolved_ocr_mode != "off":
        # Closed-registry gate at the task boundary too (the router validates first, and
        # _run_ocrmypdf re-validates before building argv): a direct task caller can never
        # smuggle an unvalidated language into ocrmypdf. Off mode never reads the value.
        language = validate_ocr_language(language)

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    reader = require_pypdf_unlocked(file_path, "Unlock this PDF before converting it to Word.")

    output_dir = os.path.dirname(file_path)
    ocr_path = None
    enhanced_path = None
    enhanced_artifact = None
    cleanup_applied = False
    enhance_mode = None
    pages_processed = 0
    pages_skipped_digital = 0
    max_deskew_deg = 0.0
    signatures_invalidated = False
    cleanup_skipped = False

    try:
        try:
            page_count = len(reader.pages)
        except Exception:
            raise InvalidRequest(
                "This file could not be read as a PDF. It may be corrupt or truncated."
            )
        validate_source_pages(page_count)
        for idx, page in enumerate(reader.pages):
            validate_pdf_page_pixels(page, _DOCX_PAGE_BUDGET_DPI, page_number=idx + 1)

        if resolved_ocr_mode == "always":
            layout = None
            validate_pdf_embedded_images(file_path)
        else:
            layout = _pdf_text_layout(file_path, validate_images=True)
        ocr_applied = False
        notice = None
        source_path = file_path
        converter_ocr = 0

        should_run_ocr = resolved_ocr_mode == "always" or (
            resolved_ocr_mode == "auto" and layout in ("scan", "mixed")
        )

        if should_run_ocr:
            ocr_path = os.path.join(output_dir, f"ocr_{uuid.uuid4()}.pdf")
            ocr_source = file_path
            if preprocess:
                from app.tasks.pdf.enhance_scan.spec import default_ocr_options
                from app.tasks.pdf.enhance_scan.task import enhance_scan_task

                try:
                    cleaned = enhance_scan_task(
                        file_path,
                        options=default_ocr_options(),
                        keep_input=True,
                    )
                except (DomainError, RuntimeError):
                    # Cleanup is best-effort: a 41-page scan, a slow page or a crashed cleanup
                    # worker must still convert with OCR on the original rather than failing
                    # the whole request (RuntimeError is how the worker reports a crash).
                    logger.warning("Scan cleanup skipped for %s", file_path)
                    cleanup_skipped = True
                else:
                    enhanced_artifact = getattr(cleaned, "artifact", None)
                    if enhanced_artifact is not None and os.path.exists(enhanced_artifact.path):
                        ocr_source = enhanced_artifact.path
                    else:
                        enhanced_path = os.path.join(output_dir, f"enhanced_{uuid.uuid4()}.pdf")
                        write_bytes(enhanced_path, cleaned.data)
                        ocr_source = enhanced_path
                    cleanup_applied = True
                    enhance_mode = cleaned.mode
                    pages_processed = cleaned.pages_processed
                    pages_skipped_digital = cleaned.pages_skipped_digital
                    max_deskew_deg = cleaned.max_deskew_deg
                    signatures_invalidated = cleaned.signatures_invalidated
            ocrmypdf_mode = "force" if resolved_ocr_mode == "always" else "skip"
            try:
                ocr_tasks._run_ocrmypdf(
                    ocr_source,
                    ocr_path,
                    language=language,
                    lossless=cleanup_applied,
                    ocr_mode=ocrmypdf_mode,
                )
            except FileNotFoundError as e:
                logger.error(f"OCR could not run for {file_path}: {e!r}")
                raise InvalidRequest(
                    status_code=500,
                    detail=(
                        "OCR is required to convert this scanned PDF, but the OCR tool "
                        "could not be started on this machine."
                    ),
                ) from e
            except subprocess.TimeoutExpired as e:
                logger.error("OCR timed out after %s seconds", SUBPROCESS_TIMEOUT)
                raise InvalidRequest(
                    status_code=504,
                    detail=(
                        "OCR timed out while converting this scanned PDF. Try again, or "
                        "run it through the OCR tool first."
                    ),
                ) from e
            source_path = ocr_path
            converter_ocr = 2
            ocr_applied = True
            if resolved_ocr_mode == "always":
                notice = "OCR was forced on all pages before converting to Word."
            elif layout == "mixed":
                notice = (
                    "Some pages had no text layer, so we ran OCR on them automatically "
                    "while keeping digital pages intact."
                )
            else:
                notice = (
                    "This PDF had no text layer, so we ran OCR automatically. The Word file "
                    "contains the recognized text only; the scanned page images are not included."
                )
        elif layout == "ocr":
            # The text is already there, just invisible: extract it instead of the image.
            converter_ocr = 2
        elif layout == "mixed":
            notice = (
                "Some pages had no readable text, so they are kept as page images in the Word file."
            )

        download_name = output_name("converted", original_filename, extension=".docx")
        with run_worker_session(
            _PDF_DOCX_WORKER,
            {
                "version": 1,
                "action": "convert",
                "input_path": source_path,
                "converter_ocr": converter_ocr,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            worker=run_json_worker,
        ) as session:
            output = session.take_artifact(
                "docx",
                download_name=download_name,
                missing_error="The PDF to DOCX worker returned no document.",
            )
            docx_source = output.path if isinstance(output, FileArtifact) else output
            assert docx_source is not None
            if not _docx_has_text(docx_source):
                if ocr_applied:
                    detail = (
                        "OCR ran on this PDF but produced no readable text. "
                        "Try a clearer scan, or a different OCR language."
                    )
                else:
                    detail = (
                        "This PDF looks like a scan and we could not read any text from it. "
                        "Try a clearer scan, or run it through the OCR tool first."
                    )
                raise InvalidRequest(status_code=422, detail=detail)

            return PdfToDocxResult(
                output,
                download_name=download_name,
                ocr_applied=ocr_applied,
                notice=notice,
                cleanup_applied=cleanup_applied,
                enhance_mode=enhance_mode,
                pages_processed=pages_processed,
                pages_skipped_digital=pages_skipped_digital,
                max_deskew_deg=max_deskew_deg,
                signatures_invalidated=signatures_invalidated,
                cleanup_skipped=cleanup_skipped,
            )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PDF to DOCX conversion failed: {e}")
        raise e
    finally:
        if enhanced_artifact is not None:
            enhanced_artifact.cleanup()
        cleanup_paths(file_path, ocr_path, enhanced_path)


def docx_to_pdf_task(file_path: str, original_filename: str | None = None) -> FileArtifact:
    """Convert a DOCX to PDF via LibreOffice and return a file-backed artifact.

    LibreOffice is the only converter, on every platform: the old Windows MS Word COM
    fallback was part of the retired desktop build, needed `pywin32` (never in the
    requirements) and produced a different render than production. A missing LibreOffice is
    an actionable 500, not a silent switch to another engine.
    """
    logger.info(f"Starting DOCX to PDF task for {file_path}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    output_filename = f"converted_{uuid.uuid4()}.pdf"
    output_path = os.path.join(output_dir, output_filename)
    keep_output = False

    try:
        generated_pdf = convert_office_to_pdf(
            file_path,
            output_dir,
            document_label="Word document",
            missing_message=(
                "Could not convert DOCX to PDF. LibreOffice headless is not installed."
            ),
        )
        if generated_pdf != output_path:
            shutil.move(generated_pdf, output_path)

        download_name = output_name("converted", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(path=output_path, download_name=download_name)
    except Exception as e:
        logger.error(f"DOCX to PDF conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
