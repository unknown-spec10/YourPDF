"""Upload validation: allowed types, plus the per-tool shape checks.

Size caps and the render budget live in :mod:`app.limits`, because they are also enforced from
inside tasks where importing FastAPI would be wrong. Extension allowlists stay here: they are
per-endpoint validation, called only from routers.
"""

import os

from fastapi import UploadFile

from app.errors import InvalidRequest
from app.limits import UploadTooLarge, validate_file_size, validate_total_size

__all__ = [
    "validate_extension",
    "validate_image_file",
    "validate_file_size",
    "validate_pdf_magic",
    "validate_pdf_pair",
    "validate_pdf_upload",
    "validate_dpi",
    "UploadTooLarge",
]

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

    ext = os.path.splitext(file.filename.lower())[1]
    if ext not in [".jpg", ".jpeg", ".png", ".webp"]:
        raise InvalidRequest("Only JPG, JPEG, PNG, and WEBP image files are supported.")
