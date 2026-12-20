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
import uuid

from pypdf import PdfReader, PdfWriter

from app import notices
from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import (
    validate_pdf_page_pixels,
    validate_render_budget,
    validate_source_pages,
)
from app.tasks.artifacts import run_worker_session
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.libreoffice import convert_office_to_pdf, run_office_to_pdf_task
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.inline_ocr import (
    InlineOcrResultBase,
    run_inline_ocr,
    validate_doc_ocr_options,
)
from app.tasks.pdf.page_subset import select_pdf_pages
from app.tasks.pdf.pages_spec import parse_page_selection
from app.tasks.pdf.textlayer import page_is_scanned as _page_is_scanned
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)

_NO_TEXT_SENTINEL = "No text could be extracted from this document."
_PDF_PAGE_BUDGET_DPI = 150


class ExtractTextResult(InlineOcrResultBase):
    """Result returned by :func:`extract_text_task` with text, bytes, notice, and OCR telemetry.

    Supports 2-tuple unpacking ``(payload, download_name)`` for backward compatibility with
    direct callers expecting the legacy ``(bytes | str, str | None)`` return value.
    """

    def __init__(
        self,
        text: str,
        *,
        data: bytes | None = None,
        download_name: str = "",
        pages_extracted: int = 0,
        notice: str | None = None,
        notice_code: str | None = None,
        ocr_applied: bool = False,
        cleanup_applied: bool = False,
        enhance_mode: str | None = None,
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        cleanup_skipped: bool = False,
    ) -> None:
        super().__init__(
            data=data,
            download_name=download_name,
            ocr_applied=ocr_applied,
            cleanup_applied=cleanup_applied,
            enhance_mode=enhance_mode,
            pages_processed=pages_processed,
            pages_skipped_digital=pages_skipped_digital,
            max_deskew_deg=max_deskew_deg,
            signatures_invalidated=signatures_invalidated,
            cleanup_skipped=cleanup_skipped,
        )
        self.text = text
        self.pages_extracted = pages_extracted
        self.notice = notice
        self.notice_code = notice_code

    def __iter__(self):
        yield self.data if self.download_name else self.text
        yield self.download_name or None


