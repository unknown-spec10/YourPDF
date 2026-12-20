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
import zlib

import img2pdf
from pdf2image import convert_from_path
from pdf2image.exceptions import PDFInfoNotInstalledError, PDFPopplerTimeoutError
from PIL import Image, ImageOps
from pypdf import PdfReader

from app.errors import DomainError, InvalidRequest
from app.image_formats import register_image_formats
from app.limits import MAX_IMAGE_DIMENSION, validate_pdf_page_pixels, validate_render_budget
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
    resolve_paths,
)
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.pages_spec import _parse_watermark_pages

register_image_formats()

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
    quality: int = 85,
    reader: PdfReader | None = None,
) -> FileArtifact:
    """Rasterize selected pages of a PDF in bounded chunks; return single image or ZIP artifact.

    Shared by PDF, DOCX, and PPTX image export tasks so all three enforce the render
    budget before invoking Poppler, batch contiguous page runs into ``chunk_size``
    ``convert_from_path`` calls, stream images into the ZIP archive, and close every
    PIL ``Image`` immediately after saving it.
    """
    if pages is None:
        pages = "all"

    output_path = ""
    keep_output = False
    try:
        try:
            active_reader = reader if reader is not None else PdfReader(pdf_path)
            total_pages = len(active_reader.pages)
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
            validate_pdf_page_pixels(active_reader.pages[idx], dpi, page_number=idx + 1)
        # Release the parsed PDF object graph before Poppler rasterization begins.
        active_reader = None
        reader = None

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

        raw_ext = img_format.strip().lower()
        ext = "jpg" if raw_ext in {"jpg", "jpeg"} else raw_ext
        fmt = "JPEG" if ext == "jpg" else ext.upper()
        save_kwargs: dict[str, object] = {}
        if fmt == "JPEG":
            save_kwargs = {"quality": quality, "optimize": True}
        elif fmt == "WEBP":
            save_kwargs = {"quality": quality}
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
                                    img.save(output_path, format=fmt, **save_kwargs)
                                else:
                                    img_name = f"{entry_prefix}_{page_index + 1}.{ext}"
                                    temp_img_path = os.path.join(
                                        tmp_dir, f"tmpimg_{uuid.uuid4()}_{page_index}.{ext}"
                                    )
                                    try:
                                        img.save(temp_img_path, format=fmt, **save_kwargs)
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

        keep_output = True
        return FileArtifact(path=output_path, download_name=download_name)
    finally:
        if not keep_output:
            cleanup_paths(output_path)


def pdf_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    original_filename: str | None = None,
    pages: str = "all",
    quality: int = 85,
) -> FileArtifact:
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
            quality=quality,
            reader=require_pypdf_unlocked(
                file_path, "Unlock this PDF before converting it to images."
            ),
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PDF to Image conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)


_PAGE_SIZES_MM: dict[str, tuple[float, float]] = {
    "a4": (210.0, 297.0),
    "letter": (215.9, 279.4),
}

_MARGIN_MM: dict[str, float] = {
    "none": 0.0,
    "small": 10.0,
    "large": 20.0,
}

_DIRECT_IMG2PDF_FORMATS = frozenset({"JPEG", "PNG"})
_DIRECT_IMG2PDF_MODES = frozenset({"RGB", "L"})
_ALPHA_MODES = frozenset({"RGBA", "LA", "PA"})


def _build_images_to_pdf_layout(page_size: str, orientation: str, margin: str):
    """Build an ``img2pdf`` layout function for the requested page box, orientation, and margin."""
    size_norm = page_size.strip().lower()
    if size_norm != "fit" and size_norm not in _PAGE_SIZES_MM:
        raise InvalidRequest("Invalid page size. Choose fit, a4, or letter.")

    orient_norm = orientation.strip().lower()
    if orient_norm not in {"auto", "portrait", "landscape"}:
        raise InvalidRequest("Invalid orientation. Choose auto, portrait, or landscape.")

    margin_norm = margin.strip().lower()
    if margin_norm not in _MARGIN_MM:
        raise InvalidRequest("Invalid margin. Choose none, small, or large.")

    pagesize: tuple[float, float] | None = None
    auto_orient = False
    if size_norm != "fit":
        width_mm, height_mm = _PAGE_SIZES_MM[size_norm]
        if orient_norm == "landscape":
            width_mm, height_mm = height_mm, width_mm
        elif orient_norm == "auto":
            auto_orient = True
        pagesize = (img2pdf.mm_to_pt(width_mm), img2pdf.mm_to_pt(height_mm))

    margin_mm = _MARGIN_MM[margin_norm]
    border = (img2pdf.mm_to_pt(margin_mm), img2pdf.mm_to_pt(margin_mm)) if margin_mm > 0 else None

    return img2pdf.get_layout_fun(pagesize=pagesize, border=border, auto_orient=auto_orient)


