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
import zipfile

from pypdf import PdfReader, PdfWriter

from app.tasks.common import (
    cleanup_paths,
    ensure_tmp_dir,
    read_bytes,
    resolve_path,
    resolve_paths,
)

from app.errors import InvalidRequest
from app.limits import (
    MAX_MERGE_PLAN_PAGES,
    TARGET_KB_MAX,
    TARGET_KB_MIN,
    source_page_cap,
)

from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import parse_page_selection, parse_split_ranges
from app.tasks.pdf.pages_spec import _parse_merge_pages_spec
from app.tasks.pdf.pages_spec import _parse_merge_plan
from app.tasks.common import output_filename as output_name
logger = logging.getLogger(__name__)




def merge_pdfs_task(
    file_paths: list[str], original_filename: str = None, plan=None
) -> tuple[bytes, str]:
    """Combine PDFs in order and return the merged PDF bytes.

    When ``plan`` is missing/empty, appends each file whole (legacy
    behavior). Otherwise ``plan`` is a JSON string (or decoded list) of
    ``{"file": <zero-based index>, "pages": "<range|all>"}`` blocks applied
    in order; e.g. ``[{"file": 0, "pages": "1-2"}]``.
    """
    logger.info(f"Starting PDF merge task for files: {file_paths}")

    resolved_paths = resolve_paths(file_paths)

    parsed_plan = _parse_merge_plan(plan, len(resolved_paths))

    output_filename = f"merged_{uuid.uuid4()}.pdf"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)

    merger = PdfWriter()
    try:
        if parsed_plan is None:
            for fp in resolved_paths:
                if os.path.exists(fp):
                    merger.append(fp)
                else:
                    logger.error(f"Merge file not found: {fp}")
                    raise FileNotFoundError(f"File to merge not found: {fp}")
        else:
            readers: list[PdfReader] = []
            planned_pages = 0
            for fp in resolved_paths:
                if not os.path.exists(fp):
                    logger.error(f"Merge file not found: {fp}")
                    raise FileNotFoundError(f"File to merge not found: {fp}")
                readers.append(PdfReader(fp))
            for block in parsed_plan:
                file_index = block["file"]
                pages_spec = block["pages"]
                total_pages = len(readers[file_index].pages)
                block_pages = _parse_merge_pages_spec(pages_spec, total_pages, file_index)
                # Budget the whole plan before cloning: blocks x 'all' on large files is the
                # one merge shape whose cost is chosen by the request, not the upload.
                if planned_pages + len(block_pages) > MAX_MERGE_PLAN_PAGES:
                    raise InvalidRequest(
                        status_code=400,
                        detail=f"This merge plan would produce more than "
                        f"{MAX_MERGE_PLAN_PAGES} pages and was refused. Fewer blocks or "
                        "narrower page ranges will fit.",
                    )
                planned_pages += len(block_pages)
                for page_num in block_pages:
                    merger.add_page(readers[file_index].pages[page_num])

        with open(output_path, "wb") as f:
            merger.write(f)
        merger.close()

        data = read_bytes(output_path)
        download_name = output_name("merged", original_filename, extension=".pdf")
        return data, download_name

    except Exception as e:
        logger.error(f"Merge task failed: {e}")
        raise e
    finally:
        try:
            merger.close()
        except Exception:
            pass
        for fp in resolved_paths:
            if fp and os.path.exists(fp):
                try:
                    os.remove(fp)
                except Exception as err:
                    logger.warning(f"Failed to remove input PDF: {err}")
        if os.path.exists(output_path):
            try:
                os.remove(output_path)
            except Exception:
                pass

def _serialize_pdf_pages(reader: PdfReader, page_indices: list[int]) -> bytes:
    """Serialize the selected zero-based pages from ``reader`` into PDF bytes."""
    writer = PdfWriter()
    for page_num in page_indices:
        writer.add_page(reader.pages[page_num])
    with io.BytesIO() as buf:
        writer.write(buf)
        return buf.getvalue()


def _package_split_outputs(
    chunks: list[tuple[str, bytes]], original_filename: str | None
) -> tuple[bytes, str]:
    """Return a single PDF when one chunk exists, or a ZIP archive when multiple exist."""
    if len(chunks) == 1:
        _, pdf_bytes = chunks[0]
        return pdf_bytes, output_name("split", original_filename, extension=".pdf")

    with io.BytesIO() as zip_buf:
        with zipfile.ZipFile(zip_buf, "w", compression=zipfile.ZIP_DEFLATED) as zipf:
            for entry_name, pdf_bytes in chunks:
                zipf.writestr(entry_name, pdf_bytes)
        return zip_buf.getvalue(), output_name("split", original_filename, extension=".zip")


