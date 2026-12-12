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
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    resolve_path,
    resolve_paths,
)

from app.errors import InvalidRequest
from app.limits import MAX_MERGE_PLAN_PAGES, validate_source_pages
from app.pdf_signatures import has_digital_signature_reader

from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import parse_page_selection
from app.tasks.pdf.pages_spec import _parse_merge_pages_spec
from app.tasks.pdf.pages_spec import _parse_merge_plan
from app.tasks.common import output_filename as output_name
logger = logging.getLogger(__name__)




def merge_pdfs_task(
    file_paths: list[str], original_filename: str | None = None, plan=None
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
            if not signatures_invalidated:
                signatures_invalidated = has_digital_signature_reader(reader, fp)
            readers.append(reader)

        if parsed_plan is None:
            total_pages = 0
            for reader in readers:
                total_pages += len(reader.pages)
                if total_pages > MAX_MERGE_PLAN_PAGES:
                    raise InvalidRequest(
                        status_code=400,
                        detail=f"This merge would produce more than "
                        f"{MAX_MERGE_PLAN_PAGES} pages and was refused. Merge fewer files or "
                        "use a narrower page range.",
                    )
            for reader in readers:
                merger.append(reader)
        else:
            planned_pages = 0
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
        try:
            merger.close()
        except Exception:
            pass
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)

def split_pdf_task(file_path: str, mode: str, pages_spec: str, original_filename: str | None = None) -> FileArtifact:
    """Split by custom range (PDF) or every page (ZIP) and return a FileArtifact."""
    logger.info(f"Starting split task. Mode: {mode}, Spec: {pages_spec}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File to split not found: {file_path}")

    tmp_dir = ensure_tmp_dir()

    output_filename = ""
    output_path = ""
    keep_output = False

    try:
        reader = require_pypdf_unlocked(file_path, "Unlock this PDF before splitting it.")
        signatures_invalidated = has_digital_signature_reader(reader, file_path)
        total_pages = len(reader.pages)

        if mode.lower() == "all":
            # Splitting every page into a ZIP does work proportional to the whole document.
            validate_source_pages(total_pages)

        if mode.lower() == "all" and total_pages > 1:
            output_filename = f"split_{uuid.uuid4()}.zip"
            output_path = os.path.join(tmp_dir, output_filename)

            with zipfile.ZipFile(output_path, "w") as zipf:
                for page_num in range(total_pages):
                    writer = PdfWriter()
                    writer.add_page(reader.pages[page_num])

                    page_name = f"page_{page_num + 1}.pdf"
                    with io.BytesIO() as buf:
                        writer.write(buf)
                        zipf.writestr(page_name, buf.getvalue())

            download_name = output_name("split", original_filename, extension=".zip")
        else:
            if mode.lower() == "all":
                pages_to_extract = [0]
            else:
                # Validate the whole selection before any output file is opened.
                # Malformed specs now raise InvalidRequest (400) instead of a
                # bare ValueError falling through to the generic 500 handler.
                pages_to_extract = parse_page_selection(pages_spec, total_pages)

            writer = PdfWriter()
            for page_num in pages_to_extract:
                if 0 <= page_num < total_pages:
                    writer.add_page(reader.pages[page_num])

            output_filename = f"split_{uuid.uuid4()}.pdf"
            output_path = os.path.join(tmp_dir, output_filename)
            with open(output_path, "wb") as f:
                writer.write(f)

            download_name = output_name("split", original_filename, extension=".pdf")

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