_UNREADABLE_IMAGE_DETAIL = "This image could not be read. It may be corrupt or truncated."
_JPEG_EOI_MARKER = b"\xff\xd9"
_PNG_IEND_CHUNK = b"\x00\x00\x00\x00IEND\xaeB`\x82"
_TRAILER_TAIL_BYTES = 64
_IMG2PDF_READ_ERRORS = (
    img2pdf.ImageOpenError,
    img2pdf.AlphaChannelError,
    img2pdf.ExifOrientationError,
    img2pdf.JpegColorspaceError,
    img2pdf.NegativeDimensionError,
    img2pdf.UnsupportedColorspaceError,
    Image.UnidentifiedImageError,
    Image.DecompressionBombError,
    OSError,
    SyntaxError,
    ValueError,
    EOFError,
    zlib.error,
)
_IMAGE_DECODE_ERRORS = (
    Image.UnidentifiedImageError,
    Image.DecompressionBombError,
    OSError,
    SyntaxError,
    EOFError,
    zlib.error,
)


def _has_valid_passthrough_trailer(path: str, img_format: str) -> bool:
    """Verify O(1) end-of-stream trailer markers for pass-through JPEG and PNG files.

    ``img2pdf.convert`` embeds opaque JPEGs directly without decoding pixels, so a truncated
    JPEG that passed header-only upload validation would otherwise produce a corrupt PDF.
    Checking the JPEG EOI marker (``0xFFD9``) or PNG ``IEND`` chunk catches truncation in O(1)
    I/O without decoding pixels.
    """
    try:
        size = os.path.getsize(path)
        if size <= 0:
            return False
        with open(path, "rb") as fh:
            fh.seek(max(0, size - _TRAILER_TAIL_BYTES))
            tail = fh.read(_TRAILER_TAIL_BYTES).rstrip(b"\x00")
    except OSError:
        return False

    if img_format == "JPEG":
        return tail.endswith(_JPEG_EOI_MARKER)
    if img_format == "PNG":
        return tail.endswith(_PNG_IEND_CHUNK)
    return True


VALID_IMAGE_ROTATIONS = frozenset({0, 90, 180, 270})
_ROTATED_JPEG_QUALITY = 92
_CLOCKWISE_ROTATION_TRANSPOSE = {
    90: Image.Transpose.ROTATE_270,
    180: Image.Transpose.ROTATE_180,
    270: Image.Transpose.ROTATE_90,
}


def validate_image_rotation(rotation: object) -> int:
    if (
        isinstance(rotation, bool)
        or not isinstance(rotation, int)
        or rotation not in VALID_IMAGE_ROTATIONS
    ):
        raise InvalidRequest(
            "Invalid rotation angle. Each rotation must be 0, 90, 180, or 270 degrees."
        )
    return rotation


