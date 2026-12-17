"""PDF to Excel (.xlsx) table extraction using pdfplumber and openpyxl."""

from __future__ import annotations

import logging
import os
import re
import subprocess
import uuid

from app import notices
from app.errors import DomainError, InvalidRequest
from app.limits import (
    MAX_EXCEL_CELL_CHARS,
    MAX_EXCEL_COLS,
    MAX_EXCEL_ROWS,
    validate_pdf_page_pixels,
    validate_source_pages,
)
from app.tasks.artifacts import ArtifactResultBase
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
    write_bytes,
)
from app.tasks.pdf import ocr as ocr_tasks
from app.tasks.pdf.encrypted import classify_pdf_error, require_pypdf_unlocked
from app.tasks.pdf.ocr import validate_ocr_language
from app.tasks.pdf.ocr_languages import validate_doc_ocr_preprocess
from app.tasks.pdf.pages_spec import parse_page_selection
from app.tasks.pdf.text import (
    _pdf_text_layout,
    _pdf_text_layout_with_scanned_pages,
    validate_pdf_embedded_images,
)

logger = logging.getLogger(__name__)

_XML_ILLEGAL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_NEGATIVE_NUMBER_RE = re.compile(
    r"^-(?:(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?%?$"
)
_VALID_SHEET_MODES = frozenset({"per_page", "single_sheet"})
_VALID_OCR_MODES = frozenset({"auto", "always", "off"})
_TEXT_TABLE_SETTINGS = {
    "vertical_strategy": "text",
    "horizontal_strategy": "text",
}
_MAX_COL_WIDTH = 50
_MIN_COL_WIDTH = 8
_XLSX_PAGE_BUDGET_DPI = 150


class PdfToXlsxResult(ArtifactResultBase):
    """Result wrapper for PDF-to-Excel conversion carrying table count, OCR, and notice metadata."""

    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        *,
        tables_found: int = 0,
        notice_code: str | None = None,
        ocr_applied: bool = False,
        cleanup_applied: bool = False,
        enhance_mode: str | None = None,
        pages_processed: int = 0,
        pages_skipped_digital: int = 0,
        max_deskew_deg: float = 0.0,
        signatures_invalidated: bool = False,
        cleanup_skipped: bool = False,
        notice_message: str | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name)
        self.tables_found = tables_found
        self.notice_code = notice_code
        self.notice_message = notice_message
        self.ocr_applied = ocr_applied
        self.cleanup_applied = cleanup_applied
        self.enhance_mode = enhance_mode
        self.pages_processed = pages_processed
        self.pages_skipped_digital = pages_skipped_digital
        self.max_deskew_deg = max_deskew_deg
        self.signatures_invalidated = signatures_invalidated
        self.cleanup_skipped = cleanup_skipped


def _clean_cell(value: object) -> str:
    if value is None:
        return ""
    text = _XML_ILLEGAL_CHARS_RE.sub("", str(value)).strip()
    # Prevent unintended formula evaluation for extracted cells that look like
    # formulas (=, +, @ prefixes, and any leading '-' that is not a plain negative number).
    if text[:1] in ("=", "+", "@") or (
        text.startswith("-") and _NEGATIVE_NUMBER_RE.fullmatch(text) is None
    ):
        text = f"'{text}"
    return text[:MAX_EXCEL_CELL_CHARS]


def _normalize_table(raw_table: list[list[object]]) -> list[list[str]]:
    rows: list[list[str]] = []
    for raw_row in raw_table[:MAX_EXCEL_ROWS]:
        if not raw_row:
            continue
        cleaned = [_clean_cell(cell) for cell in raw_row[:MAX_EXCEL_COLS]]
        if any(cleaned):
            rows.append(cleaned)
    return rows