def extract_text_task(
    file_path: str,
    export_txt: bool,
    original_filename: str | None = None,
    *,
    pages: str = "all",
    preprocess: bool = True,
    language: str = "eng",
    ocr_mode: str = "auto",
) -> ExtractTextResult:
    """Extract text from selected pages with optional inline OCR and scan cleanup."""
    logger.info(
        "Starting text extraction task. export_txt=%s pages=%s ocr_mode=%s",
        export_txt,
        pages,
        ocr_mode,
    )

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File not found: {file_path}")

    output_dir = os.path.dirname(file_path)
    subset_path: str | None = None

    try:
        resolved_ocr_mode, resolved_language = validate_doc_ocr_options(
            preprocess, ocr_mode, language
        )

        try:
            reader = PdfReader(file_path)
            # pypdf raises deep inside page access for encrypted input, which surfaced as an opaque
            # 500 instead of telling the user to unlock the file first.
            if reader.is_encrypted:
                raise InvalidRequest(
                    "This PDF is password-protected. Unlock it first, then extract its text."
                )
            page_count = len(reader.pages)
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

        if page_count == 0:
            raise InvalidRequest("This PDF has no pages to extract text from.")

        if (pages or "all").strip().lower() == "all":
            validate_source_pages(page_count)
        selected_indices = sorted(set(parse_page_selection(pages, page_count)))
        validate_source_pages(len(selected_indices))
        for idx in selected_indices:
            validate_pdf_page_pixels(reader.pages[idx], _PDF_PAGE_BUDGET_DPI, page_number=idx + 1)

        if selected_indices == list(range(page_count)):
            selected_path = file_path
        else:
            subset_path = os.path.join(output_dir, f"subset_{uuid.uuid4()}.pdf")
            subset_writer = PdfWriter()
            for idx in selected_indices:
                subset_writer.add_page(reader.pages[idx])
            with open(subset_path, "wb") as subset_file:
                subset_writer.write(subset_file)
            selected_path = subset_path

        layout: str | None = None
        if resolved_ocr_mode == "off":
            should_run_ocr = False
        elif resolved_ocr_mode == "always":
            validate_pdf_embedded_images(selected_path)
            validate_render_budget(len(selected_indices), unit="pages")
            should_run_ocr = True
        else:
            layout, _ = _pdf_text_layout_with_status(
                selected_path,
                validate_images=True,
                distinguish_ocr=False,
            )
            should_run_ocr = layout in ("scan", "mixed")
            if should_run_ocr:
                validate_render_budget(len(selected_indices), unit="pages")

        with run_inline_ocr(
            selected_path,
            output_dir,
            should_run=should_run_ocr,
            ocr_mode=resolved_ocr_mode,
            preprocess=preprocess,
            language=resolved_language,
        ) as ocr:
            if ocr.source_path == file_path:
                extract_pages = [
                    (orig_idx, reader.pages[orig_idx]) for orig_idx in selected_indices
                ]
            else:
                extract_reader = PdfReader(ocr.source_path)
                extract_pages = [
                    (orig_idx, extract_reader.pages[sub_idx])
                    for sub_idx, orig_idx in enumerate(selected_indices)
                ]

            extracted_content = ""
            for orig_idx, page in extract_pages:
                try:
                    text = page.extract_text(extraction_mode="layout")
                except Exception:
                    logger.warning(
                        f"Layout extraction failed for page {orig_idx + 1}; falling back to plain mode."
                    )
                    text = page.extract_text()
                else:
                    if not (text and text.strip()):
                        # Layout mode can yield blank output for some OCR text layers (for
                        # example after scan cleanup); retry with plain extraction.
                        text = page.extract_text()
                if text and text.strip():
                    extracted_content += f"--- Page {orig_idx + 1} ---\n{text}\n\n"

            if not extracted_content:
                extracted_content = _NO_TEXT_SENTINEL

            notice: str | None = None
            notice_code: str | None = None
            if ocr.cleanup_skipped:
                notice_code = notices.CLEANUP_SKIPPED
                notice = notices.message_for(notices.CLEANUP_SKIPPED)
            elif ocr.ocr_applied:
                notice_code = notices.OCR_APPLIED
                if resolved_ocr_mode == "always":
                    notice = "OCR was forced on all selected pages before extracting text."
                elif layout == "mixed":
                    notice = (
                        "Some pages had no text layer, so we ran OCR on them automatically "
                        "while keeping digital pages intact."
                    )
                else:
                    notice = (
                        "This PDF had no text layer, so we ran OCR automatically before "
                        "extracting text."
                    )

            download_name = (
                output_name("extracted", original_filename, extension=".txt") if export_txt else ""
            )
            telemetry = ocr.telemetry_kwargs()
            # Text output never rewrites the uploaded PDF, so its source signature is untouched.
            telemetry["signatures_invalidated"] = False
            return ExtractTextResult(
                extracted_content,
                data=extracted_content.encode("utf-8") if export_txt else None,
                download_name=download_name,
                pages_extracted=len(selected_indices),
                notice=notice,
                notice_code=notice_code,
                **telemetry,
            )
    except DomainError:
        raise
    except OSError:
        raise
    finally:
        cleanup_paths(file_path, subset_path)


class PdfToDocxResult(InlineOcrResultBase):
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
        super().__init__(
            data=data,
            download_name=download_name,
            artifact=artifact,
            ocr_applied=ocr_applied,
            cleanup_applied=cleanup_applied,
            enhance_mode=enhance_mode,
            pages_processed=pages_processed,
            pages_skipped_digital=pages_skipped_digital,
            max_deskew_deg=max_deskew_deg,
            signatures_invalidated=signatures_invalidated,
            cleanup_skipped=cleanup_skipped,
        )
        self.notice = notice


def page_is_scanned(page) -> bool:
    """True when this page has neither displayed nor hidden text.

    `_pdf_text_layout` classifies a whole document; redaction and Markdown need the
    per-page answer, and an OCR layer (invisible text) is not a scan.
    """
    return _page_is_scanned(page)


_PDF_DOCX_WORKER = "app.workers.pdf_docx_worker"


def _pdf_text_layout_with_status(
    file_path: str,
    *,
    validate_images: bool = False,
    distinguish_ocr: bool = True,
) -> tuple[str, bool]:
    """Classify a PDF's text layer and report whether embedded images were validated.

    Runs inside ``app.workers.pdf_docx_worker`` so PyMuPDF stays out of the main FastAPI process.
    """
    with run_worker_session(
        _PDF_DOCX_WORKER,
        {
            "version": 1,
            "action": "layout",
            "input_path": file_path,
            "validate_images": validate_images,
            "distinguish_ocr": distinguish_ocr,
        },
        timeout_sec=settings.heavy_task_timeout_sec,
        worker=run_json_worker,
    ) as session:
        layout = str(session.payload.get("layout") or "digital")
        images_validated = bool(session.payload.get("images_validated", False))
        return layout, images_validated


def _pdf_text_layout(
    file_path: str,
    *,
    validate_images: bool = False,
    distinguish_ocr: bool = True,
) -> str:
    """Classify a PDF's text layer as ``digital``, ``ocr``, ``scan`` or ``mixed``.

    Runs inside ``app.workers.pdf_docx_worker`` so PyMuPDF stays out of the main FastAPI process.
    """
    layout, _ = _pdf_text_layout_with_status(
        file_path,
        validate_images=validate_images,
        distinguish_ocr=distinguish_ocr,
    )
    return layout


