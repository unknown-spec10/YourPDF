"""Synchronous office processing functions (in-request, no queue)."""

from collections.abc import Callable
import logging
import math
import os
import shutil
import subprocess
import sys
import time
import uuid
import zipfile
from typing import Any

from pdf2image import convert_from_path
from pdf2image.exceptions import PDFInfoNotInstalledError, PDFPopplerTimeoutError
from pypdf import PdfReader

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
from app.limits import validate_pdf_page_pixels, validate_render_budget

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


def _render_selected_pages(
    pdf_path: str,
    dpi: int,
    pages: str | None,
    unit: str,
    *,
    on_page: Callable[[int, Any, int], None] | None = None,
    chunk_size: int = 10,
):
    """Rasterise the requested pages of an already-converted document.

    The selection is applied to the *converted* PDF because a DOCX/PPTX has no page count until
    LibreOffice lays it out — which is also why the render budget can only be checked here. When
    a range is given, only those pages are rendered at all, so a 400-page deck with a 10-page
    selection costs 10 pages of memory instead of being refused outright.

    All selected pages are validated against the per-page pixel budget before Poppler runs,
    and rendering is chunked with a bounded deadline so memory and execution time stay capped.
    """
    from app.tasks.pdf.pages_spec import _parse_watermark_pages

    try:
        reader = PdfReader(pdf_path)
        total = len(reader.pages)
    except Exception:
        raise InvalidRequest(
            "This document could not be converted. The file may be corrupt or use "
            "unsupported features."
        )

    spec = (pages or "all").strip()
    if not spec or spec.lower() == "all":
        selected = list(range(total))
    else:
        selected = _parse_watermark_pages(spec, total)

    validate_render_budget(len(selected), unit)
    for idx in dict.fromkeys(selected):
        validate_pdf_page_pixels(reader.pages[idx], dpi, page_number=idx + 1)

    runs: list[list[int]] = []
    for idx in selected:
        if runs and idx == runs[-1][-1] + 1:
            runs[-1].append(idx)
        else:
            runs.append([idx])

    deadline = time.monotonic() + SUBPROCESS_TIMEOUT
    total_selected = len(selected)
    images: list[Any] = []
    numbers: list[int] = []

    try:
        for run in runs:
            for start in range(0, len(run), chunk_size):
                chunk = run[start : start + chunk_size]
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    logger.error(
                        "Office rasterization timed out after %s seconds", SUBPROCESS_TIMEOUT
                    )
                    raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
                chunk_timeout = min(SUBPROCESS_TIMEOUT, max(1, int(math.ceil(remaining))))
                try:
                    part = convert_from_path(
                        pdf_path,
                        dpi=dpi,
                        first_page=chunk[0] + 1,
                        last_page=chunk[-1] + 1,
                        timeout=chunk_timeout,
                    )
                except PDFPopplerTimeoutError:
                    logger.error(
                        "Poppler rasterization timed out after %s seconds", chunk_timeout
                    )
                    raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
                except PDFInfoNotInstalledError:
                    raise

                for offset, img in enumerate(part):
                    page_index = chunk[0] + offset
                    if page_index not in chunk:
                        img.close()
                        continue
                    page_no = page_index + 1
                    numbers.append(page_no)
                    if on_page is not None:
                        try:
                            on_page(page_no, img, total_selected)
                        finally:
                            img.close()
                    else:
                        images.append(img)
                del part
    except Exception:
        for img in images:
            try:
                img.close()
            except Exception:
                pass
        raise

    return images, numbers


def _render_office_pdf_to_output(
    pdf_path: str,
    img_format: str,
    dpi: int,
    pages: str | None,
    *,
    unit: str,
    single_prefix: str,
    multi_prefix: str,
    entry_prefix: str,
    tmp_dir: str,
    original_filename: str | None,
) -> tuple[str, str]:
    """Render selected pages into a single image or ZIP, closing each Pillow image after save."""
    output_path = ""
    download_name = ""
    zipf: zipfile.ZipFile | None = None
    entry_index = 0

    def _write_page(page_no: int, img: Any, total_selected: int) -> None:
        nonlocal output_path, download_name, zipf, entry_index
        if total_selected == 1:
            output_filename = f"{single_prefix}_{uuid.uuid4()}.{img_format.lower()}"
            output_path = os.path.join(tmp_dir, output_filename)
            img.save(output_path, format=img_format.upper())
            download_name = output_name(
                single_prefix, original_filename, extension=f".{img_format.lower()}"
            )
        else:
            if zipf is None:
                output_filename = f"{multi_prefix}_{uuid.uuid4()}.zip"
                output_path = os.path.join(tmp_dir, output_filename)
                zipf = zipfile.ZipFile(output_path, "w")
                download_name = output_name(
                    multi_prefix, original_filename, extension=".zip"
                )
            img_name = f"{entry_prefix}_{page_no}.{img_format.lower()}"
            temp_img_path = os.path.join(
                tmp_dir, f"tmpimg_{uuid.uuid4()}_{entry_index}.{img_format.lower()}"
            )
            entry_index += 1
            try:
                img.save(temp_img_path, format=img_format.upper())
                zipf.write(temp_img_path, img_name)
            finally:
                if os.path.exists(temp_img_path):
                    os.remove(temp_img_path)

    try:
        _render_selected_pages(pdf_path, dpi, pages, unit, on_page=_write_page)
    except Exception:
        if zipf is not None:
            zipf.close()
            zipf = None
        cleanup_paths(output_path)
        raise
    finally:
        if zipf is not None:
            zipf.close()

    if not output_path:
        # Zero rendered pages (e.g. an empty selection reaching here) must answer
        # 400, not ("", "") leaking into a downstream read of an empty path.
        raise InvalidRequest("No pages were selected to convert to images.")
    return output_path, download_name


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
    output_path = ""

    try:
        pdf_path = _convert_docx_or_pptx_to_pdf(file_path, tmp_dir)
        output_path, download_name = _render_office_pdf_to_output(
            pdf_path,
            img_format,
            dpi,
            pages,
            unit="pages",
            single_prefix="image",
            multi_prefix="images",
            entry_prefix="page",
            tmp_dir=tmp_dir,
            original_filename=original_filename,
        )

        data = read_bytes(output_path)
        return data, download_name
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"DOCX to Image conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, pdf_path, output_path)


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
    output_path = ""

    try:
        pdf_path = _convert_docx_or_pptx_to_pdf(file_path, tmp_dir)
        output_path, download_name = _render_office_pdf_to_output(
            pdf_path,
            img_format,
            dpi,
            pages,
            unit="slides",
            single_prefix="slide",
            multi_prefix="slides",
            entry_prefix="slide",
            tmp_dir=tmp_dir,
            original_filename=original_filename,
        )

        data = read_bytes(output_path)
        return data, download_name
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PPTX to images conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path, pdf_path, output_path)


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
