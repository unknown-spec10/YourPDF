"""Upload validation: allowed types, plus the per-tool shape checks.

Size caps and the render budget live in :mod:`app.limits`, because they are also enforced from
inside tasks where importing FastAPI would be wrong. Extension allowlists stay here: they are
per-endpoint validation, called only from routers.
"""

import os
import zipfile

from fastapi import UploadFile
from PIL import Image

from app.errors import InvalidRequest
from app.limits import MAX_IMAGE_DIMENSION, UploadTooLarge, validate_file_size, validate_total_size

__all__ = [
    "MAX_IMAGE_DIMENSION",
    "validate_extension",
    "validate_image_file",
    "validate_image_content",
    "validate_office_content",
    "validate_dimension",
    "validate_opacity",
    "validate_choice",
    "validate_file_size",
    "validate_pdf_magic",
    "validate_pdf_pair",
    "validate_pdf_upload",
    "validate_dpi",
    "UploadTooLarge",
]

IMAGE_CONTENT_DETAIL = "This image could not be read — upload a valid PNG, JPG, JPEG or WEBP file."

IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp")

# Rasterising cost grows with the square of DPI: one A4 page at 2400 DPI is ~1 GB of pixels,
# which is a one-request OOM. The UI offers 100-300, so anything outside that is not a user.
MIN_DPI = 72
MAX_DPI = 300


def validate_dpi(dpi: int) -> int:
    """Clamp-validate the render resolution. Rejects rather than silently clamping, so a caller
    that asks for 1200 learns the limit instead of getting a different file than it requested."""
    if not (MIN_DPI <= dpi <= MAX_DPI):
        raise InvalidRequest(f"Resolution must be between {MIN_DPI} and {MAX_DPI} DPI.")
    return dpi


def validate_extension(filename: str, allowed_extensions, detail: str) -> str:
    """Case-insensitive extension check. Returns the lowered extension.

    Raises ``InvalidRequest`` so ``main.py`` maps it with every other domain refusal and the
    caller-provided ``detail`` stays byte-identical.
    """
    ext = os.path.splitext(filename.lower())[1]
    if ext not in allowed_extensions:
        raise InvalidRequest(detail)
    return ext


def validate_pdf_magic(file: UploadFile) -> None:
    """Reject a file that merely has a .pdf extension.

    The PDF header may be preceded by up to 1024 bytes of junk, which is legal enough for most
    readers, so search the first KiB rather than requiring it at offset zero. Always restore the
    read position: every caller then hands the same file to ``save_upload_file``.
    """
    stream = file.file
    try:
        head = stream.read(1024)
    finally:
        stream.seek(0)

    if b"%PDF-" not in head:
        raise InvalidRequest("This file is not a valid PDF.")


def validate_pdf_upload(
    file: UploadFile,
    *,
    max_size_mb: int | None = None,
    detail: str = "Only PDF files are supported.",
) -> None:
    """The complete upload gate for a PDF endpoint: size, extension, then magic bytes.

    Every PDF route needs all three; when each router wrote them out by hand one endpoint
    silently lost the magic check. Call this instead of the three primitives.
    """
    validate_file_size(file, max_size_mb)
    if os.path.splitext((file.filename or "").lower())[1] != ".pdf":
        raise InvalidRequest(detail)
    validate_pdf_magic(file)


def validate_pdf_pair(file_a: UploadFile, file_b: UploadFile) -> None:
    """Two-PDF endpoints (compare) need the aggregate cap *before* the per-file gates.

    The aggregate check reads sizes only, so running it first keeps the 30 MB refusal ahead of
    any extension/magic message for a request that is refused either way.
    """
    validate_total_size([file_a, file_b])
    validate_pdf_upload(file_a)
    validate_pdf_upload(file_b)


def validate_image_file(file: UploadFile) -> None:
    # Size is enforced by the shared limit; the type check is what makes it an image upload.
    validate_file_size(file)

    ext = os.path.splitext((file.filename or "").lower())[1]
    if ext not in [".jpg", ".jpeg", ".png", ".webp"]:
        raise InvalidRequest("Only JPG, JPEG, PNG, and WEBP image files are supported.")


def validate_image_content(file: UploadFile, *, allow_svg: bool = False) -> None:
    """Decode the upload once at the gate so a bad image cannot reach a task as a 500.

    Pillow is already a parent-side dependency (image_tasks imports it at module level), so
    decoding here does not cross the worker boundary. ``verify()`` only reads headers; a
    truncated payload can still fail later, so ``load()`` is used to decode the whole image.
    The dimension cap also stops a decompression bomb before the full allocation happens.
    """
    name = (file.filename or "").lower()
    if allow_svg and name.endswith(".svg"):
        file.file.seek(0)
        head = file.file.read(4096).lower()
        file.file.seek(0)
        if b"<svg" not in head:
            raise InvalidRequest(IMAGE_CONTENT_DETAIL)
        return
    try:
        file.file.seek(0)
        with Image.open(file.file) as image:
            width, height = image.size
            if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION:
                raise InvalidRequest(
                    f"Image dimensions must be at most {MAX_IMAGE_DIMENSION} pixels on each side."
                )
            image.load()
    except InvalidRequest:
        raise
    except Exception:
        raise InvalidRequest(IMAGE_CONTENT_DETAIL)
    finally:
        file.file.seek(0)


def validate_office_content(file: UploadFile, kind: str) -> None:
    """Reject a file that merely has a .docx/.pptx extension before a native tool sees it.

    A plain-text file named ``.docx`` either crashes ``python-docx`` (merge) or is rendered as
    text by LibreOffice and returned as a plausible-looking PDF (single-file conversion).
    Requiring the package marker plus its main part gives one deterministic 400 for both.
    """
    detail = f"This file is not a valid {kind.upper()} document."
    try:
        file.file.seek(0)
        if not zipfile.is_zipfile(file.file):
            raise InvalidRequest(detail)
        file.file.seek(0)
        with zipfile.ZipFile(file.file) as archive:
            main_part = "word/document.xml" if kind == "docx" else "ppt/presentation.xml"
            if "[Content_Types].xml" not in archive.namelist() or main_part not in archive.namelist():
                raise InvalidRequest(detail)
            if archive.testzip() is not None:
                raise InvalidRequest(detail)
    except InvalidRequest:
        raise
    except Exception:
        raise InvalidRequest(detail)
    finally:
        file.file.seek(0)


def validate_dimension(value: int | None, name: str, minimum: int = 1, maximum: int = MAX_IMAGE_DIMENSION) -> None:
    if value is not None and not (minimum <= value <= maximum):
        raise InvalidRequest(f"{name} must be between {minimum} and {maximum}.")


def validate_opacity(value: float, name: str = "opacity") -> None:
    if not (0.0 <= value <= 1.0):
        raise InvalidRequest(f"{name} must be between 0 and 1.")


def validate_choice(value: str, allowed, detail: str) -> None:
    if value not in allowed:
        raise InvalidRequest(detail)
