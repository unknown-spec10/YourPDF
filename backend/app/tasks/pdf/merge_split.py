"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import contextlib
import io
import logging
import os
import re
import uuid
import zipfile
from collections.abc import Iterator

from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.limits import (
    MAX_MERGE_PLAN_PAGES,
    TARGET_KB_MAX,
    TARGET_KB_MIN,
    source_page_cap,
    validate_source_pages,
)
from app.pdf_signatures import has_digital_signature_reader
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
    resolve_paths,
)
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import (
    _parse_merge_pages_spec,
    _parse_merge_plan,
    parse_page_selection,
    parse_split_ranges,
)

logger = logging.getLogger(__name__)


_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]+")


def _bookmark_title(filename: str | None, index: int) -> str:
    """Return a clean PDF outline title from an uploaded filename, or ``Document N``."""
    if filename:
        base = re.split(r"[\\/]", filename.strip())[-1]
        if base.lower() != ".pdf":
            stem = os.path.splitext(base)[0]
            cleaned = _CONTROL_CHARS.sub(" ", stem).strip()
            if cleaned:
                return cleaned[:200]
    return f"Document {index + 1}"


def merge_pdfs_task(
    file_paths: list[str],
    original_filename: str | None = None,
    plan=None,
    *,
    add_bookmarks: bool = False,
    source_filenames: list[str | None] | None = None,
) -> FileArtifact:
    """Combine PDFs in order and return a file-backed FileArtifact.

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
    keep_output = False
    signatures_invalidated = False
    try:
        # Both no-plan and with-plan merges share one coherent policy: every input must be
        # readable and unlocked, and total output pages are capped at MAX_MERGE_PLAN_PAGES.
        readers: list[PdfReader] = []
        page_counts: list[int] = []
        for fp in resolved_paths:
            if not os.path.exists(fp):
                logger.error(f"Merge file not found: {fp}")
                raise FileNotFoundError(f"File to merge not found: {fp}")
            try:
                reader = PdfReader(fp)
            except Exception:
                raise InvalidRequest(
                    "This file could not be read as a PDF. It may be corrupt or truncated."
                )
            if reader.is_encrypted:
                raise InvalidRequest(
                    "Unlock this PDF before merging it.",
                    status_code=422,
                    code="ENCRYPTED_PDF",
                )
            try:
                # len(pages) resolves lazily in pypdf; counting here (after the
                # encryption check, which must come first) keeps a corrupt trailer
                # a 400 instead of a 500 from the totals loop below.
                page_count = len(reader.pages)
            except Exception:
                raise InvalidRequest(
                    "This file could not be read as a PDF. It may be corrupt or truncated."
                )
            if not signatures_invalidated:
                signatures_invalidated = has_digital_signature_reader(reader, fp)
            readers.append(reader)
            page_counts.append(page_count)

        if parsed_plan is None:
            total_pages = 0
            for page_count in page_counts:
                total_pages += page_count
                if total_pages > MAX_MERGE_PLAN_PAGES:
                    raise InvalidRequest(
                        status_code=400,
                        detail=f"This merge would produce more than "
                        f"{MAX_MERGE_PLAN_PAGES} pages and was refused. Merge fewer files or "
                        "use a narrower page range.",
                    )
            current_page = 0
            for idx, reader in enumerate(readers):
                start_page = current_page
                if add_bookmarks:
                    merger.append(reader, import_outline=False)
                    if page_counts[idx] > 0:
                        filename = (
                            source_filenames[idx]
                            if source_filenames and idx < len(source_filenames)
                            else None
                        )
                        merger.add_outline_item(
                            title=_bookmark_title(filename, idx),
                            page_number=start_page,
                        )
                else:
                    merger.append(reader)
                current_page += page_counts[idx]
        else:
            planned_pages = 0
            for block in parsed_plan:
                file_index = block["file"]
                pages_spec = block["pages"]
                total_pages = page_counts[file_index]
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
                start_page = planned_pages
                planned_pages += len(block_pages)
                for page_num in block_pages:
                    merger.add_page(readers[file_index].pages[page_num])
                if add_bookmarks and block_pages:
                    filename = (
                        source_filenames[file_index]
                        if source_filenames and file_index < len(source_filenames)
                        else None
                    )
                    merger.add_outline_item(
                        title=_bookmark_title(filename, file_index),
                        page_number=start_page,
                    )

        with open(output_path, "wb") as f:
            merger.write(f)
        merger.close()

        download_name = output_name("merged", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )

    except Exception as e:
        logger.error(f"Merge task failed: {e}")
        raise e
    finally:
        with contextlib.suppress(Exception):
            merger.close()
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)


def _serialize_pdf_pages(reader: PdfReader, page_indices: list[int]) -> bytes:
    """Serialize the selected zero-based pages from ``reader`` into PDF bytes."""
    writer = PdfWriter()
    for page_num in page_indices:
        writer.add_page(reader.pages[page_num])
    with io.BytesIO() as buf:
        writer.write(buf)
        return buf.getvalue()


def _write_pdf_pages(reader: PdfReader, page_indices: list[int], output_path: str) -> None:
    """Write the selected zero-based pages from ``reader`` directly to ``output_path``."""
    writer = PdfWriter()
    for page_num in page_indices:
        writer.add_page(reader.pages[page_num])
    with open(output_path, "wb") as f:
        writer.write(f)


def _package_split_outputs(
    chunks: Iterator[tuple[str, bytes]], original_filename: str | None, tmp_dir: str
) -> tuple[str, str]:
    """Package streamed chunks onto disk: a single PDF for one chunk, ZIP for many.

    Chunks are serialized one at a time by the caller and written straight into the
    on-disk output file so the router can stream it in fixed chunks without buffering
    the whole archive in memory.
    """
    iterator = iter(chunks)
    try:
        first_name, first_bytes = next(iterator)
    except StopIteration:
        raise InvalidRequest("No pages were selected to split.")
    try:
        second = next(iterator)
    except StopIteration:
        output_path = os.path.join(tmp_dir, f"split_{uuid.uuid4()}.pdf")
        try:
            with open(output_path, "wb") as f:
                f.write(first_bytes)
        except Exception:
            cleanup_paths(output_path)
            raise
        return output_path, output_name("split", original_filename, extension=".pdf")

    output_path = os.path.join(tmp_dir, f"split_{uuid.uuid4()}.zip")
    try:
        with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zipf:
            zipf.writestr(first_name, first_bytes)
            zipf.writestr(second[0], second[1])
            for entry_name, pdf_bytes in iterator:
                zipf.writestr(entry_name, pdf_bytes)
    except Exception:
        cleanup_paths(output_path)
        raise
    return output_path, output_name("split", original_filename, extension=".zip")


def _split_by_size(
    reader: PdfReader, total_pages: int, max_size_kb: int
) -> Iterator[tuple[str, bytes]]:
    """Greedily pack sequential pages into PDFs whose serialized size is <= ``max_size_kb`` KB.

    Uses exponential search followed by binary search for each chunk boundary so
    a chunk of K pages performs O(log K) serializations instead of O(K), while
    yielding chunks as they fill so callers can stream them into a ZIP without
    retaining every chunk.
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
    start = 0

    def _chunk_name(start_idx: int, end_idx: int) -> str:
        start_page = start_idx + 1
        end_page = end_idx
        idx = chunk_count + 1
        return (
            f"part_{idx}_page_{start_page}.pdf"
            if start_page == end_page
            else f"part_{idx}_pages_{start_page}-{end_page}.pdf"
        )

    while start < total_pages:
        best_end = start + 1
        best_bytes = _serialize_pdf_pages(reader, [start])
        if len(best_bytes) > max_bytes:
            size_kb = len(best_bytes) / 1024
            raise InvalidRequest(
                status_code=400,
                detail=f"Page {start + 1} is {size_kb:.1f} KB on its own, which exceeds "
                f"the {max_size_kb} KB limit. Increase the target size or compress the PDF first.",
            )

        step = 2
        hi: int | None = None
        while best_end < total_pages:
            candidate_end = min(start + step, total_pages)
            candidate_bytes = _serialize_pdf_pages(reader, list(range(start, candidate_end)))
            if len(candidate_bytes) <= max_bytes:
                best_end = candidate_end
                best_bytes = candidate_bytes
                step *= 2
            else:
                hi = candidate_end
                break

        if hi is not None:
            lo = best_end
            while lo + 1 < hi:
                mid = (lo + hi) // 2
                candidate_bytes = _serialize_pdf_pages(reader, list(range(start, mid)))
                if len(candidate_bytes) <= max_bytes:
                    lo = mid
                    best_bytes = candidate_bytes
                else:
                    hi = mid
            best_end = lo

        yield _chunk_name(start, best_end), best_bytes
        chunk_count += 1
        start = best_end


