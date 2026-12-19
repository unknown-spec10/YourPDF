"""Shared PDF page-subset validation, extraction, and cleanup context manager."""

from __future__ import annotations

import os
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass

from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.limits import validate_pdf_page_pixels, validate_source_pages
from app.tasks.common import cleanup_paths
from app.tasks.pdf.pages_spec import parse_page_selection


@dataclass(frozen=True)
class PageSubsetSelection:
    """Selection yielded by :func:`select_pdf_pages` with the PDF path to process."""

    source_path: str
    selected_indices: list[int]
    page_count: int


@contextmanager
def select_pdf_pages(
    reader: PdfReader,
    input_path: str,
    work_dir: str,
    *,
    pages: str = "all",
    page_budget_dpi: int | None = None,
    selection_validator: Callable[[list[int]], None] | None = None,
    corrupt_page_count_message: str | None = None,
) -> Iterator[PageSubsetSelection]:
    """Validate and materialize a PDF page subset, cleaning up any temp file on exit."""
    if corrupt_page_count_message is not None:
        try:
            page_count = len(reader.pages)
        except Exception as exc:
            raise InvalidRequest(corrupt_page_count_message) from exc
    else:
        page_count = len(reader.pages)

    if page_count == 0:
        raise InvalidRequest("This PDF has no pages to convert.")

    if (pages or "all").strip().lower() == "all":
        validate_source_pages(page_count)

    selected_indices = sorted(set(parse_page_selection(pages, page_count)))
    validate_source_pages(len(selected_indices))

    if page_budget_dpi is not None:
        for idx in selected_indices:
            validate_pdf_page_pixels(reader.pages[idx], page_budget_dpi, page_number=idx + 1)

    if selection_validator is not None:
        selection_validator(selected_indices)

    if selected_indices == list(range(page_count)):
        yield PageSubsetSelection(
            source_path=input_path,
            selected_indices=selected_indices,
            page_count=page_count,
        )
        return

    subset_path = os.path.join(work_dir, f"subset_{uuid.uuid4()}.pdf")
    try:
        subset_writer = PdfWriter()
        for idx in selected_indices:
            subset_writer.add_page(reader.pages[idx])
        with open(subset_path, "wb") as subset_file:
            subset_writer.write(subset_file)
        yield PageSubsetSelection(
            source_path=subset_path,
            selected_indices=selected_indices,
            page_count=page_count,
        )
    finally:
        cleanup_paths(subset_path)
