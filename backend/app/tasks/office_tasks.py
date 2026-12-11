"""Synchronous office processing functions (in-request, no queue)."""

import logging
import os
import shutil
import subprocess
import sys
import uuid

from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    read_bytes,
    resolve_path,
    resolve_paths,
    run_tool,
)
from app.errors import DomainError, InvalidRequest
from app.tasks.pdf.rasterise import rasterise_pdf_to_images

logger = logging.getLogger(__name__)


def _convert_docx_or_pptx_to_pdf(file_path: str, output_dir: str) -> str:
    """
    Converts a document (DOCX/PPTX) to PDF using LibreOffice headless mode.
    Returns the path to the generated PDF.
    """
    soffice_cmd = None
    if sys.platform == "win32":
        paths = [
            r"C:\Program Files\LibreOffice\program\soffice.exe",
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ]
        for p in paths:
            if os.path.exists(p):
                soffice_cmd = p
                break

    if not soffice_cmd:
        for cmd in ["soffice", "libreoffice"]:
            if shutil.which(cmd):
                soffice_cmd = cmd
                break

    if not soffice_cmd:
        raise Exception("LibreOffice soffice command not found. Cannot perform document conversion.")

    cmd = [soffice_cmd, "--headless", "--convert-to", "pdf", "--outdir", output_dir, file_path]
    logger.info(f"Running LibreOffice conversion command: {' '.join(cmd)}")
    try:
        run_tool(cmd, timeout=SUBPROCESS_TIMEOUT)
    except subprocess.TimeoutExpired:
        logger.error("LibreOffice conversion timed out after %s seconds", SUBPROCESS_TIMEOUT)
        raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
    except subprocess.CalledProcessError:
        # A package that passes the marker gate can still be unconvertible (a hand-built or
        # truncated zip). That is a property of the upload, so it answers 400 with copy a
        # user can act on, not a request-id-less 500.
        raise InvalidRequest(
            "This document could not be converted. The file may be corrupt or use "
            "unsupported features."
        )

    base_name = os.path.splitext(os.path.basename(file_path))[0]
    generated_pdf = os.path.join(output_dir, f"{base_name}.pdf")
    if not os.path.exists(generated_pdf):
        raise InvalidRequest(
            "This document could not be converted. The file may be corrupt or use "
            "unsupported features."
        )

    return generated_pdf


def merge_docx_task(file_paths: list[str], original_filename: str = None) -> tuple[bytes, str]:
    """Combine Word documents into one file and return the bytes."""
    logger.info(f"Starting DOCX merge task for files: {file_paths}")

    from docx import Document

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"merged_{uuid.uuid4()}.docx"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)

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

        data = read_bytes(output_path)
        download_name = output_name("merged", original_filename, extension=".docx")
        return data, download_name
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
        for fp in resolved_paths:
            if fp and os.path.exists(fp):
                try:
                    os.remove(fp)
                except Exception:
                    pass
        if os.path.exists(output_path):
            try:
                os.remove(output_path)
            except Exception:
                pass


def docx_to_images_task(
    file_path: str, img_format: str, dpi: int, original_filename: str = None, pages: str = "all"
) -> tuple[bytes, str]:
    """Convert DOCX to PDF first, rasterize pages, return single image or ZIP bytes."""
    logger.info(f"Starting DOCX to image task. Format: {img_format}, DPI: {dpi}, Pages: {pages}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    tmp_dir = ensure_tmp_dir()
    pdf_path = None

    try:
        pdf_path = _convert_docx_or_pptx_to_pdf(file_path, tmp_dir)
        return rasterise_pdf_to_images(
            pdf_path,
            img_format,
            dpi,
            tmp_dir=tmp_dir,
            pages=pages,
            original_filename=original_filename,
            budget_unit="pages",
            single_prefix="image",
            archive_prefix="images",
            entry_prefix="page",
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"DOCX to Image conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, pdf_path)


def pptx_to_pdf_task(file_path: str, original_filename: str = None) -> tuple[bytes, str]:
    """Convert a PPTX to PDF and return the bytes."""
    logger.info(f"Starting PPTX to PDF task for {file_path}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    tmp_dir = ensure_tmp_dir()

    output_filename = f"converted_{uuid.uuid4()}.pdf"
    output_path = os.path.join(tmp_dir, output_filename)

    try:
        generated_pdf = _convert_docx_or_pptx_to_pdf(file_path, tmp_dir)
        shutil.move(generated_pdf, output_path)

        data = read_bytes(output_path)
        download_name = output_name("converted", original_filename, extension=".pdf")
        return data, download_name
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PPTX to PDF conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, output_path)


def pptx_to_images_task(
    file_path: str, img_format: str, dpi: int, original_filename: str = None, pages: str = "all"
) -> tuple[bytes, str]:
    """Convert PPTX to PDF first, rasterize slides, return single image or ZIP bytes."""
    logger.info(f"Starting PPTX to images task for {file_path}. Pages: {pages}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    tmp_dir = ensure_tmp_dir()
    pdf_path = None

    try:
        pdf_path = _convert_docx_or_pptx_to_pdf(file_path, tmp_dir)
        return rasterise_pdf_to_images(
            pdf_path,
            img_format,
            dpi,
            tmp_dir=tmp_dir,
            pages=pages,
            original_filename=original_filename,
            budget_unit="slides",
            single_prefix="slide",
            archive_prefix="slides",
            entry_prefix="slide",
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PPTX to images conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, pdf_path)


def merge_pptx_task(file_paths: list[str], original_filename: str = None) -> tuple[bytes, str]:
    """Combine PowerPoint files into one deck and return the bytes."""
    logger.info(f"Starting PPTX merge task for files: {file_paths}")

    from pptx import Presentation

    import copy

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"merged_{uuid.uuid4()}.pptx"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)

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

        data = read_bytes(output_path)
        download_name = output_name("merged", original_filename, extension=".pptx")
        return data, download_name
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PPTX merge task failed: {e}")
        raise InvalidRequest(
            "One of these presentations could not be opened. It may be corrupt."
        ) from e
    finally:
        for fp in resolved_paths:
            if fp and os.path.exists(fp):
                try:
                    os.remove(fp)
                except Exception:
                    pass
        if os.path.exists(output_path):
            try:
                os.remove(output_path)
            except Exception:
                pass