def split_pdf_task(
    file_path: str,
    mode: str,
    pages_spec: str,
    original_filename: str | None = None,
    *,
    ranges_json: str = "",
    merge_ranges: bool = False,
    fixed_interval: int | None = None,
    max_size_kb: int | None = None,
) -> FileArtifact:
    """Split a PDF by custom spec, every page, multi-range list, fixed interval, or max size."""
    logger.info(f"Starting split task. Mode: {mode}, Spec: {pages_spec}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File to split not found: {file_path}")

    mode_norm = mode.lower()
    tmp_dir = ensure_tmp_dir()
    output_path = ""
    download_name = ""
    keep_output = False

    try:
        reader = require_pypdf_unlocked(file_path, "Unlock this PDF before splitting it.")
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        total_pages = len(reader.pages)

        if mode_norm == "all":
            # Splitting every page into a ZIP does work proportional to the whole document.
            validate_source_pages(total_pages)
            if total_pages > 1:
                output_path, download_name = _package_split_outputs(
                    (
                        (f"page_{page_num + 1}.pdf", _serialize_pdf_pages(reader, [page_num]))
                        for page_num in range(total_pages)
                    ),
                    original_filename,
                    tmp_dir,
                )
            else:
                output_path, download_name = _package_split_outputs(
                    iter([("page_1.pdf", _serialize_pdf_pages(reader, [0]))]),
                    original_filename,
                    tmp_dir,
                )

        elif mode_norm == "custom":
            pages_to_extract = parse_page_selection(pages_spec, total_pages)
            output_path = os.path.join(tmp_dir, f"split_{uuid.uuid4()}.pdf")
            _write_pdf_pages(reader, pages_to_extract, output_path)
            download_name = output_name("split", original_filename, extension=".pdf")

        elif mode_norm == "ranges":
            parsed_ranges = parse_split_ranges(ranges_json, total_pages)
            if merge_ranges:
                merged_pages = [p for _, indices in parsed_ranges for p in indices]
                output_path = os.path.join(tmp_dir, f"split_{uuid.uuid4()}.pdf")
                _write_pdf_pages(reader, merged_pages, output_path)
                download_name = output_name("split", original_filename, extension=".pdf")
            else:

                def _range_chunks() -> Iterator[tuple[str, bytes]]:
                    for idx, (label, indices) in enumerate(parsed_ranges, start=1):
                        entry = (
                            f"range_{idx}_page_{label}.pdf"
                            if len(indices) == 1
                            else f"range_{idx}_pages_{label}.pdf"
                        )
                        yield entry, _serialize_pdf_pages(reader, indices)

                output_path, download_name = _package_split_outputs(
                    _range_chunks(), original_filename, tmp_dir
                )

        elif mode_norm == "fixed":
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

            output_path, download_name = _package_split_outputs(
                _fixed_chunks(), original_filename, tmp_dir
            )

        elif mode_norm == "size":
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
            output_path, download_name = _package_split_outputs(
                _split_by_size(reader, total_pages, max_size_kb), original_filename, tmp_dir
            )

        else:
            raise InvalidRequest(
                status_code=400,
                detail="Split mode must be 'custom', 'all', 'ranges', 'fixed', or 'size'.",
            )

        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": signatures_invalidated},
        )

    except Exception as e:
        logger.error(f"Split task failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
