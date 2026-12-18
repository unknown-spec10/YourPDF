"""PyMuPDF N-up imposition engine. Imported only in child worker processes and tests."""

from __future__ import annotations

from typing import Any

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.nup.spec import (
    NUP_BORDER_COLORS,
    NUP_BORDER_WIDTH_PT,
    resolve_sheet_geometry,
    slot_position,
    validate_nup_options,
)
from app.tasks.pdf.pages_spec import parse_page_selection
from app.tasks.pdf.pymupdf_io import save_document

__all__ = ["EncryptedPdf", "nup_pdf"]


def nup_pdf(
    input_path: str,
    *,
    pages_per_sheet: int = 4,
    paper_size: str = "a4",
    orientation: str = "auto",
    order: str = "ltr",
    margin: float = 18.0,
    spacing: float = 12.0,
    border: bool = False,
    border_color: str = "gray",
    pages: str = "all",
    max_pages: int = 300,
    output_path: str | None = None,
) -> bytes | dict:
    """Compose multiple source PDF pages onto each output sheet as vector Form XObjects."""
    opts = validate_nup_options(
        pages_per_sheet=pages_per_sheet,
        paper_size=paper_size,
        orientation=orientation,
        order=order,
        margin=margin,
        spacing=spacing,
        border=border,
        border_color=border_color,
        pages=pages,
    )

    src_doc = open_unlocked(input_path)
    out_doc = None
    try:
        total_pages = src_doc.page_count
        if total_pages <= 0:
            raise InvalidRequest("This PDF has no pages.")
        validate_source_pages(total_pages, limit=max_pages)
        signatures_invalidated = has_digital_signature_pymupdf(src_doc, input_path)

        selected_indices = parse_page_selection(opts.pages, total_pages)
        if not selected_indices:
            raise InvalidRequest("No pages selected for N-up layout.")

        first_rect = src_doc[selected_indices[0]].rect
        sheet_w, sheet_h, cols, rows, cell_w, cell_h = resolve_sheet_geometry(
            pages_per_sheet=opts.pages_per_sheet,
            paper_size=opts.paper_size,
            orientation=opts.orientation,
            margin=opts.margin,
            spacing=opts.spacing,
            sample_width=float(first_rect.width),
            sample_height=float(first_rect.height),
        )
        border_rgb = NUP_BORDER_COLORS[opts.border_color]

        out_doc = pymupdf.open()
        per_sheet = opts.pages_per_sheet
        for sheet_start in range(0, len(selected_indices), per_sheet):
            chunk = selected_indices[sheet_start : sheet_start + per_sheet]
            sheet = out_doc.new_page(width=sheet_w, height=sheet_h)
            for slot_idx, src_idx in enumerate(chunk):
                col, row = slot_position(slot_idx, cols, rows, opts.order)
                x0 = opts.margin + col * (cell_w + opts.spacing)
                y0 = opts.margin + row * (cell_h + opts.spacing)
                cell_rect = pymupdf.Rect(x0, y0, x0 + cell_w, y0 + cell_h)
                sheet.show_pdf_page(cell_rect, src_doc, src_idx, keep_proportion=True)
                if opts.border:
                    sheet.draw_rect(cell_rect, color=border_rgb, width=NUP_BORDER_WIDTH_PT)

        # Light save flags match flatten/edit/metadata engines: skip full stream deduplication,
        # page-content rewriting, and image re-deflation for speed on multi-page PDFs.
        save_kwargs: dict[str, Any] = {
            "garbage": 1,
            "deflate": True,
            "deflate_images": False,
            "clean": False,
        }

        return save_document(
            out_doc,
            output_path=output_path,
            signatures_invalidated=signatures_invalidated,
            **save_kwargs,
        )
    finally:
        if out_doc is not None:
            out_doc.close()
        src_doc.close()
