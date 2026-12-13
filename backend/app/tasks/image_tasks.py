"""Synchronous image processing functions (in-request, no queue)."""

import base64
import io
import logging
import os
import sys
import uuid
from dataclasses import dataclass, field
from typing import ClassVar

from PIL import Image, ImageDraw, ImageFont, ImageOps

from app.errors import DomainError, InvalidRequest
from app.limits import MAX_IMAGE_DIMENSION
from app.notices import IMAGE_ALREADY_OPTIMIZED, IMAGE_ALREADY_SMALLER
from app.tasks.artifacts import ArtifactResultMixin
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
    write_text,
)

logger = logging.getLogger(__name__)

# PNG has no quality knob, so the presets map to a palette size. Below the medium cut-off the
# image is reduced to an indexed palette (still lossless PNG encoding, genuinely fewer colours);
# at or above it the original pixels are kept and only the encoder is asked to work harder.
_PNG_PALETTE_CUTOFF = 80
# Modes Pillow can reduce to a palette. LA/PA have no direct palette path, so they are widened
# to RGBA first; anything else (I;16, F, …) keeps its pixels and only gets PNG optimisation.
_PNG_PALETTE_MODES = {"P", "PA", "RGB", "RGBA", "L", "LA"}


def _apply_exif_orientation(img: Image.Image) -> Image.Image:
    """Bake EXIF orientation into the pixels before re-encoding.

    Pillow opens phone photos in their stored pixel order and leaves the tag in ``info``; our
    saves do not copy EXIF metadata back, so without this the download appears rotated relative
    to the preview (the browser honours the tag). Animated images are left alone: transposing
    would only move the current frame.
    """
    if getattr(img, "is_animated", False):
        return img
    return ImageOps.exif_transpose(img)


@dataclass(frozen=True)
class ImageCompressResult(ArtifactResultMixin):
    """Compressed file artifact plus the size facts the router reports back."""

    _require_payload: ClassVar[bool] = True

    download_name: str
    original_size: int
    output_size: int
    notice_code: str | None = None
    already_optimized: bool = False
    artifact: FileArtifact | None = None
    _data: bytes | None = field(default=None, repr=False)

    def __init__(
        self,
        *,
        download_name: str,
        original_size: int,
        output_size: int,
        notice_code: str | None = None,
        already_optimized: bool = False,
        artifact: FileArtifact | None = None,
        data: bytes | None = None,
    ) -> None:
        object.__setattr__(self, "download_name", download_name)
        object.__setattr__(self, "original_size", original_size)
        object.__setattr__(self, "output_size", output_size)
        object.__setattr__(self, "notice_code", notice_code)
        object.__setattr__(self, "already_optimized", already_optimized)
        object.__setattr__(self, "artifact", artifact)
        object.__setattr__(self, "_data", data)