def _auto_fit_columns(ws) -> None:
    from openpyxl.utils import get_column_letter

    widths: dict[int, int] = {}
    for row in ws.iter_rows(values_only=True):
        for col_idx, cell_val in enumerate(row, start=1):
            if cell_val is None:
                continue
            longest_line = max((len(line) for line in str(cell_val).splitlines()), default=0)
            if longest_line > widths.get(col_idx, 0):
                widths[col_idx] = longest_line

    for col_idx, width in widths.items():
        clamped = max(_MIN_COL_WIDTH, min(_MAX_COL_WIDTH, width + 3))
        ws.column_dimensions[get_column_letter(col_idx)].width = clamped


def _write_table_rows(ws, rows: list[list[str]], *, bold_header: bool = True) -> None:
    from openpyxl.styles import Font

    header_font = Font(bold=True) if bold_header else None
    start_row = ws.max_row + 1 if ws.max_row > 1 or ws.cell(1, 1).value is not None else 1
    for row_offset, row in enumerate(rows):
        target_row = start_row + row_offset
        if target_row > MAX_EXCEL_ROWS:
            break
        for col_idx, value in enumerate(row, start=1):
            cell = ws.cell(row=target_row, column=col_idx, value=value)
            if row_offset == 0 and header_font is not None:
                cell.font = header_font