def _split_by_size(
    reader: PdfReader, total_pages: int, max_size_kb: int
) -> list[tuple[str, bytes]]:
    """Greedily pack sequential pages into PDFs whose serialized size is <= ``max_size_kb`` KB."""
    max_bytes = max_size_kb * 1024
    cap = source_page_cap()
    if cap > 0 and total_pages > cap:
        raise InvalidRequest(
            status_code=400,
            detail=f"This document has {total_pages} pages; size-based splitting supports up to "
            f"{cap} pages per request.",
        )

    chunks: list[tuple[str, bytes]] = []
    current_pages: list[int] = []
    current_bytes: bytes = b""

    def _flush(pages: list[int], data: bytes) -> None:
        start = pages[0] + 1
        end = pages[-1] + 1
        idx = len(chunks) + 1
        name = (
            f"part_{idx}_page_{start}.pdf"
            if start == end
            else f"part_{idx}_pages_{start}-{end}.pdf"
        )
        chunks.append((name, data))

    for page_idx in range(total_pages):
        candidate_pages = current_pages + [page_idx]
        candidate_bytes = _serialize_pdf_pages(reader, candidate_pages)

        if len(candidate_bytes) <= max_bytes:
            current_pages = candidate_pages
            current_bytes = candidate_bytes
            continue

        if not current_pages:
            size_kb = len(candidate_bytes) / 1024
            raise InvalidRequest(
                status_code=400,
                detail=f"Page {page_idx + 1} is {size_kb:.1f} KB on its own, which exceeds "
                f"the {max_size_kb} KB limit. Increase the target size or compress the PDF first.",
            )

        _flush(current_pages, current_bytes)

        single_bytes = _serialize_pdf_pages(reader, [page_idx])
        if len(single_bytes) > max_bytes:
            size_kb = len(single_bytes) / 1024
            raise InvalidRequest(
                status_code=400,
                detail=f"Page {page_idx + 1} is {size_kb:.1f} KB on its own, which exceeds "
                f"the {max_size_kb} KB limit. Increase the target size or compress the PDF first.",
            )
        current_pages = [page_idx]
        current_bytes = single_bytes

    if current_pages:
        _flush(current_pages, current_bytes)

    return chunks


def split_pdf_task(
    file_path: str,
    mode: str,
    pages_spec: str,
    original_filename: str = None,
    *,
    ranges_json: str = "",
    merge_ranges: bool = False,
    fixed_interval: int | None = None,
    max_size_kb: int | None = None,
) -> tuple[bytes, str]:
    """Split a PDF by custom spec, every page, multi-range list, fixed interval, or max size."""
    logger.info(f"Starting split task. Mode: {mode}, Spec: {pages_spec}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File to split not found: {file_path}")

    require_pypdf_unlocked(file_path, "Unlock this PDF before splitting it.")

    mode_norm = mode.lower()

    try:
        reader = PdfReader(file_path)
        total_pages = len(reader.pages)

        if mode_norm == "all":
            if total_pages > 1:
                chunks = [
                    (f"page_{page_num + 1}.pdf", _serialize_pdf_pages(reader, [page_num]))
                    for page_num in range(total_pages)
                ]
                return _package_split_outputs(chunks, original_filename)
            return _package_split_outputs(
                [("page_1.pdf", _serialize_pdf_pages(reader, [0]))], original_filename
            )

        if mode_norm == "custom":
            pages_to_extract = parse_page_selection(pages_spec, total_pages)
            pdf_bytes = _serialize_pdf_pages(reader, pages_to_extract)
            return pdf_bytes, output_name("split", original_filename, extension=".pdf")

        if mode_norm == "ranges":
            parsed_ranges = parse_split_ranges(ranges_json, total_pages)
            if merge_ranges:
                merged_pages = [p for _, indices in parsed_ranges for p in indices]
                pdf_bytes = _serialize_pdf_pages(reader, merged_pages)
                return pdf_bytes, output_name("split", original_filename, extension=".pdf")

            chunks = []
            for idx, (label, indices) in enumerate(parsed_ranges, start=1):
                entry = (
                    f"range_{idx}_page_{label}.pdf"
                    if len(indices) == 1
                    else f"range_{idx}_pages_{label}.pdf"
                )
                chunks.append((entry, _serialize_pdf_pages(reader, indices)))
            return _package_split_outputs(chunks, original_filename)

        if mode_norm == "fixed":
            if fixed_interval is None or isinstance(fixed_interval, bool) or fixed_interval < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail="Fixed interval must be a positive integer (>= 1).",
                )
            cap = source_page_cap()
            if cap > 0 and total_pages > cap:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"This document has {total_pages} pages; fixed-interval splitting "
                    f"supports up to {cap} pages per request.",
                )
            chunks = []
            for chunk_idx, start_idx in enumerate(range(0, total_pages, fixed_interval), start=1):
                end_idx = min(start_idx + fixed_interval, total_pages)
                indices = list(range(start_idx, end_idx))
                start_page = start_idx + 1
                end_page = end_idx
                entry = (
                    f"part_{chunk_idx}_page_{start_page}.pdf"
                    if start_page == end_page
                    else f"part_{chunk_idx}_pages_{start_page}-{end_page}.pdf"
                )
                chunks.append((entry, _serialize_pdf_pages(reader, indices)))
            return _package_split_outputs(chunks, original_filename)

        if mode_norm == "size":
            if (
                max_size_kb is None
                or isinstance(max_size_kb, bool)
                or max_size_kb < TARGET_KB_MIN
                or max_size_kb > TARGET_KB_MAX
            ):
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Maximum file size must be between {TARGET_KB_MIN} and {TARGET_KB_MAX} KB.",
                )
            chunks = _split_by_size(reader, total_pages, max_size_kb)
            return _package_split_outputs(chunks, original_filename)

        raise InvalidRequest(
            status_code=400,
            detail="Split mode must be 'custom', 'all', 'ranges', 'fixed', or 'size'.",
        )

    except Exception as e:
        logger.error(f"Split task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
