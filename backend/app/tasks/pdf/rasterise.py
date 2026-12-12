"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. The router streams those bytes back
through ``file_response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import logging
import math
import os
import time
import uuid
import zipfile

import img2pdf
from app.errors import DomainError, InvalidRequest
from pdf2image import convert_from_path
from pdf2image.exceptions import PDFInfoNotInstalledError, PDFPopplerTimeoutError
from pypdf import PdfReader

from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    cleanup_paths,
    ensure_tmp_dir,
    read_bytes,
    resolve_path,
    resolve_paths,
    write_bytes,
)

from app.limits import validate_pdf_page_pixels, validate_render_budget
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import _parse_watermark_pages
from app.tasks.common import output_filename as output_name
logger = logging.getLogger(__name__)




DEFAULT_RASTER_CHUNK_SIZE = 10


def rasterise_pdf_to_images(
    pdf_path: str,
    img_format: str,
    dpi: int,
    *,
    tmp_dir: str,
    pages: str | None = "all",
    original_filename: str | None = None,
    budget_unit: str = "pages",
    single_prefix: str = "image",
    archive_prefix: str = "images",
    entry_prefix: str = "page",
    chunk_size: int = DEFAULT_RASTER_CHUNK_SIZE,
) -> tuple[bytes, str]:
    """Rasterize selected pages of a PDF in bounded chunks; return single image or ZIP bytes.

    Shared by PDF, DOCX, and PPTX image export tasks so all three enforce the render
    budget before invoking Poppler, batch contiguous page runs into ``chunk_size``
    ``convert_from_path`` calls, stream images into the ZIP archive, and close every
    PIL ``Image`` immediately after saving it.
    """
    if pages is None:
        pages = "all"

    output_path = ""
    try:
        try:
            reader = PdfReader(pdf_path)
            total_pages = len(reader.pages)
        except Exception:
            # A truncated/malformed upload used to surface as an unhandled PdfReadError
            # (500); /pdf-info answers the same bytes with a 400, so this route matches it.
            raise InvalidRequest(
                "This file could not be read as a PDF. It may be corrupt or password-protected."
            )

        target_indices = _parse_watermark_pages(pages, total_pages)
        is_all = isinstance(pages, str) and pages.strip().lower() == "all"

        # Budget the *selection*, not the document: rendering pages 1-2 of a 500-page file is
        # fine, rendering all 500 is what exhausts an instance and the browser's download.
        selected = list(range(total_pages)) if is_all else target_indices
        validate_render_budget(len(selected), budget_unit)
        for idx in dict.fromkeys(selected):
            validate_pdf_page_pixels(reader.pages[idx], dpi, page_number=idx + 1)

        # Render in small chunks and write each page into the output as it arrives. Holding
        # every rendered page (a 300 DPI A4 page is ~26 MB in RGB) plus the finished ZIP was
        # how 100 pages at 300 DPI reached multi-GB peaks; chunking keeps the peak at one
        # chunk and keeps the same bytes on disk.
        # Contiguous runs of the selection: a chunk must never render pages the user did
        # not select (a sparse '1, 100' would otherwise rasterise 100 pages and mislabel them).
        runs: list[list[int]] = []
        for idx in selected:
            if runs and idx == runs[-1][-1] + 1:
                runs[-1].append(idx)
            else:
                runs.append([idx])

        ext = img_format.lower()
        fmt = img_format.upper()
        deadline = time.monotonic() + SUBPROCESS_TIMEOUT
        single = len(selected) == 1
        if single:
            output_filename = f"{single_prefix}_{uuid.uuid4()}.{ext}"
            output_path = os.path.join(tmp_dir, output_filename)
        else:
            output_filename = f"{archive_prefix}_{uuid.uuid4()}.zip"
            output_path = os.path.join(tmp_dir, output_filename)
            zipf = zipfile.ZipFile(output_path, "w")
        try:
            for run in runs:
                for start in range(0, len(run), chunk_size):
                    chunk = run[start : start + chunk_size]
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        logger.error(
                            "PDF rasterization timed out after %s seconds", SUBPROCESS_TIMEOUT
                        )
                        raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
                    chunk_timeout = min(SUBPROCESS_TIMEOUT, max(1, int(math.ceil(remaining))))
                    try:
                        imgs = convert_from_path(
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
                    except Exception:
                        # Poppler refuses malformed bytes that pypdf accepted (a truncated
                        # xref, a broken page tree): that is the upload's fault, so 400.
                        raise InvalidRequest(
                            "This PDF could not be rendered. It may be corrupt or "
                            "password-protected."
                        )
                    chunk_set = set(chunk)
                    try:
                        for offset, img in enumerate(imgs):
                            page_index = chunk[0] + offset
                            try:
                                if page_index not in chunk_set:
                                    continue
                                if single:
                                    img.save(output_path, format=fmt)
                                else:
                                    img_name = f"{entry_prefix}_{page_index + 1}.{ext}"
                                    temp_img_path = os.path.join(
                                        tmp_dir, f"tmpimg_{uuid.uuid4()}_{page_index}.{ext}"
                                    )
                                    try:
                                        img.save(temp_img_path, format=fmt)
                                        zipf.write(temp_img_path, img_name)
                                    finally:
                                        if os.path.exists(temp_img_path):
                                            os.remove(temp_img_path)
                            finally:
                                img.close()
                    except Exception:
                        for rem in imgs[offset + 1 :]:
                            rem.close()
                        raise
                    finally:
                        del imgs
        finally:
            if not single:
                zipf.close()

        if single and not os.path.exists(output_path):
            # Poppler returned no image for the one selected page: answer 400, not a
            # downstream read of a path that was never written.
            raise InvalidRequest("No pages were selected to convert to images.")

        download_name = output_name(
            single_prefix if single else archive_prefix,
            original_filename,
            extension=f".{ext}" if single else ".zip",
        )

        data = read_bytes(output_path)
        return data, download_name
    finally:
        cleanup_paths(output_path)


def pdf_to_images_task(
    file_path: str, img_format: str, dpi: int, original_filename: str | None = None, pages: str = "all"
) -> tuple[bytes, str]:
    """Rasterize PDF pages; single page returns an image, otherwise a ZIP.

    ``pages`` uses the shared ``'all'`` / ``'1-3, 5'`` spec (same parser as
    watermark/sign). Only the selected pages are rendered. A single rendered
    image returns as a direct image (like the historic single-page case);
    multiple rendered images return as a ZIP.
    """
    logger.info(f"Starting PDF to Image task. Format: {img_format}, DPI: {dpi}, Pages: {pages}")

    file_path = resolve_path(file_path)

    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File not found: {file_path}")

    require_pypdf_unlocked(file_path, "Unlock this PDF before converting it to images.")

    tmp_dir = ensure_tmp_dir()

    try:
        return rasterise_pdf_to_images(
            file_path,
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
        logger.error(f"PDF to Image conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)

def images_to_pdf_task(file_paths: list[str], original_filename: str | None = None) -> tuple[bytes, str]:
    """Compile images into a single PDF and return the bytes."""
    logger.info(f"Starting Images to PDF task for files: {file_paths}")

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"compiled_{uuid.uuid4()}.pdf"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)

    try:
        valid_paths = [fp for fp in resolved_paths if os.path.exists(fp)]
        if not valid_paths:
            raise Exception("No valid image files exist to compile.")

        pdf_bytes = img2pdf.convert(valid_paths, rotation=img2pdf.Rotation.ifvalid)
        write_bytes(output_path, pdf_bytes)

        download_name = output_name(
            "compiled", original_filename, extension=".pdf"
        )
        return pdf_bytes, download_name
    except Exception as e:
        logger.error(f"Images to PDF task failed: {e}")
        raise e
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
