"""Image route handlers (synchronous in-request processing)."""

from fastapi import APIRouter, File, Form, HTTPException, UploadFile

from app.http_io import file_response
from app.notices import headers as notice_headers
from app.tasks import (
    compress_image_task,
    convert_image_task,
    crop_image_task,
    resize_image_task,
    rotate_image_task,
    watermark_image_task,
)
from app.uploads import save_uploaded_image
from app.validation import (
    MAX_COMPRESS_IMAGE_DIMENSION,
    MAX_IMAGE_DIMENSION,
    validate_choice,
    validate_dimension,
    validate_extension,
    validate_file_size,
    validate_image_content,
    validate_image_file,
    validate_opacity,
)

router = APIRouter()


@router.post("/image/compress")
def compress_image(file: UploadFile = File(...), quality: int = Form(75)):
    validate_image_file(file)
    # Compression accepts photos above the normal working size and downscales them; every
    # other tool needs the stricter gate because its output geometry follows the input.
    validate_image_content(file, max_dimension=MAX_COMPRESS_IMAGE_DIMENSION)
    if not (1 <= quality <= 100):
        raise HTTPException(status_code=400, detail="Quality must be between 1 and 100.")
    _, relative_path = save_uploaded_image(file, "compress")
    result = compress_image_task(relative_path, quality, original_filename=file.filename)
    return file_response(
        result.output,
        result.download_name,
        headers={
            **notice_headers(result.notice_code),
            "X-Original-Bytes": str(result.original_size),
            "X-Compressed-Bytes": str(result.output_size),
        },
    )


@router.post("/image/resize")
def resize_image(
    file: UploadFile = File(...),
    width: int = Form(None),
    height: int = Form(None),
    percentage: int = Form(None),
    maintain_aspect: bool = Form(True),
    do_not_enlarge: bool = Form(False),
):
    validate_image_file(file)
    validate_image_content(file)
    if percentage is None and width is None and height is None:
        raise HTTPException(
            status_code=400, detail="Must specify either width, height, or percentage."
        )
    validate_dimension(width, "Width")
    validate_dimension(height, "Height")
    # Percentage is bounded at the router; the resulting pixel dimensions are bounded in the
    # task, where the source size is known.
    validate_dimension(percentage, "Percentage", maximum=1000)
    _, relative_path = save_uploaded_image(file, "resize")
    result = resize_image_task(
        relative_path,
        width,
        height,
        percentage,
        maintain_aspect,
        do_not_enlarge=do_not_enlarge,
        original_filename=file.filename,
    )
    return file_response(
        result.output,
        headers=notice_headers(result.notice_code),
    )


@router.post("/image/crop")
def crop_image(
    file: UploadFile = File(...),
    x: int = Form(...),
    y: int = Form(...),
    width: int = Form(...),
    height: int = Form(...),
):
    validate_image_file(file)
    validate_image_content(file)
    validate_dimension(x, "x", minimum=0)
    validate_dimension(y, "y", minimum=0)
    validate_dimension(width, "Width")
    validate_dimension(height, "Height")
    _, relative_path = save_uploaded_image(file, "crop")
    return file_response(
        crop_image_task(relative_path, x, y, width, height, original_filename=file.filename)
    )


@router.post("/image/convert")
def convert_image(
    file: UploadFile = File(...),
    target_format: str = Form(...),
    render_width: int | None = Form(None),
):
    validate_file_size(file)
    validate_extension(
        file.filename,
        (".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tiff", ".tif", ".gif", ".svg"),
        "Only JPG, JPEG, PNG, WEBP, BMP, TIFF, TIF, GIF, and SVG image files are supported.",
    )
    validate_image_content(file, allow_svg=True)
    if render_width is not None and not (64 <= render_width <= MAX_IMAGE_DIMENSION):
        raise HTTPException(
            status_code=400, detail="Invalid render_width. Must be between 64 and 8000 pixels."
        )
    target_format = target_format.lower()
    if target_format not in ["jpg", "jpeg", "png", "webp", "bmp", "tiff", "svg"]:
        raise HTTPException(
            status_code=400,
            detail="Invalid target format. Supported: JPG, JPEG, PNG, WEBP, BMP, TIFF, SVG.",
        )
    _, relative_path = save_uploaded_image(file, "convert")
    return file_response(
        convert_image_task(
            relative_path, target_format, original_filename=file.filename, render_width=render_width
        )
    )


@router.post("/image/rotate")
def rotate_image(file: UploadFile = File(...), angle: int = Form(...)):
    validate_image_file(file)
    validate_image_content(file)
    if angle not in [90, 180, 270]:
        raise HTTPException(
            status_code=400, detail="Invalid rotation angle. Must be 90, 180, or 270."
        )
    _, relative_path = save_uploaded_image(file, "rotate")
    return file_response(rotate_image_task(relative_path, angle, original_filename=file.filename))


@router.post("/image/watermark")
def watermark_image(
    file: UploadFile = File(...),
    text: str = Form(...),
    color: str = Form("gray"),
    opacity: float = Form(0.3),
    position: str = Form("center"),
):
    validate_image_file(file)
    validate_image_content(file)
    if not text:
        raise HTTPException(status_code=400, detail="Watermark text cannot be empty.")
    validate_opacity(opacity)
    validate_choice(
        color.lower(),
        {"red", "green", "blue", "gray", "black", "white"},
        "Invalid color. Choose red, green, blue, gray, black or white.",
    )
    validate_choice(
        position,
        {"center", "top-left", "top-right", "bottom-left", "bottom-right", "tile"},
        "Invalid position specification.",
    )
    _, relative_path = save_uploaded_image(file, "watermark")
    return file_response(
        watermark_image_task(
            relative_path, text, color, opacity, position, original_filename=file.filename
        )
    )
