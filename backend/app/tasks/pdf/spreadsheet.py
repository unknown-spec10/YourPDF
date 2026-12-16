"""PDF to Excel (.xlsx) table extraction using pdfplumber and openpyxl."""

from __future__ import annotations

import logging
import os
import re
import uuid

from app import notices
from app.errors import DomainError, InvalidRequest
from app.limits import (
    MAX_EXCEL_CELL_CHARS,
    MAX_EXCEL_COLS,
    MAX_EXCEL_ROWS,
    validate_source_pages,
)
from app.tasks.artifacts import ArtifactResultBase
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
)
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import parse_page_selection

logger = logging.getLogger(__name__)

_XML_ILLEGAL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_VALID_SHEET_MODES = frozenset({"per_page", "single_sheet"})
_MAX_COL_WIDTH = 50
_MIN_COL_WIDTH = 8


class PdfToXlsxResult(ArtifactResultBase):
    """Result wrapper for PDF-to-Excel conversion carrying table count and advisory notice code."""

    def __init__(
        self,
        data: bytes | FileArtifact | None = None,
        download_name: str = "",
        *,
        tables_found: int = 0,
        notice_code: str | None = None,
    ) -> None:
        super().__init__(data=data, download_name=download_name)
        self.tables_found = tables_found
        self.notice_code = notice_code


def _clean_cell(value: object) -> str:
    if value is None:
        return ""
    text = _XML_ILLEGAL_CHARS_RE.sub("", str(value)).strip()
    # Prevent unintended formula evaluation for extracted cells that look like
    # formulas (=, +, @ prefixes; a leading '-' is left alone so negative numbers survive).
    if text[:1] in ("=", "+", "@"):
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
) -> PdfToXlsxResult:
    """Extract tables from a PDF into an Excel (.xlsx) workbook.

    Streams pages one by one with ``pdfplumber`` and flushes each page's cache immediately to
    keep memory bounded. Returns ``NO_TABLES_FOUND`` when text exists without structured tables,
    and ``SCANNED_NO_TABLES`` when the PDF has no selectable text or tables.
    """
    resolved_mode = (sheet_mode or "per_page").strip().lower()
    if resolved_mode not in _VALID_SHEET_MODES:
        raise InvalidRequest("Invalid sheet mode. Choose per_page or single_sheet.")

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, f"converted_{uuid.uuid4()}.xlsx")
    keep_output = False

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

        with pdfplumber.open(resolved_path) as pdf:
            for page_idx in selected_indices:
                page = pdf.pages[page_idx]
                page_num = page_idx + 1
                try:
                    raw_tables = page.extract_tables() or []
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
        )
    except DomainError:
        raise
    except OSError:
        raise
    except Exception as e:
        logger.exception("PDF to XLSX conversion failed")
        raise InvalidRequest(
            "This PDF could not be converted to Excel. It may be corrupt or unsupported."
        ) from e
    finally:
        cleanup_paths(resolved_path)
        if not keep_output:
            cleanup_paths(output_path)