def pdf_to_xlsx_task(
    file_path: str,
    *,
    original_filename: str | None = None,
    pages: str = "all",
    sheet_mode: str = "per_page",
    preprocess: bool = True,
    language: str = "eng",
    ocr_mode: str = "auto",
) -> PdfToXlsxResult:
    """Extract tables from a PDF into an Excel (.xlsx) workbook.

    Streams pages one by one with ``pdfplumber`` and flushes each page's cache immediately to
    keep memory bounded. In ``auto`` OCR mode, scanned and mixed PDFs are cleaned (best-effort)
    and OCR'd automatically before table extraction, with a text-alignment table fallback for
    OCR'd pages without ruled lines. Returns ``NO_TABLES_FOUND`` when text exists without
    structured tables, ``SCANNED_NO_TABLES`` when the PDF has no selectable text or tables,
    and ``OCR_APPLIED`` when inline OCR extracted tables.
    """
    resolved_mode = (sheet_mode or "per_page").strip().lower()
    if resolved_mode not in _VALID_SHEET_MODES:
        raise InvalidRequest("Invalid sheet mode. Choose per_page or single_sheet.")

    resolved_ocr_mode = (ocr_mode or "").strip().lower() or "auto"
    if resolved_ocr_mode not in _VALID_OCR_MODES:
        raise InvalidRequest("Invalid OCR mode. Choose auto, always, or off.")
    validate_doc_ocr_preprocess(preprocess, resolved_ocr_mode)
    if resolved_ocr_mode != "off":
        language = validate_ocr_language(language)

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, f"converted_{uuid.uuid4()}.xlsx")
    keep_output = False
    ocr_path: str | None = None
    subset_path: str | None = None
    enhanced_path: str | None = None
    enhanced_artifact = None
    ocr_applied = False
    cleanup_applied = False
    enhance_mode: str | None = None
    pages_processed = 0
    pages_skipped_digital = 0
    max_deskew_deg = 0.0
    signatures_invalidated = False
    cleanup_skipped = False

    try:
        reader = require_pypdf_unlocked(
            resolved_path,
            "This PDF is password-protected. Unlock it first, then convert it to Excel.",
        )
        page_count = len(reader.pages)
        if page_count == 0:
            raise InvalidRequest("This PDF has no pages to convert.")
        selected_indices = sorted(set(parse_page_selection(pages, page_count)))
        validate_source_pages(len(selected_indices))
        for idx in selected_indices:
            validate_pdf_page_pixels(reader.pages[idx], _XLSX_PAGE_BUDGET_DPI, page_number=idx + 1)

        # OCR only the selected pages: extract them into a subset PDF when needed so
        # cleanup/OCR work and its page budget follow the user's selection.
        if selected_indices == list(range(page_count)):
            selected_path = resolved_path
        else:
            subset_path = os.path.join(tmp_dir, f"subset_{uuid.uuid4()}.pdf")
            from pypdf import PdfWriter

            subset_writer = PdfWriter()
            for idx in selected_indices:
                subset_writer.add_page(reader.pages[idx])
            with open(subset_path, "wb") as subset_file:
                subset_writer.write(subset_file)
            selected_path = subset_path

        scanned_local_indices: list[int] = []
        if resolved_ocr_mode == "always":
            layout = None
            validate_pdf_embedded_images(selected_path)
        elif resolved_ocr_mode == "auto":
            layout, scanned_local_indices = _pdf_text_layout_with_scanned_pages(
                selected_path,
                validate_images=True,
            )
        else:
            layout = _pdf_text_layout(selected_path, validate_images=True)

        source_path = selected_path
        should_run_ocr = resolved_ocr_mode == "always" or (
            resolved_ocr_mode == "auto" and layout in ("scan", "mixed")
        )
        pages_needing_ocr: set[int] = set()
        if should_run_ocr and resolved_ocr_mode == "auto":
            pages_needing_ocr = {
                selected_indices[i] for i in scanned_local_indices if 0 <= i < len(selected_indices)
            }

        if should_run_ocr:
            ocr_path = os.path.join(tmp_dir, f"ocr_{uuid.uuid4()}.pdf")
            ocr_source = selected_path
            if preprocess:
                from app.tasks.pdf.enhance_scan.spec import default_ocr_options
                from app.tasks.pdf.enhance_scan.task import enhance_scan_task

                try:
                    cleaned = enhance_scan_task(
                        selected_path,
                        options=default_ocr_options(),
                        keep_input=True,
                    )
                except (DomainError, RuntimeError):
                    logger.warning("Scan cleanup skipped for %s", selected_path)
                    cleanup_skipped = True
                else:
                    enhanced_artifact = getattr(cleaned, "artifact", None)
                    if enhanced_artifact is not None and os.path.exists(enhanced_artifact.path):
                        ocr_source = enhanced_artifact.path
                    else:
                        enhanced_path = os.path.join(tmp_dir, f"enhanced_{uuid.uuid4()}.pdf")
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
                logger.error("OCR could not run for %s: %r", selected_path, e)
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
            ocr_applied = True

        import openpyxl
        import pdfplumber

        wb = openpyxl.Workbook()
        default_ws = wb.active

        tables_found = 0
        fallback_pages: list[tuple[int, list[str]]] = []
        created_table_sheets = False

        combined_ws = None
        if resolved_mode == "single_sheet":
            combined_ws = default_ws
            combined_ws.title = "Combined"

        notice_message: str | None = None
        with pdfplumber.open(source_path) as pdf:
            if len(pdf.pages) != len(selected_indices):
                raise ValueError("Unexpected page count after OCR/selection.")
            for local_idx, page in enumerate(pdf.pages):
                page_idx = selected_indices[local_idx]
                page_num = page_idx + 1
                try:
                    raw_tables = page.extract_tables() or []
                    normalized_tables = [
                        rows for raw in raw_tables if (rows := _normalize_table(raw))
                    ]
                    # Text-line table fallback applies only to pages that genuinely needed OCR
                    # (all pages in Always mode, or pages without selectable text in Auto mode);
                    # digital pages keep their previous extraction semantics on mixed PDFs.
                    allow_text_table_fallback = ocr_applied and (
                        resolved_ocr_mode == "always" or page_idx in pages_needing_ocr
                    )
                    if allow_text_table_fallback and not normalized_tables:
                        raw_tables = page.extract_tables(table_settings=_TEXT_TABLE_SETTINGS) or []
                        normalized_tables = [
                            rows for raw in raw_tables if (rows := _normalize_table(raw))
                        ]
                    if normalized_tables:
                        tables_found += len(normalized_tables)
                        if resolved_mode == "single_sheet":
                            assert combined_ws is not None
                            for rows in normalized_tables:
                                if (
                                    combined_ws.max_row > 1
                                    or combined_ws.cell(1, 1).value is not None
                                ):
                                    combined_ws.append([])
                                _write_table_rows(combined_ws, rows, bold_header=True)
                        else:
                            ws = wb.create_sheet(title=f"Page {page_num}")
                            created_table_sheets = True
                            for idx, rows in enumerate(normalized_tables):
                                if idx > 0:
                                    ws.append([])
                                _write_table_rows(ws, rows, bold_header=True)
                    else:
                        # Collect text even when other pages have tables: mixed
                        # documents keep their text-only pages as text content
                        # instead of silently dropping them.
                        raw_text = page.extract_text() or ""
                        lines = [
                            cleaned
                            for line in raw_text.splitlines()
                            if (cleaned := _clean_cell(line))
                        ]
                        if lines:
                            fallback_pages.append((page_num, lines))
                finally:
                    page.flush_cache()

        notice_code: str | None = None
        if tables_found > 0:
            if ocr_applied:
                notice_code = notices.OCR_APPLIED
                if resolved_ocr_mode == "always":
                    notice_message = "OCR was forced on all pages before converting to Excel."
                elif layout == "mixed":
                    notice_message = (
                        "Some pages had no text layer, so we ran OCR on them automatically "
                        "while keeping digital pages intact."
                    )
                else:
                    notice_message = (
                        "This PDF had no text layer, so we ran OCR automatically before "
                        "extracting tables."
                    )
            for page_num, lines in fallback_pages:
                if resolved_mode == "single_sheet":
                    assert combined_ws is not None
                    if combined_ws.max_row > 1 or combined_ws.cell(1, 1).value is not None:
                        combined_ws.append([])
                    combined_ws.append([f"Page {page_num} (text)"])
                    for line in lines:
                        combined_ws.append([line])
                else:
                    ws = wb.create_sheet(title=f"Page {page_num} (text)")
                    for line in lines:
                        ws.append([line])
            if resolved_mode == "per_page" and created_table_sheets:
                wb.remove(default_ws)
        elif fallback_pages:
            notice_code = notices.NO_TABLES_FOUND
            if resolved_mode == "single_sheet":
                assert combined_ws is not None
                for idx, (_page_num, lines) in enumerate(fallback_pages):
                    if idx > 0:
                        combined_ws.append([])
                    for line in lines:
                        combined_ws.append([line])
            else:
                for page_num, lines in fallback_pages:
                    ws = wb.create_sheet(title=f"Page {page_num}")
                    for line in lines:
                        ws.append([line])
                wb.remove(default_ws)
        else:
            notice_code = notices.SCANNED_NO_TABLES
            ws = combined_ws if combined_ws is not None else default_ws
            if ws.title == "Sheet":
                ws.title = "Notice"
            if ocr_applied:
                notice_message = "OCR ran on this PDF but no selectable tables or text were found."
                ws.append([notice_message])
            else:
                ws.append(
                    [
                        "No selectable tables or text were found in this PDF. "
                        "If this is a scanned document, run OCR PDF first and try again."
                    ]
                )

        for ws in wb.worksheets:
            _auto_fit_columns(ws)

        wb.save(output_path)
        download_name = output_name("converted", original_filename, extension=".xlsx")
        artifact = FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
        keep_output = True
        return PdfToXlsxResult(
            artifact,
            download_name,
            tables_found=tables_found,
            notice_code=notice_code,
            ocr_applied=ocr_applied,
            cleanup_applied=cleanup_applied,
            enhance_mode=enhance_mode,
            pages_processed=pages_processed,
            pages_skipped_digital=pages_skipped_digital,
            max_deskew_deg=max_deskew_deg,
            signatures_invalidated=signatures_invalidated,
            cleanup_skipped=cleanup_skipped,
            notice_message=notice_message,
        )
    except DomainError:
        raise
    except OSError:
        raise
    except Exception as e:
        logger.exception("PDF to XLSX conversion failed")
        raise classify_pdf_error(
            e,
            corrupt_message="This PDF could not be converted to Excel. It may be corrupt or truncated.",
            fallback_message="This PDF could not be converted to Excel. It may be corrupt or unsupported.",
        ) from e
    finally:
        if enhanced_artifact is not None:
            enhanced_artifact.cleanup()
        cleanup_paths(resolved_path, ocr_path, subset_path, enhanced_path)
        if not keep_output:
            cleanup_paths(output_path)