def compress_image_task(
    file_path: str, quality: int, original_filename: str | None = None
) -> ImageCompressResult:
    """Compress an image (JPEG, PNG, WEBP), never returning a larger file than the input.

    Re-encoding is not guaranteed to shrink: a PNG that is already palette-optimised grows when
    it is expanded to RGBA, and a JPEG re-encoded above its source quality grows as well. When
    the encoder cannot beat the upload, the original bytes are returned with
    ``IMAGE_ALREADY_OPTIMIZED`` so the UI never claims a compression that did not happen.
    """
    logger.info(f"Starting image compression task for {file_path} with quality={quality}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    if ext not in [".jpg", ".jpeg", ".png", ".webp"]:
        raise ValueError(f"Unsupported image format: {ext}")

    original_size = os.path.getsize(file_path)
    download_name = output_name("compressed", original_filename, extension=ext)
    output_filename = f"compressed_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        with Image.open(file_path) as img:
            if ext in [".jpg", ".jpeg"] and img.mode == "RGB":
                # Decode oversized phone photos at a reduced DCT scale instead of allocating the
                # full raster. No-op for images already inside the working size.
                img.draft("RGB", (MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION))
            img = _apply_exif_orientation(img)
            if max(img.size) > MAX_IMAGE_DIMENSION and not getattr(img, "is_animated", False):
                # The router admits larger photos for this tool only; clamp the output to the
                # normal working size so the result is genuinely smaller.
                img.thumbnail((MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION), Image.Resampling.LANCZOS)
            if ext in [".jpg", ".jpeg"]:
                if img.mode not in ("RGB", "L", "CMYK"):
                    img = img.convert("RGB")
                img.save(output_path, "JPEG", quality=quality, optimize=True)
            elif ext == ".webp":
                save_options = {"quality": quality, "optimize": True}
                if getattr(img, "is_animated", False):
                    # Without save_all Pillow writes only the first frame and the animation is
                    # silently lost — a much worse outcome than a slightly larger file.
                    save_options["save_all"] = True
                img.save(output_path, "WEBP", **save_options)
            elif ext == ".png":
                if (
                    quality < _PNG_PALETTE_CUTOFF
                    and img.mode in _PNG_PALETTE_MODES
                    and not getattr(img, "is_animated", False)
                ):
                    # Keep the quantised image in P mode. Converting it back to RGBA stores
                    # four bytes per pixel and can make the "compressed" file several times
                    # larger than the upload.
                    palette_source = img.convert("RGBA") if img.mode in ("LA", "PA") else img
                    try:
                        img = palette_source.quantize(colors=128 if quality < 50 else 256)
                    except ValueError:
                        # A mode Pillow cannot palette-reduce: keep the pixels rather than
                        # failing the request; PNG optimisation still applies.
                        logger.warning("PNG palette reduction skipped for mode %s", img.mode)
                img.save(output_path, "PNG", optimize=True)

        compressed_size = os.path.getsize(output_path)
        if compressed_size >= original_size:
            logger.info(
                "Image compression made no size improvement (%s -> %s bytes); returning original.",
                original_size,
                compressed_size,
            )
            os.replace(file_path, output_path)
            keep_output = True
            return ImageCompressResult(
                artifact=FileArtifact(
                    path=output_path,
                    download_name=download_name,
                    cleanup_paths=(output_path,),
                ),
                download_name=download_name,
                original_size=original_size,
                output_size=original_size,
                notice_code=IMAGE_ALREADY_OPTIMIZED,
                already_optimized=True,
            )

        keep_output = True
        return ImageCompressResult(
            artifact=FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
            ),
            download_name=download_name,
            original_size=original_size,
            output_size=compressed_size,
        )
    except Exception as e:
        logger.error(f"Image compression failed: {e}")
        # The gate skips its full decode above MAX_GATE_DECODE_PIXELS, so a truncated or
        # lying header can first fail here. That is the upload's fault: answer 400 while
        # nothing has been written, and keep genuine infra errors (a failed save) as 500s.
        if not os.path.exists(output_path):
            raise InvalidRequest(
                status_code=400,
                detail="This image could not be read. It may be corrupt or truncated.",
            ) from e
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


@dataclass(frozen=True)
class ImageResizeResult(ArtifactResultMixin):
    """Resized file artifact plus an optional advisory notice code."""

    _require_payload: ClassVar[bool] = True

    artifact: FileArtifact | None = None
    notice_code: str | None = None
    _data: bytes | None = field(default=None, repr=False)


