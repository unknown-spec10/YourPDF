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
from collections.abc import Iterator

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
                remaining = MAX_MERGE_PLAN_PAGES - planned_pages
                block_pages = _parse_merge_pages_spec(
                    pages_spec, total_pages, file_index, max_pages=remaining
                )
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
    chunks: Iterator[tuple[str, bytes]], original_filename: str | None, output_path: str
) -> tuple[bytes, str]:
    """Package streamed chunks: a single PDF for one chunk, ZIP to ``output_path`` for many.

    Chunks are serialized one at a time by the caller and written straight into the
    on-disk ZIP, so peak memory is one chunk (plus the final returned bytes) instead
    of every chunk plus a second in-memory copy of the whole archive.
    """
    iterator = iter(chunks)
    try:
        first_name, first_bytes = next(iterator)
    except StopIteration:
        raise InvalidRequest("No pages were selected to split.")
    try:
        second = next(iterator)
    except StopIteration:
        return first_bytes, output_name("split", original_filename, extension=".pdf")

    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zipf:
        zipf.writestr(first_name, first_bytes)
        zipf.writestr(second[0], second[1])
        for entry_name, pdf_bytes in iterator:
            zipf.writestr(entry_name, pdf_bytes)
    return read_bytes(output_path), output_name("split", original_filename, extension=".zip")


def _split_by_size(
    reader: PdfReader, total_pages: int, max_size_kb: int
) -> Iterator[tuple[str, bytes]]:
    """Greedily pack sequential pages into PDFs whose serialized size is <= ``max_size_kb`` KB.

    Yields chunks as they fill so callers can stream them into a ZIP without
    retaining every chunk (candidate re-serialization is bounded by the
    source-page cap enforced below).
    """
    max_bytes = max_size_kb * 1024
    cap = source_page_cap()
    if cap > 0 and total_pages > cap:
        raise InvalidRequest(
            status_code=400,
            detail=f"This document has {total_pages} pages; size-based splitting supports up to "
            f"{cap} pages per request.",
        )

    chunk_count = 0
    current_pages: list[int] = []
    current_bytes: bytes = b""

    def _chunk_name(pages: list[int]) -> str:
        start = pages[0] + 1
        end = pages[-1] + 1
        idx = chunk_count + 1
        return (
            f"part_{idx}_page_{start}.pdf"
            if start == end
            else f"part_{idx}_pages_{start}-{end}.pdf"
        )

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

        yield _chunk_name(current_pages), current_bytes
        chunk_count += 1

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
        yield _chunk_name(current_pages), current_bytes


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
    output_path = os.path.join(ensure_tmp_dir(), f"split_{uuid.uuid4()}.zip")

    try:
        reader = PdfReader(file_path)
        total_pages = len(reader.pages)

        if mode_norm == "all":
            if total_pages > 1:
                return _package_split_outputs(
                    (
                        (f"page_{page_num + 1}.pdf", _serialize_pdf_pages(reader, [page_num]))
                        for page_num in range(total_pages)
                    ),
                    original_filename,
                    output_path,
                )
            return _package_split_outputs(
                iter([("page_1.pdf", _serialize_pdf_pages(reader, [0]))]),
                original_filename,
                output_path,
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

            def _range_chunks() -> Iterator[tuple[str, bytes]]:
                for idx, (label, indices) in enumerate(parsed_ranges, start=1):
                    entry = (
                        f"range_{idx}_page_{label}.pdf"
                        if len(indices) == 1
                        else f"range_{idx}_pages_{label}.pdf"
                    )
                    yield entry, _serialize_pdf_pages(reader, indices)

            return _package_split_outputs(_range_chunks(), original_filename, output_path)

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
            def _fixed_chunks() -> Iterator[tuple[str, bytes]]:
                for chunk_idx, start_idx in enumerate(
                    range(0, total_pages, fixed_interval), start=1
                ):
                    end_idx = min(start_idx + fixed_interval, total_pages)
                    indices = list(range(start_idx, end_idx))
                    start_page = start_idx + 1
                    end_page = end_idx
                    entry = (
                        f"part_{chunk_idx}_page_{start_page}.pdf"
                        if start_page == end_page
                        else f"part_{chunk_idx}_pages_{start_page}-{end_page}.pdf"
                    )
                    yield entry, _serialize_pdf_pages(reader, indices)

            return _package_split_outputs(_fixed_chunks(), original_filename, output_path)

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
            return _package_split_outputs(
                _split_by_size(reader, total_pages, max_size_kb), original_filename, output_path
            )

        raise InvalidRequest(
            status_code=400,
            detail="Split mode must be 'custom', 'all', 'ranges', 'fixed', or 'size'.",
        )

    except Exception as e:
        logger.error(f"Split task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, output_path)
