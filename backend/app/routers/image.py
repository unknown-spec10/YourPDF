"""Image route handlers (synchronous in-request processing)."""

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse

from app.errors import InvalidRequest
from app.http_io import file_response
from app.limits import (
    MAX_GATE_DECODE_PIXELS,
    TARGET_KB_MAX,
    TARGET_KB_MIN,
    validate_total_size,
)
from app.notices import headers as notice_headers
from app.tasks import (
    compress_image_task,
    convert_image_task,
    crop_image_task,
    inspect_image_metadata_task,
    preview_image_task,
    resize_image_task,
    resolve_background_color,
    resolve_image_watermark_color,
    rotate_image_task,
    scrub_image_metadata_task,
    validate_image_watermark_font,
    validate_rotate_options,
    watermark_image_task,
)
from app.tasks.watermark_spec import WATERMARK_POSITIONS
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


COMPRESS_IMAGE_EXTENSIONS = (
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".heic",
    ".heif",
    ".avif",
    ".gif",
)


@router.post("/image/compress")
def compress_image(
    file: UploadFile = File(...),
    quality: int = Form(75),
    target_kb: int | None = Form(None),
    strip_metadata: bool = Form(True),
):
    validate_file_size(file)
    validate_extension(
        file.filename or "",
        COMPRESS_IMAGE_EXTENSIONS,
        "Only JPG, JPEG, PNG, WEBP, HEIC, HEIF, AVIF, and GIF image files are supported.",
    )
    # Compression accepts photos above the normal working size and downscales them; every
    # other tool needs the stricter gate because its output geometry follows the input.
    validate_image_content(file, max_dimension=MAX_COMPRESS_IMAGE_DIMENSION)
    if not (1 <= quality <= 100):
        raise HTTPException(status_code=400, detail="Quality must be between 1 and 100.")
    if target_kb is not None and not (TARGET_KB_MIN <= target_kb <= TARGET_KB_MAX):
        raise InvalidRequest(
            f"Target size must be between {TARGET_KB_MIN} KB and {TARGET_KB_MAX} KB."
        )
    _, relative_path = save_uploaded_image(file, "compress")
    result = compress_image_task(
        relative_path,
        quality,
        original_filename=file.filename,
        target_kb=target_kb,
        strip_metadata=strip_metadata,
    )
    headers = {
        **notice_headers(result.notice_code),
        "X-Original-Bytes": str(result.original_size),
        "X-Compressed-Bytes": str(result.output_size),
        "X-Metadata-Stripped": "true" if result.metadata_stripped else "false",
        "X-Metadata-Present": "true" if result.metadata_present else "false",
    }
    if result.target_bytes is not None:
        headers.update(
            {
                "X-Target-Bytes": str(result.target_bytes),
                "X-Target-Reached": "true" if result.target_reached else "false",
            }
        )
    return file_response(
        result.output,
        result.download_name,
        headers=headers,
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


CONVERT_IMAGE_EXTENSIONS = (
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".bmp",
    ".tiff",
    ".tif",
    ".gif",
    ".svg",
    ".heic",
    ".heif",
    ".avif",
)


@router.post("/image/convert")
def convert_image(
    file: UploadFile = File(...),
    target_format: str = Form(...),
    render_width: int | None = Form(None),
    quality: int | None = Form(None),
    background_color: str = Form("#ffffff"),
    strip_metadata: bool = Form(True),
):
    validate_file_size(file)
    validate_extension(
        file.filename,
        CONVERT_IMAGE_EXTENSIONS,
        "Only JPG, JPEG, PNG, WEBP, HEIC, HEIF, AVIF, BMP, TIFF, TIF, GIF, and SVG image files are supported.",
    )
    validate_image_content(file, allow_svg=True)
    if render_width is not None and not (64 <= render_width <= MAX_IMAGE_DIMENSION):
        raise HTTPException(
            status_code=400, detail="Invalid render_width. Must be between 64 and 8000 pixels."
        )
    if quality is not None and not (1 <= quality <= 100):
        raise HTTPException(status_code=400, detail="Quality must be between 1 and 100.")
    resolve_background_color(background_color)
    target_format = target_format.lower()
    if target_format not in [
        "jpg",
        "jpeg",
        "png",
        "webp",
        "avif",
        "bmp",
        "tiff",
        "gif",
        "ico",
        "svg",
    ]:
        raise HTTPException(
            status_code=400,
            detail="Invalid target format. Supported: JPG, JPEG, PNG, WEBP, AVIF, BMP, TIFF, GIF, ICO, SVG.",
        )
    _, relative_path = save_uploaded_image(file, "convert")
    result = convert_image_task(
        relative_path,
        target_format,
        original_filename=file.filename,
        render_width=render_width,
        quality=quality,
        background_color=background_color,
        strip_metadata=strip_metadata,
    )
    metadata_stripped = bool(result.metadata.get("metadata_stripped", False))
    metadata_present = bool(result.metadata.get("metadata_present", False))
    return file_response(
        result,
        headers={
            "X-Metadata-Stripped": "true" if metadata_stripped else "false",
            "X-Metadata-Present": "true" if metadata_present else "false",
        },
    )


@router.post("/image/rotate")
def rotate_image(
    file: UploadFile = File(...),
    angle: int = Form(0),
    flip_horizontal: bool = Form(False),
    flip_vertical: bool = Form(False),
    background_color: str | None = Form(None),
):
    validate_image_file(file)
    validate_image_content(file)
    normalized_bg = validate_rotate_options(angle, flip_horizontal, flip_vertical, background_color)
    _, relative_path = save_uploaded_image(file, "rotate")
    return file_response(
        rotate_image_task(
            relative_path,
            angle,
            original_filename=file.filename,
            flip_horizontal=flip_horizontal,
            flip_vertical=flip_vertical,
            background_color=normalized_bg,
        )
    )


@router.post("/image/watermark")
def watermark_image(
    file: UploadFile = File(...),
    text: str | None = Form(None),
    image: UploadFile | None = File(None),
    color: str = Form("gray"),
    opacity: float = Form(0.3),
    rotation: int = Form(0),
    font_size: int = Form(48),
    font_name: str = Form("Helvetica-Bold"),
    image_scale: float = Form(0.25),
    position: str = Form("center"),
    tile: bool = Form(False),
):
    """Apply a text or image watermark to an image.

    Either ``text`` or ``image`` must be provided. When both are supplied,
    ``image`` takes precedence over ``text``. Legacy callers sending
    ``position="tile"`` are mapped to ``tile=True`` and ``position="center"``.
    """
    validate_image_file(file)
    validate_image_content(file)

    clean_text = (text or "").strip()
    has_image = image is not None and bool(image.filename)
    if has_image:
        validate_file_size(image, 5)
        validate_extension(
            image.filename,
            (".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".avif"),
            "Only PNG, JPG, JPEG, WEBP, HEIC, HEIF, and AVIF watermark images are supported.",
        )
        validate_image_content(image)
        validate_total_size([file, image])
    elif not clean_text:
        raise InvalidRequest("Provide either watermark text or a watermark image.")
    elif len(clean_text) > 200:
        raise InvalidRequest("Watermark text must be at most 200 characters.")

    validate_opacity(opacity)
    if rotation < -360 or rotation > 360:
        raise InvalidRequest("Invalid rotation angle. Must be between -360 and 360 degrees.")
    if font_size < 12 or font_size > 200:
        raise InvalidRequest("Invalid font size. Must be between 12 and 200.")
    if not (0.05 <= image_scale <= 1.0):
        raise InvalidRequest("Invalid image scale. Must be between 0.05 and 1.0.")

    if not has_image:
        resolve_image_watermark_color(color)
        validate_image_watermark_font(font_name)

    if position == "tile":
        tile = True
        position = "center"
    validate_choice(
        position,
        WATERMARK_POSITIONS,
        "Invalid position specification.",
    )

    _, relative_path = save_uploaded_image(file, "watermark")
    image_relative_path = None
    if has_image:
        _, image_relative_path = save_uploaded_image(image, "watermark")

    return file_response(
        watermark_image_task(
            relative_path,
            clean_text,
            color,
            opacity,
            position,
            original_filename=file.filename,
            image_path=image_relative_path,
            rotation=rotation,
            font_size=font_size,
            font_name=font_name,
            image_scale=image_scale,
            tile=tile,
        )
    )


@router.post("/image/preview")
def preview_image(file: UploadFile = File(...)):
    """Return a bounded (<= 1600 px) browser-renderable JPEG/PNG preview for an uploaded image.

    Used by non-Safari browsers to preview HEIC/HEIF uploads in interactive tools (such as Crop
    Image and Watermark Image) and before/after comparisons without shipping WASM decoders.
    Original EXIF-oriented dimensions are reported in ``X-Original-Width`` / ``X-Original-Height``.
    """
    validate_file_size(file)
    validate_extension(
        file.filename,
        (
            ".jpg",
            ".jpeg",
            ".png",
            ".webp",
            ".heic",
            ".heif",
            ".avif",
            ".bmp",
            ".tif",
            ".tiff",
            ".gif",
        ),
        "Only PNG, JPG, JPEG, WEBP, HEIC, HEIF, AVIF, BMP, TIFF, and GIF image files are supported.",
    )
    # Preview is ambient (fired by the frontend on page load) and runs in the light lane, so
    # its decode budget is capped by total pixels, not just per-side: a solid-color
    # 12000x12000 HEIC is a few MB on the wire but ~576 MB decoded.
    validate_image_content(
        file,
        max_dimension=MAX_COMPRESS_IMAGE_DIMENSION,
        max_pixels=MAX_GATE_DECODE_PIXELS,
    )
    _, relative_path = save_uploaded_image(file, "preview")
    result = preview_image_task(relative_path, original_filename=file.filename)
    return file_response(
        result.output,
        headers={
            "X-Original-Width": str(result.original_width),
            "X-Original-Height": str(result.original_height),
        },
    )


@router.post("/image/metadata/inspect")
def inspect_image_metadata(file: UploadFile = File(...)):
    """Inspect EXIF, GPS, camera, software, XMP, IPTC, PNG text, and ICC metadata."""
    validate_image_file(file)
    validate_image_content(file)
    _, relative_path = save_uploaded_image(file, "metadata_inspect")
    result = inspect_image_metadata_task(relative_path)
    return JSONResponse(content=result.to_dict())


@router.post("/image/metadata/scrub")
def scrub_image_metadata(
    file: UploadFile = File(...),
    preserve_icc_profile: bool = Form(True),
):
    """Bake EXIF orientation, strip all metadata segments, and optionally retain ICC profile."""
    validate_image_file(file)
    validate_image_content(file)
    _, relative_path = save_uploaded_image(file, "metadata_scrub")
    result = scrub_image_metadata_task(
        relative_path,
        preserve_icc_profile=preserve_icc_profile,
        original_filename=file.filename,
    )
    return file_response(
        result.output,
        result.download_name,
        headers={"X-Metadata-Stripped": "true" if result.metadata_stripped else "false"},
    )