def _prepare_image_for_img2pdf(path: str, tmp_dir: str, rotation: int = 0) -> tuple[str, bool]:
    """Return ``(ready_path, was_normalized)`` for ``img2pdf.convert``.

    Opaque RGB or grayscale JPEG and PNG files with ``rotation == 0`` are passed straight through
    without decoding or re-encoding after verifying their end-of-stream trailer marker. Rotated
    opaque RGB or grayscale JPEGs are transposed via Pillow and re-encoded as high-quality JPEG
    (``quality=92``) so ``img2pdf`` embeds compact ``DCTDecode`` streams. Other supported raster
    formats (WebP, BMP, TIFF, GIF, HEIC, AVIF), animated images, images with alpha transparency,
    and rotated non-JPEG images are normalized as lossless PNG with ``MAX_IMAGE_DIMENSION``
    enforced before and after transpose.
    """
    rotation = validate_image_rotation(rotation)
    norm_path: str | None = None
    try:
        with Image.open(path) as img:
            width, height = img.size
            if width <= 0 or height <= 0:
                raise InvalidRequest(_UNREADABLE_IMAGE_DETAIL)
            if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION:
                raise InvalidRequest(
                    f"Image dimensions must be at most {MAX_IMAGE_DIMENSION} pixels on each side."
                )

            # Decode the primary frame up front (the upload gate is header-only):
            # truncated/corrupt payloads fail here as 400, including on the
            # direct-embed passthrough path below, where img2pdf never decodes.
            img.load()

            is_animated = getattr(img, "is_animated", False)
            has_transparency = img.mode in _ALPHA_MODES or "transparency" in img.info
            icc_profile = img.info.get("icc_profile")
            if (
                rotation == 0
                and img.format in _DIRECT_IMG2PDF_FORMATS
                and img.mode in _DIRECT_IMG2PDF_MODES
                and not has_transparency
                and not is_animated
            ):
                if not _has_valid_passthrough_trailer(path, img.format):
                    raise InvalidRequest(_UNREADABLE_IMAGE_DETAIL)
                return path, False

            reencode_as_jpeg = (
                rotation != 0
                and img.format == "JPEG"
                and img.mode in _DIRECT_IMG2PDF_MODES
                and not has_transparency
                and not is_animated
            )

            if getattr(img, "n_frames", 1) > 1:
                img.seek(0)

            working: Image.Image = img
            owned: list[Image.Image] = []
            try:
                if not is_animated:
                    transposed = ImageOps.exif_transpose(working)
                    if transposed is not working:
                        owned.append(transposed)
                        working = transposed

                if rotation != 0:
                    rotated = working.transpose(_CLOCKWISE_ROTATION_TRANSPOSE[rotation])
                    owned.append(rotated)
                    working = rotated

                if working.width > MAX_IMAGE_DIMENSION or working.height > MAX_IMAGE_DIMENSION:
                    raise InvalidRequest(
                        f"Image dimensions must be at most {MAX_IMAGE_DIMENSION} pixels on each side."
                    )

                if working.mode in _ALPHA_MODES or (
                    working.mode == "P" and "transparency" in working.info
                ):
                    rgba = working.convert("RGBA")
                    owned.append(rgba)
                    background = Image.new("RGB", rgba.size, (255, 255, 255))
                    owned.append(background)
                    background.paste(rgba, mask=rgba.getchannel("A"))
                    working = background
                elif working.mode not in _DIRECT_IMG2PDF_MODES:
                    converted = working.convert("RGB")
                    owned.append(converted)
                    working = converted

                if reencode_as_jpeg:
                    norm_path = os.path.join(tmp_dir, f"norm_{uuid.uuid4()}.jpg")
                    jpeg_options: dict[str, object] = {
                        "quality": _ROTATED_JPEG_QUALITY,
                    }
                    if icc_profile:
                        jpeg_options["icc_profile"] = icc_profile
                    working.save(norm_path, format="JPEG", **jpeg_options)
                else:
                    norm_path = os.path.join(tmp_dir, f"norm_{uuid.uuid4()}.png")
                    working.save(norm_path, format="PNG")
                return norm_path, True
            finally:
                for extra in owned:
                    extra.close()
    except DomainError:
        raise
    except Exception as exc:
        # Decode failures are the upload's fault (400) wherever they surface —
        # including lazily during convert/save after a partial normalized file
        # exists. Anything else is a server error and propagates unchanged.
        if isinstance(exc, _IMAGE_DECODE_ERRORS):
            if norm_path is not None:
                cleanup_paths(norm_path)
            raise InvalidRequest(_UNREADABLE_IMAGE_DETAIL) from exc
        raise


def images_to_pdf_task(
    file_paths: list[str],
    original_filename: str | None = None,
    *,
    page_size: str = "fit",
    orientation: str = "auto",
    margin: str = "none",
    rotations: list[int] | None = None,
) -> FileArtifact:
    """Compile images into a single PDF and return a file-backed artifact."""
    logger.info(
        "Starting Images to PDF task for %d file(s) (page_size=%s, orientation=%s, margin=%s)",
        len(file_paths),
        page_size,
        orientation,
        margin,
    )

    resolved_paths = resolve_paths(file_paths)
    normalized_paths: list[str] = []

    output_filename = f"compiled_{uuid.uuid4()}.pdf"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)
    keep_output = False

    try:
        if rotations is None:
            effective_rotations = [0] * len(resolved_paths)
        else:
            if len(rotations) != len(resolved_paths):
                raise InvalidRequest(
                    f"Rotations length ({len(rotations)}) must match the number of uploaded files ({len(resolved_paths)})."
                )
            effective_rotations = [validate_image_rotation(angle) for angle in rotations]

        layout_fun = _build_images_to_pdf_layout(page_size, orientation, margin)

        valid_items = [
            (fp, rot) for fp, rot in zip(resolved_paths, effective_rotations) if os.path.exists(fp)
        ]
        if not valid_items:
            raise InvalidRequest("No valid image files exist to compile.")

        prepared_paths: list[str] = []
        for fp, rot in valid_items:
            ready_path, was_normalized = _prepare_image_for_img2pdf(fp, tmp_dir, rotation=rot)
            if was_normalized:
                normalized_paths.append(ready_path)
            prepared_paths.append(ready_path)

        with open(output_path, "wb") as out_fh:
            try:
                img2pdf.convert(
                    prepared_paths,
                    layout_fun=layout_fun,
                    rotation=img2pdf.Rotation.ifvalid,
                    outputstream=out_fh,
                )
            except _IMG2PDF_READ_ERRORS as exc:
                # Multi-file archives fail on the first unreadable page, wherever the
                # output stream position is — still the upload's fault, so 400 always.
                raise InvalidRequest(_UNREADABLE_IMAGE_DETAIL) from exc

        download_name = output_name("compiled", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(path=output_path, download_name=download_name)
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"Images to PDF task failed: {e}")
        raise e
    finally:
        cleanup_paths(*resolved_paths, *normalized_paths)
        if not keep_output:
            cleanup_paths(output_path)