def resize_image_task(
    file_path: str,
    width: int | None = None,
    height: int | None = None,
    percentage: int | None = None,
    maintain_aspect: bool = True,
    do_not_enlarge: bool = False,
    original_filename: str | None = None,
) -> ImageResizeResult:
    """Resize an image by width/height pixels or percentage; return an ImageResizeResult."""
    logger.info(f"Starting image resize task for {file_path}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    output_filename = f"resized_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)
    download_name = output_name("resized", original_filename, extension=ext)

    keep_output = False
    skip_resize = False
    try:
        with Image.open(file_path) as img:
            img = _apply_exif_orientation(img)
            orig_w, orig_h = img.size

            if percentage is not None:
                new_w = int(orig_w * (percentage / 100.0))
                new_h = int(orig_h * (percentage / 100.0))
            else:
                if width and height:
                    if maintain_aspect:
                        ratio = min(width / orig_w, height / orig_h)
                        new_w = int(orig_w * ratio)
                        new_h = int(orig_h * ratio)
                    else:
                        new_w = width
                        new_h = height
                elif width:
                    new_w = width
                    new_h = int(orig_h * (width / orig_w))
                elif height:
                    new_h = height
                    new_w = int(orig_w * (height / orig_h))
                else:
                    new_w, new_h = orig_w, orig_h

            # The guard covers percentage mode too: percentage > 100 grows both axes, so it
            # skips (and notices) instead of silently ignoring do_not_enlarge.
            if do_not_enlarge:
                if percentage is not None or maintain_aspect or not (width and height):
                    if new_w >= orig_w and new_h >= orig_h:
                        skip_resize = True
                else:
                    new_w = min(new_w, orig_w)
                    new_h = min(new_h, orig_h)
                    if new_w == orig_w and new_h == orig_h:
                        skip_resize = True

            if not skip_resize:
                if not (1 <= new_w <= MAX_IMAGE_DIMENSION and 1 <= new_h <= MAX_IMAGE_DIMENSION):
                    raise InvalidRequest(
                        f"Resized dimensions must be between 1 and {MAX_IMAGE_DIMENSION} pixels on each side."
                    )

                resized_img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
                resized_img.save(output_path, save_all=True if ext == ".gif" else False)

        if skip_resize:
            logger.info(
                "Image is already within target dimensions (%sx%s); returning original.",
                orig_w,
                orig_h,
            )
            os.replace(file_path, output_path)
            keep_output = True
            return ImageResizeResult(
                artifact=FileArtifact(
                    path=output_path,
                    download_name=download_name,
                    cleanup_paths=(output_path,),
                ),
                notice_code=IMAGE_ALREADY_SMALLER,
            )

        keep_output = True
        return ImageResizeResult(
            artifact=FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
            ),
        )
    except Exception as e:
        logger.error(f"Image resize failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


def crop_image_task(
    file_path: str, x: int, y: int, width: int, height: int, original_filename: str | None = None
) -> FileArtifact:
    """Crop an image to a bounding box and return a FileArtifact."""
    logger.info(f"Starting image crop task for {file_path} at x={x}, y={y}, w={width}, h={height}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    output_filename = f"cropped_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        with Image.open(file_path) as img:
            # Transpose first: the crop rectangle arrives orientation-relative. Since
            # image-orientation: from-image became the browser default, naturalWidth/
            # naturalHeight report the *oriented* dimensions, so the box the user drew on a
            # rotated phone photo only lines up with the pixels after the same transpose.
            img = _apply_exif_orientation(img)
            orig_w, orig_h = img.size

            if x < 0 or y < 0 or x + width > orig_w or y + height > orig_h:
                raise InvalidRequest(
                    f"Crop rectangle must fit inside the {orig_w} x {orig_h} image."
                )

            box = (x, y, x + width, y + height)
            cropped_img = img.crop(box)
            cropped_img.save(output_path)

        download_name = output_name("cropped", original_filename, extension=ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image crop failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


def convert_image_task(
    file_path: str,
    target_format: str,
    original_filename: str | None = None,
    render_width: int | None = None,
) -> FileArtifact:
    """Convert an image to the target format and return a FileArtifact."""
    logger.info(f"Starting image conversion task for {file_path} to format {target_format}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    target_format = target_format.lower()
    valid_formats = {
        "jpg": "jpeg",
        "jpeg": "jpeg",
        "png": "png",
        "webp": "webp",
        "bmp": "bmp",
        "tiff": "tiff",
        "svg": "svg",
    }

    if target_format not in valid_formats:
        raise ValueError(f"Unsupported target format: {target_format}")

    out_ext = f".{target_format}"
    if out_ext == ".jpeg":
        out_ext = ".jpg"

    input_ext = os.path.splitext(file_path)[1].lower()
    output_dir = os.path.dirname(file_path)

    # SVG target: pass-through for SVG inputs, PNG-in-SVG wrapper otherwise.
    if target_format == "svg":
        output_path = os.path.join(output_dir, f"converted_{uuid.uuid4()}{out_ext}")
        keep_output = False
        try:
            if input_ext == ".svg":
                os.replace(file_path, output_path)
            else:
                with Image.open(file_path) as img:
                    img = _apply_exif_orientation(img)
                    if img.mode in ("RGBA", "LA", "PA"):
                        img = img.convert("RGBA")
                    elif img.mode == "P":
                        img = img.convert("RGBA" if "transparency" in img.info else "RGB")
                    elif img.mode != "RGB":
                        img = img.convert("RGB")
                    w, h = img.size
                    buf = io.BytesIO()
                    img.save(buf, "PNG")
                    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
                    svg_text = (
                        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
                        f'viewBox="0 0 {w} {h}">'
                        f'<image width="{w}" height="{h}" href="data:image/png;base64,{b64}"/>'
                        f"</svg>"
                    )
                    write_text(output_path, svg_text)
            download_name = output_name("converted", original_filename, extension=out_ext)
            keep_output = True
            return FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
            )
        except Exception as e:
            logger.error(f"Image conversion failed: {e}")
            raise e
        finally:
            cleanup_paths(file_path)
            if not keep_output:
                cleanup_paths(output_path)

    pillow_format = valid_formats[target_format]

    output_filename = f"converted_{uuid.uuid4()}{out_ext}"
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        if input_ext == ".svg":
            with open(file_path, encoding="utf-8", errors="ignore") as f:
                svg_text = f.read()
            try:
                import resvg_py

                # Render at explicit, budget-checked dimensions. With no render_width resvg
                # uses the SVG's declared intrinsic size, which the upload controls: a tiny
                # file declaring width="120000" was a single-request OOM. The height follows
                # the aspect ratio, so an extreme intrinsic aspect can still produce a
                # skyscraper even under a small render_width — both sides are capped.
                from app.svg_size import svg_intrinsic_size, svg_render_dimensions

                intrinsic = svg_intrinsic_size(svg_text)
                render_dims = svg_render_dimensions(intrinsic, render_width)
                if render_dims is None:
                    raise InvalidRequest(
                        status_code=400,
                        detail="SVG could not be rendered. Check that the file is a valid SVG.",
                    )
                render_w, render_h = render_dims
                if render_w > MAX_IMAGE_DIMENSION or render_h > MAX_IMAGE_DIMENSION:
                    raise InvalidRequest(
                        status_code=400,
                        detail=(
                            f"This SVG would render at {render_w} x {render_h} pixels, over the "
                            f"{MAX_IMAGE_DIMENSION}-pixel per-side limit. Use a smaller custom "
                            "render width or a smaller SVG."
                        ),
                    )
                png_bytes = resvg_py.svg_to_bytes(
                    svg_string=svg_text, width=render_w, height=render_h
                )
            except DomainError:
                raise
            except InvalidRequest:
                raise
            except Exception:
                raise InvalidRequest(
                    status_code=400,
                    detail="SVG could not be rendered. Check that the file is a valid SVG.",
                )
            with Image.open(io.BytesIO(png_bytes)) as img:
                if pillow_format == "jpeg" and img.mode in ("RGBA", "LA"):
                    img = img.convert("RGB")
                elif img.mode == "P" and pillow_format not in ("png", "gif"):
                    img = img.convert("RGBA" if "transparency" in img.info else "RGB")

                img.save(output_path, pillow_format.upper())
        else:
            with Image.open(file_path) as img:
                img = _apply_exif_orientation(img)
                if pillow_format == "jpeg" and img.mode in ("RGBA", "LA"):
                    img = img.convert("RGB")
                elif img.mode == "P" and pillow_format not in ("png", "gif"):
                    img = img.convert("RGBA" if "transparency" in img.info else "RGB")

                img.save(output_path, pillow_format.upper())

        download_name = output_name("converted", original_filename, extension=out_ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


def rotate_image_task(
    file_path: str, angle: int, original_filename: str | None = None
) -> FileArtifact:
    """Rotate an image by 90/180/270 degrees and return a FileArtifact."""
    logger.info(f"Starting image rotation task for {file_path} with angle={angle}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    output_filename = f"rotated_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        with Image.open(file_path) as img:
            img = _apply_exif_orientation(img)
            if angle == 90:
                rotated_img = img.transpose(Image.Transpose.ROTATE_270)
            elif angle == 180:
                rotated_img = img.transpose(Image.Transpose.ROTATE_180)
            elif angle == 270:
                rotated_img = img.transpose(Image.Transpose.ROTATE_90)
            else:
                rotated_img = img.rotate(-angle, expand=True)

            rotated_img.save(output_path)

        download_name = output_name("rotated", original_filename, extension=ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image rotation failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


def watermark_image_task(
    file_path: str,
    text: str,
    color: str = "gray",
    opacity: float = 0.3,
    position: str = "center",
    original_filename: str | None = None,
) -> FileArtifact:
    """Overlay a text watermark on an image and return a FileArtifact."""
    logger.info("Starting image watermark task for %s with %d-character text", file_path, len(text))

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    output_filename = f"watermarked_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        with Image.open(file_path) as img:
            img = _apply_exif_orientation(img)
            watermark_layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
            draw = ImageDraw.Draw(watermark_layer)

            colors_map = {
                "red": (255, 0, 0),
                "green": (0, 255, 0),
                "blue": (0, 0, 255),
                "gray": (128, 128, 128),
                "black": (0, 0, 0),
                "white": (255, 255, 255),
            }
            base_color = colors_map.get(color.lower(), (128, 128, 128))
            rgba_color = base_color + (int(opacity * 255),)

            font_size = max(16, int(img.size[0] / 20))

            try:
                font = ImageFont.load_default()
                if sys.platform == "win32":
                    font = ImageFont.truetype("arial.ttf", font_size)
                else:
                    font = ImageFont.truetype("LiberationSans-Regular.ttf", font_size)
            except OSError:
                font = ImageFont.load_default()

            w, h = img.size

            bbox = draw.textbbox((0, 0), text, font=font)
            text_w = bbox[2] - bbox[0]
            text_h = bbox[3] - bbox[1]

            if position == "center":
                draw.text(((w - text_w) / 2, (h - text_h) / 2), text, font=font, fill=rgba_color)
            elif position == "top-left":
                draw.text((20, 20), text, font=font, fill=rgba_color)
            elif position == "top-right":
                draw.text((w - text_w - 20, 20), text, font=font, fill=rgba_color)
            elif position == "bottom-left":
                draw.text((20, h - text_h - 20), text, font=font, fill=rgba_color)
            elif position == "bottom-right":
                draw.text((w - text_w - 20, h - text_h - 20), text, font=font, fill=rgba_color)
            elif position == "tile":
                step_x = max(100, int(text_w * 1.5))
                step_y = max(100, int(text_h * 2.0))
                for x_pos in range(0, w, step_x):
                    for y_pos in range(0, h, step_y):
                        draw.text((x_pos, y_pos), text, font=font, fill=rgba_color)

            orig_rgba = img.convert("RGBA")
            watermarked_img = Image.alpha_composite(orig_rgba, watermark_layer)

            if ext in [".jpg", ".jpeg"]:
                watermarked_img.convert("RGB").save(output_path, "JPEG")
            else:
                watermarked_img.save(output_path)

        download_name = output_name("watermarked", original_filename, extension=ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image watermark failed: {e}")
        raise e
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)