def _pdf_text_layout_with_scanned_pages(
    file_path: str,
    *,
    validate_images: bool = False,
    distinguish_ocr: bool = True,
) -> tuple[str, list[int]]:
    """Classify a PDF's text layer and return 0-based indices of pages without any text layer.

    Runs inside ``app.workers.pdf_docx_worker`` so PyMuPDF stays out of the main FastAPI process.
    """
    with run_worker_session(
        _PDF_DOCX_WORKER,
        {
            "version": 1,
            "action": "layout",
            "input_path": file_path,
            "validate_images": validate_images,
            "include_scanned_pages": True,
            "distinguish_ocr": distinguish_ocr,
        },
        timeout_sec=settings.heavy_task_timeout_sec,
        worker=run_json_worker,
    ) as session:
        layout = str(session.payload.get("layout") or "digital")
        raw_scanned = session.payload.get("scanned_pages") or []
        scanned_pages = [int(i) for i in raw_scanned]
        return layout, scanned_pages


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


def pdf_to_docx_task(
    file_path: str,
    original_filename: str | None = None,
    *,
    pages: str = "all",
    preprocess: bool = True,
    language: str = "eng",
    ocr_mode: str = "auto",
) -> PdfToDocxResult:
    """Convert a PDF to DOCX with configurable page range, OCR mode, language, and scan cleanup.

    ``ocr_mode`` controls when OCR runs:
    - ``"auto"``: OCRs full scans and mixed PDFs (with ``--skip-text`` so digital pages stay intact).
    - ``"always"``: Forces OCR on all pages regardless of existing text.
    - ``"off"``: Skips scan cleanup and OCR; mixed pages stay as images and unreadable scans fail 422.
    """
    logger.info(f"Starting PDF to DOCX task for {file_path}")

    resolved_ocr_mode, language = validate_doc_ocr_options(preprocess, ocr_mode, language)

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    reader = require_pypdf_unlocked(file_path, "Unlock this PDF before converting it to Word.")

    output_dir = os.path.dirname(file_path)

    try:
        with select_pdf_pages(
            reader,
            file_path,
            output_dir,
            pages=pages,
            page_budget_dpi=_PDF_PAGE_BUDGET_DPI,
            corrupt_page_count_message=(
                "This file could not be read as a PDF. It may be corrupt or truncated."
            ),
        ) as subset:
            images_validated = False
            if resolved_ocr_mode == "always":
                layout = None
                validate_pdf_embedded_images(subset.source_path)
                validate_render_budget(len(subset.selected_indices), unit="pages")
            else:
                layout, images_validated = _pdf_text_layout_with_status(
                    subset.source_path, validate_images=True
                )

            should_run_ocr = resolved_ocr_mode == "always" or (
                resolved_ocr_mode == "auto" and layout in ("scan", "mixed")
            )

            with run_inline_ocr(
                subset.source_path,
                output_dir,
                should_run=should_run_ocr,
                ocr_mode=resolved_ocr_mode,
                preprocess=preprocess,
                language=language,
            ) as ocr:
                notice = None
                converter_ocr = 0
                if ocr.ocr_applied:
                    converter_ocr = 2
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
                    notice = "Some pages had no readable text, so they are kept as page images in the Word file."

                validate_convert_images = not (
                    ocr.source_path == subset.source_path and images_validated
                )
                download_name = output_name("converted", original_filename, extension=".docx")
                with run_worker_session(
                    _PDF_DOCX_WORKER,
                    {
                        "version": 1,
                        "action": "convert",
                        "input_path": ocr.source_path,
                        "converter_ocr": converter_ocr,
                        "validate_images": validate_convert_images,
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
                        if ocr.ocr_applied:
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
                        notice=notice,
                        **ocr.telemetry_kwargs(),
                    )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PDF to DOCX conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)


def docx_to_pdf_task(file_path: str, original_filename: str | None = None) -> FileArtifact:
    """Convert a DOCX to PDF via LibreOffice and return a file-backed artifact.

    LibreOffice is the only converter, on every platform: the old Windows MS Word COM
    fallback was part of the retired desktop build, needed `pywin32` (never in the
    requirements) and produced a different render than production. A missing LibreOffice is
    an actionable 500, not a silent switch to another engine.
    """
    return run_office_to_pdf_task(
        file_path,
        original_filename=original_filename,
        format_label="DOCX",
        document_label="Word document",
        missing_message=("Could not convert DOCX to PDF. LibreOffice headless is not installed."),
        converter=convert_office_to_pdf,
    )
