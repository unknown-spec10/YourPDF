"""Synchronous office processing functions (in-request, no queue)."""

import logging
import os
import shutil
import uuid

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import (
    MAX_XLSX_LAYOUT_CELLS,
    MAX_XLSX_LAYOUT_FRAGMENT_MB,
    MAX_XLSX_LAYOUT_WORKSHEET_MB,
)
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
    resolve_paths,
)
from app.tasks.libreoffice import convert_office_to_pdf, run_office_to_pdf_task
from app.tasks.pdf.rasterise import rasterise_pdf_to_images
from app.workers.runner import run_json_worker

logger = logging.getLogger(__name__)


def _convert_docx_or_pptx_to_pdf(file_path: str, output_dir: str) -> str:
    """
    Converts a document (DOCX/PPTX) to PDF using LibreOffice headless mode.
    Returns the path to the generated PDF.
    """
    return convert_office_to_pdf(file_path, output_dir)


def merge_docx_task(file_paths: list[str], original_filename: str | None = None) -> FileArtifact:
    """Combine Word documents into one file and return a FileArtifact."""
    logger.info(f"Starting DOCX merge task for files: {file_paths}")

    from docx import Document

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"merged_{uuid.uuid4()}.docx"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)

    keep_output = False
    try:
        valid_paths = [fp for fp in resolved_paths if os.path.exists(fp)]
        if not valid_paths:
            raise Exception("No valid Word documents found to merge.")

        merged_document = Document(valid_paths[0])

        for fp in valid_paths[1:]:
            merged_document.add_page_break()
            sub_doc = Document(fp)

            for element in sub_doc.element.body:
                if element.tag.endswith("sectPr"):
                    continue
                merged_document.element.body.append(element)

        merged_document.save(output_path)

        download_name = output_name("merged", original_filename, extension=".docx")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"DOCX merge task failed: {e}")
        # A package that passes the marker gate can still be unopenable by python-docx;
        # that is a property of the upload, so it answers 400, not a bare 500.
        raise InvalidRequest(
            "One of these Word documents could not be opened. It may be corrupt."
        ) from e
    finally:
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)


def _office_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    *,
    original_filename: str | None,
    pages: str,
    quality: int = 85,
    budget_unit: str,
    single_prefix: str,
    archive_prefix: str,
    entry_prefix: str,
    start_log: str,
    failure_label: str,
) -> FileArtifact:
    """Convert an Office document to PDF, rasterize pages/slides, and clean up temp files."""
    logger.info(start_log)

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    tmp_dir = ensure_tmp_dir()
    pdf_path = None
    try:
        pdf_path = _convert_docx_or_pptx_to_pdf(resolved_path, tmp_dir)
        return rasterise_pdf_to_images(
            pdf_path,
            img_format,
            dpi,
            tmp_dir=tmp_dir,
            pages=pages,
            original_filename=original_filename,
            budget_unit=budget_unit,
            single_prefix=single_prefix,
            archive_prefix=archive_prefix,
            entry_prefix=entry_prefix,
            quality=quality,
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"{failure_label} conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(resolved_path, pdf_path)


def docx_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    original_filename: str | None = None,
    pages: str = "all",
    quality: int = 85,
) -> FileArtifact:
    """Convert DOCX to PDF first, rasterize pages, return single image or ZIP FileArtifact."""
    return _office_to_images_task(
        file_path,
        img_format,
        dpi,
        original_filename=original_filename,
        pages=pages,
        quality=quality,
        budget_unit="pages",
        single_prefix="image",
        archive_prefix="images",
        entry_prefix="page",
        start_log=(
            f"Starting DOCX to image task. Format: {img_format}, DPI: {dpi}, "
            f"Pages: {pages}, Quality: {quality}"
        ),
        failure_label="DOCX to Image",
    )


def _prepare_xlsx_with_layout(
    file_path: str,
    output_dir: str,
    *,
    orientation: str,
    fit_to_page: str,
) -> str:
    """Write a temporary XLSX copy with updated worksheet print settings.

    Only used when non-default orientation/scaling is requested; the default path converts the
    original upload directly. Runs a streaming OOXML worksheet XML patcher inside an isolated
    worker subprocess with a hard timeout so ``<sheetData>`` cells are never materialized in
    the FastAPI process and charts/images/drawings are preserved unchanged.
    """
    prepared_path = os.path.join(output_dir, f"prepared_{uuid.uuid4()}.xlsx")
    run = None
    try:
        run = run_json_worker(
            "app.workers.xlsx_layout_worker",
            {
                "version": 1,
                "input_path": file_path,
                "orientation": orientation,
                "fit_to_page": fit_to_page,
                "max_worksheet_mb": MAX_XLSX_LAYOUT_WORKSHEET_MB,
                "max_fragment_mb": MAX_XLSX_LAYOUT_FRAGMENT_MB,
                "max_cells": MAX_XLSX_LAYOUT_CELLS,
            },
            timeout_sec=settings.heavy_task_timeout_sec,
            prefix="xlsx_layout_",
        )
        artifact_path = run.file_paths.get("xlsx")
        if artifact_path is None:
            raise RuntimeError("The XLSX layout worker returned no workbook.")
        shutil.move(str(artifact_path), prepared_path)
        return prepared_path
    except DomainError:
        cleanup_paths(prepared_path)
        raise
    except Exception as e:
        cleanup_paths(prepared_path)
        logger.error("XLSX layout preprocessing failed: %s", e)
        raise InvalidRequest("This spreadsheet could not be opened. It may be corrupt.") from e
    finally:
        if run is not None:
            run.cleanup()


def xlsx_to_pdf_task(
    file_path: str,
    original_filename: str | None = None,
    orientation: str = "auto",
    fit_to_page: str = "none",
) -> FileArtifact:
    """Convert an XLSX workbook to PDF via headless LibreOffice Calc and return a FileArtifact."""
    if orientation == "auto" and fit_to_page == "none":
        converter = convert_office_to_pdf
    else:

        def converter(resolved_path: str, output_dir: str, **kwargs: str) -> str:
            prepared_path = _prepare_xlsx_with_layout(
                resolved_path,
                output_dir,
                orientation=orientation,
                fit_to_page=fit_to_page,
            )
            try:
                return convert_office_to_pdf(prepared_path, output_dir, **kwargs)
            finally:
                cleanup_paths(prepared_path)

    return run_office_to_pdf_task(
        file_path,
        original_filename=original_filename,
        format_label="XLSX",
        document_label="spreadsheet",
        converter=converter,
    )


def pptx_to_pdf_task(file_path: str, original_filename: str | None = None) -> FileArtifact:
    """Convert a PPTX to PDF and return a FileArtifact."""
    return run_office_to_pdf_task(
        file_path,
        original_filename=original_filename,
        format_label="PPTX",
        converter=_convert_docx_or_pptx_to_pdf,
    )


def pptx_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    original_filename: str | None = None,
    pages: str = "all",
    quality: int = 85,
) -> FileArtifact:
    """Convert PPTX to PDF first, rasterize slides, return single image or ZIP FileArtifact."""
    return _office_to_images_task(
        file_path,
        img_format,
        dpi,
        original_filename=original_filename,
        pages=pages,
        quality=quality,
        budget_unit="slides",
        single_prefix="slide",
        archive_prefix="slides",
        entry_prefix="slide",
        start_log=(
            f"Starting PPTX to images task for {file_path}. Format: {img_format}, "
            f"Pages: {pages}, Quality: {quality}"
        ),
        failure_label="PPTX to images",
    )


def merge_pptx_task(file_paths: list[str], original_filename: str | None = None) -> FileArtifact:
    """Combine PowerPoint files into one deck and return a FileArtifact."""
    logger.info(f"Starting PPTX merge task for files: {file_paths}")

    import copy

    from pptx import Presentation

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"merged_{uuid.uuid4()}.pptx"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)
    keep_output = False

    try:
        valid_paths = [fp for fp in resolved_paths if os.path.exists(fp)]
        if not valid_paths:
            raise Exception("No valid PowerPoint files found to merge.")

        prs1 = Presentation(valid_paths[0])

        for fp in valid_paths[1:]:
            prs2 = Presentation(fp)

            for slide in prs2.slides:
                blank_layout = prs1.slide_layouts[6]
                new_slide = prs1.slides.add_slide(blank_layout)

                for shape in slide.shapes:
                    shape_el = copy.deepcopy(shape.element)
                    new_slide.shapes._spTree.append(shape_el)

        prs1.save(output_path)

        download_name = output_name("merged", original_filename, extension=".pptx")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PPTX merge task failed: {e}")
        raise InvalidRequest(
            "One of these presentations could not be opened. It may be corrupt."
        ) from e
    finally:
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)
