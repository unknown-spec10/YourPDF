"""Synchronous image processing functions (in-request, no queue)."""

import base64
import contextlib
import io
import logging
import math
import os
import sys
import uuid
import zlib
from dataclasses import dataclass, field
from typing import ClassVar

from PIL import Image, ImageDraw, ImageFont, ImageOps

from app.errors import DomainError, InvalidRequest
from app.image_formats import register_image_formats
from app.limits import (
    MAX_ANIMATED_IMAGE_FRAMES,
    MAX_ANIMATED_IMAGE_PIXELS,
    MAX_GATE_DECODE_PIXELS,
    MAX_IMAGE_DIMENSION,
    validate_animated_image_budget,
)
from app.notices import (
    IMAGE_ALREADY_OPTIMIZED,
    IMAGE_ALREADY_SMALLER,
    IMAGE_METADATA_STRIPPED_ONLY,
    TARGET_ALREADY_MET,
    TARGET_MET_METADATA_STRIPPED,
    TARGET_NOT_REACHED,
)
from app.tasks.artifacts import ArtifactResultMixin
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
    write_text,
)
from app.tasks.image_decode import decode_bounded_rgba
from app.tasks.image_metadata import (
    _save_clean_image,
    clean_image_info,
    extract_preserved_exif_bytes,
    image_has_metadata,
)
from app.tasks.watermark_spec import (
    WATERMARK_MARGIN,
    parse_hex_rgb,
    resolve_watermark_coords,
    tile_centers,
    validate_watermark_font,
)

logger = logging.getLogger(__name__)
register_image_formats()

_HEIF_AVIF_EXTS = frozenset({".heic", ".heif", ".avif"})
_PREVIEW_MAX_SIDE = 1600
_ALPHA_MODES = frozenset({"RGBA", "LA", "PA"})

# PNG has no quality knob, so the presets map to a palette size. Below the medium cut-off the
# image is reduced to an indexed palette (still lossless PNG encoding, genuinely fewer colours);
# at or above it the original pixels are kept and only the encoder is asked to work harder.
_PNG_PALETTE_CUTOFF = 80
# Modes Pillow can reduce to a palette. LA/PA have no direct palette path, so they are widened
# to RGBA first; anything else (I;16, F, …) keeps its pixels and only gets PNG optimisation.
_PNG_PALETTE_MODES = {"P", "PA", "RGB", "RGBA", "L", "LA"}
_UNREADABLE_IMAGE_DETAIL = "This image could not be read. It may be corrupt or truncated."


_DECODE_ERROR_TYPES = (
    Image.UnidentifiedImageError,
    Image.DecompressionBombError,
    OSError,
    SyntaxError,
    EOFError,
    zlib.error,
)


def _raise_if_decode_error(
    exc: Exception,
    *,
    detail: str = _UNREADABLE_IMAGE_DETAIL,
) -> None:
    """Re-raise ``DomainError`` unchanged; map pixel-decode failures to HTTP 400.

    Because the upload gate performs header-only checks on raster images, a truncated or
    corrupt payload can first fail when the task decodes pixels — at any point, including
    lazily during ``save()`` after the output file exists. Specific decode exception types
    are the upload's fault regardless of output existence; anything else (missing font,
    disk failure, …) propagates unchanged as a server error instead of being masked as 400.
    """
    if isinstance(exc, DomainError):
        raise exc
    if isinstance(exc, _DECODE_ERROR_TYPES):
        raise InvalidRequest(status_code=400, detail=detail) from exc
    raise exc


_SINGLE_FRAME_FORMATS = frozenset({"HEIF", "HEIC", "AVIF"})


def _validate_animated_budget(img: Image.Image) -> None:
    """Enforce frame count and cumulative pixel limits for multi-frame images."""
    fmt = (getattr(img, "format", None) or "").upper()
    if fmt in _SINGLE_FRAME_FORMATS:
        return
    n_frames = int(getattr(img, "n_frames", 1) or 1)
    if n_frames > 1:
        validate_animated_image_budget(
            img.width,
            img.height,
            n_frames,
            max_frames=MAX_ANIMATED_IMAGE_FRAMES,
            max_pixels=MAX_ANIMATED_IMAGE_PIXELS,
        )


def _load_all_frames(img: Image.Image) -> None:
    """Decode every frame so truncated/corrupt payloads fail here (as 400), not downstream.

    Used before returning original bytes untouched on passthrough paths, where a
    first-frame-only decode would let corrupt later frames through. Enforces both the
    header-declared budget and a per-frame loop bound so crafted streams that under-report
    ``n_frames`` cannot loop indefinitely.
    """
    _validate_animated_budget(img)
    fmt = (getattr(img, "format", None) or "").upper()
    if fmt in _SINGLE_FRAME_FORMATS:
        img.load()
        return
    is_animated = bool(getattr(img, "is_animated", False))
    frame_count = 0
    total_pixels = 0
    while True:
        frame_count += 1
        total_pixels += img.width * img.height
        if frame_count > 1:
            validate_animated_image_budget(
                img.width,
                img.height,
                frame_count,
                total_pixels=total_pixels,
                max_frames=MAX_ANIMATED_IMAGE_FRAMES,
                max_pixels=MAX_ANIMATED_IMAGE_PIXELS,
            )
        img.load()
        if not is_animated and not getattr(img, "is_animated", False):
            return
        try:
            img.seek(img.tell() + 1)
        except EOFError:
            return


def _has_alpha(img: Image.Image) -> bool:
    return img.mode in _ALPHA_MODES or (img.mode == "P" and "transparency" in img.info)


def _select_primary_frame(img: Image.Image, ext: str) -> None:
    """For HEIC/HEIF/AVIF, decode only the primary image frame (ignore Live Photo / animation)."""
    if ext in _HEIF_AVIF_EXTS and getattr(img, "n_frames", 1) > 1:
        img.seek(0)


def _apply_exif_orientation(img: Image.Image, *, ext: str = "") -> Image.Image:
    """Bake EXIF orientation into the pixels before re-encoding.

    Pillow opens phone photos in their stored pixel order and leaves the tag in ``info``; our
    saves do not copy EXIF metadata back, so without this the download appears rotated relative
    to the preview (the browser honours the tag). Animated GIF/WebP images are left alone:
    transposing would only move the current frame. HEIC/HEIF/AVIF always decode the primary
    frame only, so EXIF orientation is always applied for them.
    """
    if ext not in _HEIF_AVIF_EXTS and getattr(img, "is_animated", False):
        return img
    return ImageOps.exif_transpose(img)


def _save_image_for_ext(
    img: Image.Image,
    output_path: str,
    ext: str,
    *,
    quality: int | None = None,
    save_all: bool = False,
    exif: bytes | None = None,
    icc_profile: bytes | None = None,
    strip_metadata: bool = True,
) -> None:
    """Save ``img`` to ``output_path`` with safe color-mode conversion for ``ext``."""
    ext_lower = ext.lower()
    if ext_lower in (".heic", ".heif"):
        out = img
        if out.mode not in ("RGB", "RGBA", "L"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        kwargs: dict = {}
        if quality is not None:
            kwargs["quality"] = quality
        if strip_metadata:
            kwargs["exif"] = None
            kwargs["xmp"] = None
        elif exif:
            kwargs["exif"] = exif
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        out.save(output_path, "HEIF", **kwargs)
    elif ext_lower == ".avif":
        out = img
        if out.mode not in ("RGB", "RGBA"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        kwargs = {}
        if quality is not None:
            kwargs["quality"] = quality
        if not strip_metadata and exif:
            kwargs["exif"] = exif
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        out.save(output_path, "AVIF", **kwargs)
    elif ext_lower in (".jpg", ".jpeg"):
        out = img if img.mode in ("RGB", "L", "CMYK") else img.convert("RGB")
        kwargs = {"optimize": True}
        if quality is not None:
            kwargs["quality"] = quality
        if not strip_metadata and exif:
            kwargs["exif"] = exif
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        out.save(output_path, "JPEG", **kwargs)
    elif ext_lower == ".gif":
        if save_all:
            _validate_animated_budget(img)
        img.save(output_path, save_all=save_all)
    else:
        img.save(output_path)


_TARGET_LOSSY_EXTS = frozenset({".jpg", ".jpeg", ".webp", ".heic", ".heif", ".avif"})
_TARGET_PALETTE_SIZES = (256, 128, 64, 32, 16)
_COMPRESS_ALLOWED_EXTS = (
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".heic",
    ".heif",
    ".avif",
    ".gif",
)


_LOSSY_OPTIMIZE_EXTS = frozenset({".jpg", ".jpeg", ".webp"})


def _prepare_lossy_image(img: Image.Image, ext: str) -> Image.Image:
    """Convert ``img`` to a color mode compatible with the target lossy encoder once."""
    if ext in (".jpg", ".jpeg"):
        return img if img.mode in ("RGB", "L", "CMYK") else img.convert("RGB")
    if ext in (".heic", ".heif"):
        if img.mode not in ("RGB", "RGBA", "L"):
            return img.convert("RGBA" if _has_alpha(img) else "RGB")
        return img
    if ext == ".avif":
        if img.mode not in ("RGB", "RGBA"):
            return img.convert("RGBA" if _has_alpha(img) else "RGB")
        return img
    return img


def _encode_lossy_bytes(
    img: Image.Image,
    ext: str,
    quality: int,
    optimize: bool = True,
    *,
    exif: bytes | None = None,
    icc_profile: bytes | None = None,
    strip_metadata: bool = True,
) -> bytes:
    """Encode a lossy image (JPEG, WEBP, HEIC/HEIF, AVIF) into memory at ``quality``."""
    buf = io.BytesIO()
    if ext in (".jpg", ".jpeg"):
        out = img if img.mode in ("RGB", "L", "CMYK") else img.convert("RGB")
        save_options: dict = {"quality": quality, "optimize": optimize}
        if not strip_metadata and exif:
            save_options["exif"] = exif
        if icc_profile:
            save_options["icc_profile"] = icc_profile
        out.save(buf, "JPEG", **save_options)
    elif ext == ".webp":
        save_options = {"quality": quality, "optimize": optimize}
        if getattr(img, "is_animated", False):
            _validate_animated_budget(img)
            img.seek(0)
            save_options["save_all"] = True
        if not strip_metadata and exif:
            save_options["exif"] = exif
        if icc_profile:
            save_options["icc_profile"] = icc_profile
        img.save(buf, "WEBP", **save_options)
    elif ext in (".heic", ".heif"):
        out = img
        if out.mode not in ("RGB", "RGBA", "L"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        save_options = {"quality": quality}
        if strip_metadata:
            save_options["exif"] = None
            save_options["xmp"] = None
        elif exif:
            save_options["exif"] = exif
        if icc_profile:
            save_options["icc_profile"] = icc_profile
        out.save(buf, "HEIF", **save_options)
    elif ext == ".avif":
        out = img
        if out.mode not in ("RGB", "RGBA"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        save_options = {"quality": quality}
        if not strip_metadata and exif:
            save_options["exif"] = exif
        if icc_profile:
            save_options["icc_profile"] = icc_profile
        out.save(buf, "AVIF", **save_options)
    return buf.getvalue()


def _encode_png_bytes(
    img: Image.Image,
    palette_colors: int | None,
    optimize: bool = True,
    *,
    exif: bytes | None = None,
    icc_profile: bytes | None = None,
    strip_metadata: bool = True,
) -> bytes:
    """Encode a PNG into memory, optionally reducing to an indexed palette."""
    buf = io.BytesIO()
    out = img
    if (
        palette_colors is not None
        and img.mode in _PNG_PALETTE_MODES
        and not getattr(img, "is_animated", False)
    ):
        palette_source = img.convert("RGBA") if img.mode in ("LA", "PA") else img
        try:
            out = palette_source.quantize(colors=palette_colors)
        except ValueError:
            logger.warning("PNG palette reduction skipped for mode %s", img.mode)
    save_options: dict = (
        {"optimize": True} if optimize else {"optimize": False, "compress_level": 1}
    )
    if not strip_metadata and exif:
        save_options["exif"] = exif
    if icc_profile:
        save_options["icc_profile"] = icc_profile
    out.save(buf, "PNG", **save_options)
    return buf.getvalue()


def _extract_gif_frames(img: Image.Image) -> tuple[list[Image.Image], dict]:
    """Read every frame and animation metadata from a GIF image.

    Raises ``InvalidRequest`` before copying anything when the frame count or summed
    frame pixels exceed the animated image budget.
    """
    _validate_animated_budget(img)
    n_frames = int(getattr(img, "n_frames", 1) or 1)
    frames: list[Image.Image] = []
    durations: list[int] = []
    default_duration = int(img.info.get("duration", 100))
    for idx in range(n_frames):
        img.seek(idx)
        frame = img.copy()
        durations.append(int(frame.info.get("duration", default_duration)))
        # Keep frames in their source mode (usually P: ~1 byte/pixel) so the 64 MP frame
        # budget stays memory-bounded; quantization converts one frame at a time.
        frames.append(frame)
    img.seek(0)
    save_meta: dict = {
        "save_all": True,
        "optimize": True,
        "duration": durations,
        "loop": img.info.get("loop", 0),
    }
    if "disposal" in img.info:
        save_meta["disposal"] = img.info["disposal"]
    return frames, save_meta


def _quantize_gif_frame(frame: Image.Image, colors: int) -> Image.Image:
    if frame.mode in ("RGB", "RGBA"):
        src = frame
    else:
        src = frame.convert("RGBA" if _has_alpha(frame) else "RGB")
    return src.quantize(colors=colors)


def _save_gif_image_bytes(img: Image.Image, *, optimize: bool = True) -> bytes:
    buf = io.BytesIO()
    if getattr(img, "is_animated", False) and getattr(img, "n_frames", 1) > 1:
        _validate_animated_budget(img)
        img.seek(0)
    img.save(buf, "GIF", save_all=True, optimize=optimize)
    return buf.getvalue()


def _save_gif_frames_bytes(
    frames: list[Image.Image],
    save_meta: dict,
    *,
    optimize: bool = True,
) -> bytes:
    buf = io.BytesIO()
    meta = {**save_meta, "optimize": optimize}
    frames[0].save(buf, "GIF", append_images=frames[1:], **meta)
    return buf.getvalue()


def _encode_gif_bytes(
    img: Image.Image,
    palette_colors: int | None,
    *,
    gif_frames: tuple[list[Image.Image], dict] | None = None,
    optimize: bool = True,
) -> bytes:
    """Encode a static or animated GIF into memory with optimization and optional quantization."""
    is_animated = getattr(img, "is_animated", False) and getattr(img, "n_frames", 1) > 1
    if is_animated:
        _validate_animated_budget(img)
        if palette_colors is None:
            return _save_gif_image_bytes(img, optimize=optimize)
        frames, save_meta = gif_frames if gif_frames is not None else _extract_gif_frames(img)
        quantized = [_quantize_gif_frame(frame, palette_colors) for frame in frames]
        return _save_gif_frames_bytes(quantized, save_meta, optimize=optimize)

    if palette_colors is None:
        return _save_gif_image_bytes(img, optimize=optimize)

    quantized_static = _quantize_gif_frame(img, palette_colors)
    return _save_gif_image_bytes(quantized_static, optimize=optimize)


def _update_optimized_candidate(
    optimized: bytes,
    best_meeting: bytes | None,
    smallest: bytes | None,
    target_bytes: int,
) -> tuple[bytes | None, bytes | None]:
    """Update ``(best_meeting, smallest)`` after a final ``optimize=True`` encode pass."""
    if best_meeting is not None:
        if len(optimized) < len(best_meeting):
            best_meeting = optimized
    else:
        if smallest is None or len(optimized) < len(smallest):
            smallest = optimized
        if len(optimized) <= target_bytes:
            best_meeting = optimized
    return best_meeting, smallest


@dataclass(frozen=True)
class ImageCompressResult(ArtifactResultMixin):
    """Compressed file artifact plus the size facts the router reports back."""

    _require_payload: ClassVar[bool] = True

    download_name: str
    original_size: int
    output_size: int
    notice_code: str | None = None
    already_optimized: bool = False
    metadata_stripped: bool = False
    metadata_present: bool = False
    target_bytes: int | None = None
    target_reached: bool | None = None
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
        metadata_stripped: bool = False,
        metadata_present: bool = False,
        target_bytes: int | None = None,
        target_reached: bool | None = None,
        artifact: FileArtifact | None = None,
        data: bytes | None = None,
    ) -> None:
        object.__setattr__(self, "download_name", download_name)
        object.__setattr__(self, "original_size", original_size)
        object.__setattr__(self, "output_size", output_size)
        object.__setattr__(self, "notice_code", notice_code)
        object.__setattr__(self, "already_optimized", already_optimized)
        object.__setattr__(self, "metadata_stripped", metadata_stripped)
        object.__setattr__(self, "metadata_present", metadata_present)
        object.__setattr__(self, "target_bytes", target_bytes)
        object.__setattr__(self, "target_reached", target_reached)
        object.__setattr__(self, "artifact", artifact)
        object.__setattr__(self, "_data", data)


def compress_image_task(
    file_path: str,
    quality: int,
    original_filename: str | None = None,
    target_kb: int | None = None,
    strip_metadata: bool = True,
) -> ImageCompressResult:
    """Compress an image (JPEG, PNG, WEBP, HEIC, AVIF, GIF), never returning a larger file.

    Re-encoding is not guaranteed to shrink: a PNG that is already palette-optimised grows when
    it is expanded to RGBA, and a JPEG re-encoded above its source quality grows as well. When
    the encoder cannot beat the upload, the original bytes are returned with
    ``IMAGE_ALREADY_OPTIMIZED`` so the UI never claims a compression that did not happen.

    When ``target_kb`` is provided, searches quality levels (for lossy formats) or palette sizes
    (for PNG/GIF) to find the highest-fidelity result at or below ``target_kb * 1024`` bytes.
    """
    logger.info(
        "Starting image compression task for %s with quality=%s target_kb=%s",
        file_path,
        quality,
        target_kb,
    )

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    if ext not in _COMPRESS_ALLOWED_EXTS:
        raise ValueError(f"Unsupported image format: {ext}")

    original_size = os.path.getsize(file_path)
    target_bytes = target_kb * 1024 if target_kb is not None else None
    download_name = output_name("compressed", original_filename, extension=ext)
    output_filename = f"compressed_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        if target_bytes is not None and original_size <= target_bytes:
            # Decode before returning so a truncated upload fails with 400 instead of 200.
            with Image.open(file_path) as verify_img:
                _select_primary_frame(verify_img, ext)
                has_meta = image_has_metadata(verify_img)
                icc_profile_early = (verify_img.info or {}).get("icc_profile")
                _load_all_frames(verify_img)
                if not strip_metadata or not has_meta or ext == ".gif":
                    if strip_metadata and has_meta and ext == ".gif":
                        # Animated/static GIF with comment metadata falls through to clean encode.
                        pass
                    else:
                        logger.info(
                            "Image already at or below target size (%s <= %s bytes); returning original.",
                            original_size,
                            target_bytes,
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
                            notice_code=TARGET_ALREADY_MET,
                            already_optimized=True,
                            metadata_stripped=False,
                            metadata_present=has_meta,
                            target_bytes=target_bytes,
                            target_reached=True,
                        )
                else:
                    # Target is already met, but strip_metadata=True and metadata is present:
                    # re-encode cleanly instead of leaking raw bytes with EXIF/GPS intact.
                    oriented = _apply_exif_orientation(verify_img, ext=ext)
                    oriented.load()
                    _save_clean_image(oriented, output_path, ext, icc_profile=icc_profile_early)
                    clean_size = os.path.getsize(output_path)
                    if clean_size <= target_bytes:
                        keep_output = True
                        return ImageCompressResult(
                            artifact=FileArtifact(
                                path=output_path,
                                download_name=download_name,
                                cleanup_paths=(output_path,),
                            ),
                            download_name=download_name,
                            original_size=original_size,
                            output_size=clean_size,
                            notice_code=TARGET_MET_METADATA_STRIPPED,
                            already_optimized=True,
                            metadata_stripped=True,
                            metadata_present=has_meta,
                            target_bytes=target_bytes,
                            target_reached=True,
                        )

        replace_with_original = False
        had_metadata = False
        smallest_clean_bytes: bytes | None = None
        target_fallback_result: ImageCompressResult | None = None

        with Image.open(file_path) as img:
            _select_primary_frame(img, ext)
            _validate_animated_budget(img)
            had_metadata = image_has_metadata(img)
            icc_profile = (img.info or {}).get("icc_profile")
            preserved_exif = None if strip_metadata else extract_preserved_exif_bytes(img)
            if ext in [".jpg", ".jpeg"] and img.mode == "RGB":
                # Decode oversized phone photos at a reduced DCT scale instead of allocating the
                # full raster. No-op for images already inside the working size.
                img.draft("RGB", (MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION))
            img = _apply_exif_orientation(img, ext=ext)
            img.load()
            is_animated_non_heif = ext not in _HEIF_AVIF_EXTS and getattr(img, "is_animated", False)
            if strip_metadata:
                if is_animated_non_heif:
                    for _meta_key in (
                        "exif",
                        "xmp",
                        "XML:com.adobe.xmp",
                        "iptc",
                        "photoshop",
                        "comment",
                        "metadata",
                    ):
                        img.info.pop(_meta_key, None)
                else:
                    img = clean_image_info(img)
            if max(img.size) > MAX_IMAGE_DIMENSION and not is_animated_non_heif:
                # The router admits larger photos for this tool only; clamp the output to the
                # normal working size so the result is genuinely smaller.
                img.thumbnail((MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION), Image.Resampling.LANCZOS)

            if target_bytes is not None:
                best_meeting: bytes | None = None
                smallest: bytes | None = None

                if ext in _TARGET_LOSSY_EXTS:
                    lossy_img = _prepare_lossy_image(img, ext)
                    best_meeting_quality: int | None = None
                    smallest_quality: int | None = None
                    lossy_meta_kwargs: dict = {}
                    if not strip_metadata or icc_profile is not None:
                        lossy_meta_kwargs = {
                            "exif": preserved_exif,
                            "icc_profile": icc_profile,
                            "strip_metadata": strip_metadata,
                        }
                    lo, hi = 1, 95
                    while lo <= hi:
                        mid = (lo + hi) // 2
                        candidate = _encode_lossy_bytes(
                            lossy_img,
                            ext,
                            mid,
                            optimize=False,
                            **lossy_meta_kwargs,
                        )
                        if smallest is None or len(candidate) < len(smallest):
                            smallest = candidate
                            smallest_quality = mid
                        if len(candidate) <= target_bytes:
                            best_meeting = candidate
                            best_meeting_quality = mid
                            lo = mid + 1
                        else:
                            hi = mid - 1
                    selected_quality = (
                        best_meeting_quality
                        if best_meeting_quality is not None
                        else smallest_quality
                    )
                    if selected_quality is not None and ext in _LOSSY_OPTIMIZE_EXTS:
                        optimized = _encode_lossy_bytes(
                            lossy_img,
                            ext,
                            selected_quality,
                            optimize=True,
                            **lossy_meta_kwargs,
                        )
                        best_meeting, smallest = _update_optimized_candidate(
                            optimized, best_meeting, smallest, target_bytes
                        )
                elif ext == ".png":
                    if img.mode in _PNG_PALETTE_MODES and not getattr(img, "is_animated", False):
                        palette_source = img.convert("RGBA") if img.mode in ("LA", "PA") else img
                        best_meeting_img: Image.Image | None = None
                        smallest_img: Image.Image | None = None
                        for colors in _TARGET_PALETTE_SIZES:
                            try:
                                quantized = palette_source.quantize(colors=colors)
                            except ValueError:
                                logger.warning(
                                    "PNG palette reduction skipped for mode %s", img.mode
                                )
                                candidate = _encode_png_bytes(
                                    img,
                                    None,
                                    optimize=True,
                                    exif=preserved_exif,
                                    icc_profile=icc_profile,
                                    strip_metadata=strip_metadata,
                                )
                                smallest = candidate
                                smallest_img = None
                                if len(candidate) <= target_bytes:
                                    best_meeting = candidate
                                    best_meeting_img = None
                                break
                            candidate = _encode_png_bytes(
                                quantized,
                                None,
                                optimize=False,
                                exif=preserved_exif,
                                icc_profile=icc_profile,
                                strip_metadata=strip_metadata,
                            )
                            if smallest is None or len(candidate) < len(smallest):
                                smallest = candidate
                                smallest_img = quantized
                            if len(candidate) <= target_bytes:
                                best_meeting = candidate
                                best_meeting_img = quantized
                                break
                        selected_img = (
                            best_meeting_img if best_meeting_img is not None else smallest_img
                        )
                        if selected_img is not None:
                            optimized = _encode_png_bytes(
                                selected_img,
                                None,
                                optimize=True,
                                exif=preserved_exif,
                                icc_profile=icc_profile,
                                strip_metadata=strip_metadata,
                            )
                            best_meeting, smallest = _update_optimized_candidate(
                                optimized, best_meeting, smallest, target_bytes
                            )
                    else:
                        candidate = _encode_png_bytes(
                            img,
                            None,
                            optimize=True,
                            exif=preserved_exif,
                            icc_profile=icc_profile,
                            strip_metadata=strip_metadata,
                        )
                        smallest = candidate
                        if len(candidate) <= target_bytes:
                            best_meeting = candidate
                elif ext == ".gif":
                    is_animated_gif = (
                        getattr(img, "is_animated", False) and getattr(img, "n_frames", 1) > 1
                    )
                    gif_frames = None
                    if is_animated_gif:
                        _validate_animated_budget(img)
                        gif_frames = _extract_gif_frames(img)
                    # Probe unquantized palette first, then progressively smaller palettes
                    # with optimize=False, and optimize only the winning selection once.
                    unquantized = _encode_gif_bytes(
                        img, None, gif_frames=gif_frames, optimize=False
                    )
                    smallest = unquantized
                    best_meeting_gif: str | list[Image.Image] | Image.Image | None = None
                    smallest_gif: str | list[Image.Image] | Image.Image = "unquantized"
                    if len(unquantized) <= target_bytes:
                        best_meeting = unquantized
                        best_meeting_gif = "unquantized"
                    else:
                        static_src = (
                            None
                            if is_animated_gif
                            else (
                                img
                                if img.mode in ("RGB", "RGBA")
                                else img.convert("RGBA" if _has_alpha(img) else "RGB")
                            )
                        )
                        for colors in _TARGET_PALETTE_SIZES:
                            if is_animated_gif and gif_frames is not None:
                                frames, save_meta = gif_frames
                                quantized_frames = [
                                    _quantize_gif_frame(frame, colors) for frame in frames
                                ]
                                candidate = _save_gif_frames_bytes(
                                    quantized_frames, save_meta, optimize=False
                                )
                                selection: list[Image.Image] | Image.Image = quantized_frames
                            else:
                                assert static_src is not None
                                quantized_static = static_src.quantize(colors=colors)
                                candidate = _save_gif_image_bytes(quantized_static, optimize=False)
                                selection = quantized_static
                            if len(candidate) < len(smallest):
                                smallest = candidate
                                smallest_gif = selection
                            if len(candidate) <= target_bytes:
                                best_meeting = candidate
                                best_meeting_gif = selection
                                break
                    selected_gif = (
                        best_meeting_gif if best_meeting_gif is not None else smallest_gif
                    )
                    if selected_gif == "unquantized":
                        optimized = _save_gif_image_bytes(img, optimize=True)
                    elif isinstance(selected_gif, list):
                        assert gif_frames is not None
                        optimized = _save_gif_frames_bytes(
                            selected_gif, gif_frames[1], optimize=True
                        )
                    else:
                        optimized = _save_gif_image_bytes(selected_gif, optimize=True)
                    best_meeting, smallest = _update_optimized_candidate(
                        optimized, best_meeting, smallest, target_bytes
                    )

                if best_meeting is not None:
                    with open(output_path, "wb") as out_file:
                        out_file.write(best_meeting)
                    keep_output = True
                    target_fallback_result = ImageCompressResult(
                        artifact=FileArtifact(
                            path=output_path,
                            download_name=download_name,
                            cleanup_paths=(output_path,),
                        ),
                        download_name=download_name,
                        original_size=original_size,
                        output_size=len(best_meeting),
                        metadata_stripped=bool(strip_metadata and had_metadata),
                        metadata_present=had_metadata,
                        target_bytes=target_bytes,
                        target_reached=True,
                    )
                elif smallest is not None and len(smallest) < original_size:
                    with open(output_path, "wb") as out_file:
                        out_file.write(smallest)
                    keep_output = True
                    target_fallback_result = ImageCompressResult(
                        artifact=FileArtifact(
                            path=output_path,
                            download_name=download_name,
                            cleanup_paths=(output_path,),
                        ),
                        download_name=download_name,
                        original_size=original_size,
                        output_size=len(smallest),
                        notice_code=TARGET_NOT_REACHED,
                        metadata_stripped=bool(strip_metadata and had_metadata),
                        metadata_present=had_metadata,
                        target_bytes=target_bytes,
                        target_reached=False,
                    )
                else:
                    smallest_clean_bytes = smallest
                    replace_with_original = True
            elif ext in [".jpg", ".jpeg"]:
                if img.mode not in ("RGB", "L", "CMYK"):
                    img = img.convert("RGB")
                jpg_options: dict = {"quality": quality, "optimize": True}
                if not strip_metadata and preserved_exif:
                    jpg_options["exif"] = preserved_exif
                if icc_profile:
                    jpg_options["icc_profile"] = icc_profile
                img.save(output_path, "JPEG", **jpg_options)
            elif ext == ".webp":
                save_options = {"quality": quality, "optimize": True}
                if getattr(img, "is_animated", False):
                    # Without save_all Pillow writes only the first frame and the animation is
                    # silently lost — a much worse outcome than a slightly larger file.
                    img.seek(0)
                    save_options["save_all"] = True
                if not strip_metadata and preserved_exif:
                    save_options["exif"] = preserved_exif
                if icc_profile:
                    save_options["icc_profile"] = icc_profile
                img.save(output_path, "WEBP", **save_options)
            elif ext in (".heic", ".heif", ".avif"):
                _save_image_for_ext(
                    img,
                    output_path,
                    ext,
                    quality=quality,
                    exif=preserved_exif,
                    icc_profile=icc_profile,
                    strip_metadata=strip_metadata,
                )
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
                png_options: dict = {"optimize": True}
                if not strip_metadata and preserved_exif:
                    png_options["exif"] = preserved_exif
                if icc_profile:
                    png_options["icc_profile"] = icc_profile
                img.save(output_path, "PNG", **png_options)
            elif ext == ".gif":
                palette_colors = (
                    (128 if quality < 50 else 256) if quality < _PNG_PALETTE_CUTOFF else None
                )
                is_animated_gif = (
                    getattr(img, "is_animated", False) and getattr(img, "n_frames", 1) > 1
                )
                gif_frames = None
                if is_animated_gif:
                    _validate_animated_budget(img)
                    if palette_colors is not None:
                        gif_frames = _extract_gif_frames(img)
                optimized = _encode_gif_bytes(img, None, gif_frames=gif_frames)
                best_gif = optimized
                if palette_colors is not None:
                    quantized_gif = _encode_gif_bytes(img, palette_colors, gif_frames=gif_frames)
                    if len(quantized_gif) < len(best_gif):
                        best_gif = quantized_gif
                with open(output_path, "wb") as out_file:
                    out_file.write(best_gif)

        if target_fallback_result is not None:
            return target_fallback_result

        if replace_with_original:
            if strip_metadata and had_metadata and smallest_clean_bytes is not None:
                with open(output_path, "wb") as out_file:
                    out_file.write(smallest_clean_bytes)
                output_size_val = len(smallest_clean_bytes)
                was_metadata_stripped = True
            else:
                os.replace(file_path, output_path)
                output_size_val = original_size
                was_metadata_stripped = False
            keep_output = True
            return ImageCompressResult(
                artifact=FileArtifact(
                    path=output_path,
                    download_name=download_name,
                    cleanup_paths=(output_path,),
                ),
                download_name=download_name,
                original_size=original_size,
                output_size=output_size_val,
                notice_code=TARGET_NOT_REACHED,
                already_optimized=True,
                metadata_stripped=was_metadata_stripped,
                metadata_present=had_metadata,
                target_bytes=target_bytes,
                target_reached=False,
            )

        compressed_size = os.path.getsize(output_path)
        if compressed_size >= original_size:
            if strip_metadata and had_metadata:
                logger.info(
                    "Image compression made no size improvement (%s -> %s bytes); returning clean metadata-stripped copy.",
                    original_size,
                    compressed_size,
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
                    notice_code=IMAGE_METADATA_STRIPPED_ONLY,
                    already_optimized=True,
                    metadata_stripped=True,
                    metadata_present=had_metadata,
                )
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
                metadata_stripped=False,
                metadata_present=had_metadata,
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
            metadata_stripped=bool(strip_metadata and had_metadata),
            metadata_present=had_metadata,
        )
    except Exception as e:
        logger.error(f"Image compression failed: {e}")
        _raise_if_decode_error(e)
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
            _select_primary_frame(img, ext)
            _validate_animated_budget(img)
            img = _apply_exif_orientation(img, ext=ext)
            img.load()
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

            if skip_resize:
                # Decode every frame before returning the original bytes untouched so a
                # truncated upload that passed header checks fails with 400 instead of 200.
                _load_all_frames(img)
            else:
                if not (1 <= new_w <= MAX_IMAGE_DIMENSION and 1 <= new_h <= MAX_IMAGE_DIMENSION):
                    raise InvalidRequest(
                        f"Resized dimensions must be between 1 and {MAX_IMAGE_DIMENSION} pixels on each side."
                    )

                resized_img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
                _save_image_for_ext(resized_img, output_path, ext, save_all=(ext == ".gif"))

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
        _raise_if_decode_error(e)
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
            _select_primary_frame(img, ext)
            _validate_animated_budget(img)
            # Transpose first: the crop rectangle arrives orientation-relative. Since
            # image-orientation: from-image became the browser default, naturalWidth/
            # naturalHeight report the *oriented* dimensions, so the box the user drew on a
            # rotated phone photo only lines up with the pixels after the same transpose.
            img = _apply_exif_orientation(img, ext=ext)
            img.load()
            orig_w, orig_h = img.size

            if x < 0 or y < 0 or x + width > orig_w or y + height > orig_h:
                raise InvalidRequest(
                    f"Crop rectangle must fit inside the {orig_w} x {orig_h} image."
                )

            box = (x, y, x + width, y + height)
            cropped_img = img.crop(box)
            _save_image_for_ext(cropped_img, output_path, ext)

        download_name = output_name("cropped", original_filename, extension=ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image crop failed: {e}")
        _raise_if_decode_error(e)
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


def _parse_hex_rgb(cleaned: str) -> tuple[int, int, int] | None:
    """Parse a #RGB or #RRGGBB hex string into an (R, G, B) tuple, or return None."""
    if len(cleaned) == 4 and cleaned.startswith("#"):
        hex_part = cleaned[1:]
        if all(c in "0123456789abcdefABCDEF" for c in hex_part):
            expanded = "".join(ch * 2 for ch in hex_part)
            return (int(expanded[0:2], 16), int(expanded[2:4], 16), int(expanded[4:6], 16))
    if len(cleaned) == 7 and cleaned.startswith("#"):
        hex_part = cleaned[1:]
        if all(c in "0123456789abcdefABCDEF" for c in hex_part):
            return (int(hex_part[0:2], 16), int(hex_part[2:4], 16), int(hex_part[4:6], 16))
    return None


def resolve_background_color(color: str) -> tuple[int, int, int]:
    """Resolve a #RGB or #RRGGBB hex string to an RGB tuple for matte compositing."""
    cleaned = (color or "").strip()
    parsed = _parse_hex_rgb(cleaned)
    if parsed is not None:
        return parsed
    raise InvalidRequest("Invalid background_color. Use a #RGB or #RRGGBB hex color.")


def _composite_matte(img: Image.Image, matte_rgb: tuple[int, int, int]) -> Image.Image:
    """Composite an alpha-bearing image onto a solid RGB matte canvas."""
    rgba = img.convert("RGBA")
    canvas = Image.new("RGBA", rgba.size, (*matte_rgb, 255))
    return Image.alpha_composite(canvas, rgba).convert("RGB")


def _save_converted_image(
    img: Image.Image,
    output_path: str,
    pillow_format: str,
    *,
    quality: int | None,
    matte_rgb: tuple[int, int, int],
    exif: bytes | None = None,
    icc_profile: bytes | None = None,
    strip_metadata: bool = True,
) -> None:
    """Convert color mode safely and save an image to ``pillow_format``."""
    if pillow_format == "jpeg":
        if _has_alpha(img):
            img = _composite_matte(img, matte_rgb)
        elif img.mode not in ("RGB", "L", "CMYK"):
            img = img.convert("RGB")
        save_kwargs: dict = {"optimize": True}
        if quality is not None:
            save_kwargs["quality"] = quality
        if not strip_metadata and exif:
            save_kwargs["exif"] = exif
        if icc_profile:
            save_kwargs["icc_profile"] = icc_profile
        img.save(output_path, "JPEG", **save_kwargs)
    elif pillow_format == "bmp":
        if _has_alpha(img):
            img = _composite_matte(img, matte_rgb)
        elif img.mode not in ("RGB", "L", "1"):
            img = img.convert("RGB")
        img.save(output_path, "BMP")
    elif pillow_format == "webp":
        if img.mode == "P":
            img = img.convert("RGBA" if "transparency" in img.info else "RGB")
        save_kwargs = {"optimize": True}
        if quality is not None:
            save_kwargs["quality"] = quality
        if getattr(img, "is_animated", False) and getattr(img, "n_frames", 1) > 1:
            # Preserve multi-frame animations (e.g. animated WebP -> WebP or GIF -> WebP).
            _validate_animated_budget(img)
            img.seek(0)
            save_kwargs["save_all"] = True
        if not strip_metadata and exif:
            save_kwargs["exif"] = exif
        if icc_profile:
            save_kwargs["icc_profile"] = icc_profile
        img.save(output_path, "WEBP", **save_kwargs)
    elif pillow_format == "avif":
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGBA" if _has_alpha(img) else "RGB")
        save_kwargs = {}
        if quality is not None:
            save_kwargs["quality"] = quality
        if not strip_metadata and exif:
            save_kwargs["exif"] = exif
        if icc_profile:
            save_kwargs["icc_profile"] = icc_profile
        img.save(output_path, "AVIF", **save_kwargs)
    elif pillow_format == "gif":
        if getattr(img, "is_animated", False) and getattr(img, "n_frames", 1) > 1:
            _validate_animated_budget(img)
            img.seek(0)
            img.save(output_path, "GIF", save_all=True)
        else:
            if img.mode not in ("RGB", "RGBA", "L", "P"):
                img = img.convert("RGBA" if _has_alpha(img) else "RGB")
            img.save(output_path, "GIF")
    elif pillow_format == "ico":
        out = img
        if out.mode not in ("RGB", "RGBA"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        if max(out.size) > 256:
            out = out.copy()
            out.thumbnail((256, 256), Image.Resampling.LANCZOS)
        # Standard multi-size ICO: proportional entries at each standard max-side
        # that fits the (clamped) source, plus the native size. Never upscales.
        src_w, src_h = out.size
        max_side = max(src_w, src_h)
        ico_sizes: list[tuple[int, int]] = []
        for target in (256, 128, 64, 48, 32, 16):
            if target > max_side:
                continue
            entry = (
                max(1, round(src_w * target / max_side)),
                max(1, round(src_h * target / max_side)),
            )
            if entry not in ico_sizes:
                ico_sizes.append(entry)
        if out.size not in ico_sizes:
            ico_sizes.append(out.size)
        out.save(output_path, "ICO", sizes=ico_sizes)
    else:
        if img.mode == "P" and pillow_format not in ("png", "gif"):
            img = img.convert("RGBA" if "transparency" in img.info else "RGB")
        save_kwargs = {}
        if pillow_format in ("png", "tiff"):
            if not strip_metadata and exif:
                save_kwargs["exif"] = exif
            if icc_profile:
                save_kwargs["icc_profile"] = icc_profile
        img.save(output_path, pillow_format.upper(), **save_kwargs)


def convert_image_task(
    file_path: str,
    target_format: str,
    original_filename: str | None = None,
    render_width: int | None = None,
    quality: int | None = None,
    background_color: str = "#ffffff",
    strip_metadata: bool = True,
) -> FileArtifact:
    """Convert an image to the target format and return a FileArtifact."""
    logger.info(f"Starting image conversion task for {file_path} to format {target_format}")

    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    if quality is not None and not (1 <= quality <= 100):
        raise InvalidRequest("Quality must be between 1 and 100.")
    matte_rgb = resolve_background_color(background_color)

    target_format = target_format.lower()
    valid_formats = {
        "jpg": "jpeg",
        "jpeg": "jpeg",
        "png": "png",
        "webp": "webp",
        "avif": "avif",
        "bmp": "bmp",
        "tiff": "tiff",
        "gif": "gif",
        "ico": "ico",
        "svg": "svg",
    }

    if target_format not in valid_formats:
        raise ValueError(f"Unsupported target format: {target_format}")

    out_ext = f".{target_format}"
    if out_ext == ".jpeg":
        out_ext = ".jpg"

    input_ext = os.path.splitext(file_path)[1].lower()
    output_dir = os.path.dirname(file_path)
    # SVG conversion paths never apply the raster EXIF-stripping step: SVG->SVG is a byte
    # passthrough (metadata preserved), while SVG rasterisation and PNG-in-SVG wrapping do
    # not carry EXIF metadata at all, so do not claim it was stripped.
    metadata_present = False
    metadata_stripped = False

    output_filename = f"converted_{uuid.uuid4()}{out_ext}"
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:
        # SVG target: pass-through for SVG inputs, PNG-in-SVG wrapper otherwise.
        if target_format == "svg":
            if input_ext == ".svg":
                from app.svg_security import validate_svg_security

                with open(file_path, "rb") as f:
                    validate_svg_security(f.read())
                os.replace(file_path, output_path)
            else:
                with Image.open(file_path) as img:
                    _select_primary_frame(img, input_ext)
                    img = _apply_exif_orientation(img, ext=input_ext)
                    img.load()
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
        else:
            pillow_format = valid_formats[target_format]
            if input_ext == ".svg":
                with open(file_path, "rb") as f:
                    raw_svg = f.read()
                svg_text = raw_svg.decode("utf-8", errors="ignore")
                try:
                    import resvg_py

                    # Defense in depth: reject DTDs, entities, and external/filesystem hrefs
                    # before resvg_py sees the markup (resources_dir alone does not block
                    # absolute filesystem paths in resvg_py).
                    from app.svg_security import validate_svg_security

                    # Render at explicit, budget-checked dimensions. With no render_width resvg
                    # uses the SVG's declared intrinsic size, which the upload controls: a tiny
                    # file declaring width="120000" was a single-request OOM. The height follows
                    # the aspect ratio, so an extreme intrinsic aspect can still produce a
                    # skyscraper even under a small render_width — both sides are capped.
                    from app.svg_size import svg_intrinsic_size, svg_render_dimensions

                    svg_root = validate_svg_security(raw_svg)
                    intrinsic = svg_intrinsic_size(svg_root)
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
                    _save_converted_image(
                        img,
                        output_path,
                        pillow_format,
                        quality=quality,
                        matte_rgb=matte_rgb,
                    )
            else:
                with Image.open(file_path) as img:
                    _select_primary_frame(img, input_ext)
                    metadata_present = image_has_metadata(img)
                    metadata_stripped = bool(strip_metadata) and metadata_present
                    icc_profile = (img.info or {}).get("icc_profile")
                    preserved_exif = None if strip_metadata else extract_preserved_exif_bytes(img)
                    img = _apply_exif_orientation(img, ext=input_ext)
                    img.load()
                    if strip_metadata:
                        if input_ext not in _HEIF_AVIF_EXTS and getattr(img, "is_animated", False):
                            for _meta_key in (
                                "exif",
                                "xmp",
                                "XML:com.adobe.xmp",
                                "iptc",
                                "photoshop",
                                "comment",
                                "metadata",
                            ):
                                img.info.pop(_meta_key, None)
                        else:
                            img = clean_image_info(img)
                    _save_converted_image(
                        img,
                        output_path,
                        pillow_format,
                        quality=quality,
                        matte_rgb=matte_rgb,
                        exif=preserved_exif,
                        icc_profile=icc_profile,
                        strip_metadata=strip_metadata,
                    )

        download_name = output_name("converted", original_filename, extension=out_ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={
                "metadata_stripped": metadata_stripped,
                "metadata_present": metadata_present,
            },
        )
    except Exception as e:
        logger.error(f"Image conversion failed: {e}")
        _raise_if_decode_error(e)
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


_ALPHA_CAPABLE_ROTATE_EXTS = frozenset({".png", ".webp", ".heic", ".heif", ".avif"})
_ROTATE_BACKGROUND_COLORS = frozenset({"transparent", "white", "black"})


def validate_rotate_options(
    angle: int,
    flip_horizontal: bool,
    flip_vertical: bool,
    background_color: str | None,
) -> str | None:
    """Validate rotate-image options and return the normalized background color."""
    if not (-180 <= angle <= 180 or angle == 270):
        raise InvalidRequest(
            "Invalid rotation angle. Must be an integer between -180 and 180 degrees (or 270)."
        )
    if angle % 360 == 0 and not flip_horizontal and not flip_vertical:
        raise InvalidRequest("Specify a non-zero rotation angle or enable at least one flip.")
    if background_color is None:
        return None
    normalized_bg = background_color.strip().lower()
    if normalized_bg not in _ROTATE_BACKGROUND_COLORS:
        raise InvalidRequest("Invalid background_color. Must be transparent, white, or black.")
    return normalized_bg


def _resolve_rotate_corner_fill(
    img: Image.Image, ext: str, background_color: str | None
) -> tuple[Image.Image, int | tuple[int, int, int] | tuple[int, int, int, int]]:
    """Prepare ``img`` mode and return a format-safe ``fillcolor`` for custom-angle rotation."""
    supports_alpha = ext in _ALPHA_CAPABLE_ROTATE_EXTS
    if background_color is None:
        effective_bg = "transparent" if supports_alpha else "white"
    else:
        effective_bg = background_color.strip().lower()
        if effective_bg not in _ROTATE_BACKGROUND_COLORS:
            raise InvalidRequest("Invalid background_color. Must be transparent, white, or black.")

    if effective_bg == "transparent" and not supports_alpha:
        effective_bg = "white"

    if effective_bg == "transparent":
        work_img = img if img.mode == "RGBA" else img.convert("RGBA")
        return work_img, (0, 0, 0, 0)

    rgb = (255, 255, 255) if effective_bg == "white" else (0, 0, 0)
    luma = 255 if effective_bg == "white" else 0

    if supports_alpha and _has_alpha(img):
        work_img = img if img.mode == "RGBA" else img.convert("RGBA")
        return work_img, (*rgb, 255)

    if img.mode == "L":
        return img, luma

    work_img = img if img.mode == "RGB" else img.convert("RGB")
    return work_img, rgb


def _rotated_expanded_bounds(width: int, height: int, angle_deg: int) -> tuple[int, int]:
    """Return conservative ceiling bounds for ``Image.rotate(-angle_deg, expand=True)``."""
    rad = math.radians(angle_deg)
    cos_a = abs(math.cos(rad))
    sin_a = abs(math.sin(rad))
    out_w = math.ceil(width * cos_a + height * sin_a)
    out_h = math.ceil(width * sin_a + height * cos_a)
    return out_w, out_h


def rotate_image_task(
    file_path: str,
    angle: int = 0,
    original_filename: str | None = None,
    *,
    flip_horizontal: bool = False,
    flip_vertical: bool = False,
    background_color: str | None = None,
) -> FileArtifact:
    """Flip and/or rotate an image and return a FileArtifact."""
    logger.info(
        f"Starting image rotation task for {file_path} with angle={angle}, "
        f"flip_horizontal={flip_horizontal}, flip_vertical={flip_vertical}, "
        f"background_color={background_color}"
    )

    background_color = validate_rotate_options(
        angle, flip_horizontal, flip_vertical, background_color
    )
    norm_angle = angle % 360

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
            _select_primary_frame(img, ext)
            _validate_animated_budget(img)
            img = _apply_exif_orientation(img, ext=ext)
            img.load()

            if flip_horizontal:
                img = img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
            if flip_vertical:
                img = img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)

            if norm_angle == 0:
                rotated_img = img
            elif norm_angle == 90:
                rotated_img = img.transpose(Image.Transpose.ROTATE_270)
            elif norm_angle == 180:
                rotated_img = img.transpose(Image.Transpose.ROTATE_180)
            elif norm_angle == 270:
                rotated_img = img.transpose(Image.Transpose.ROTATE_90)
            else:
                est_w, est_h = _rotated_expanded_bounds(img.width, img.height, angle)
                if est_w > MAX_IMAGE_DIMENSION or est_h > MAX_IMAGE_DIMENSION:
                    raise InvalidRequest(
                        f"Rotated image dimensions ({est_w}x{est_h}) would exceed the "
                        f"{MAX_IMAGE_DIMENSION}-pixel per-side limit."
                    )
                work_img, fillcolor = _resolve_rotate_corner_fill(img, ext, background_color)
                rotated_img = work_img.rotate(
                    -angle,
                    resample=Image.Resampling.BICUBIC,
                    expand=True,
                    fillcolor=fillcolor,
                )
                if (
                    rotated_img.width > MAX_IMAGE_DIMENSION
                    or rotated_img.height > MAX_IMAGE_DIMENSION
                ):
                    raise InvalidRequest(
                        f"Rotated image dimensions ({rotated_img.width}x{rotated_img.height}) "
                        f"exceed the {MAX_IMAGE_DIMENSION}-pixel per-side limit."
                    )

            _save_image_for_ext(rotated_img, output_path, ext)

        download_name = output_name("rotated", original_filename, extension=ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image rotation failed: {e}")
        _raise_if_decode_error(e)
    finally:
        cleanup_paths(file_path)
        if not keep_output:
            cleanup_paths(output_path)


_WATERMARK_REF_WIDTH = 612.0
_MAX_LOGO_DECODE_SIDE = 2000
_WATERMARK_COLORS = {
    "red": (255, 0, 0),
    "green": (0, 255, 0),
    "blue": (0, 0, 255),
    "gray": (128, 128, 128),
    "black": (0, 0, 0),
    "white": (255, 255, 255),
}

_WATERMARK_FONT_CANDIDATES: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "Helvetica": (
        ("arial.ttf",),
        ("LiberationSans-Regular.ttf", "DejaVuSans.ttf", "NotoSans-Regular.ttf"),
    ),
    "Helvetica-Bold": (
        ("arialbd.ttf", "arial.ttf"),
        (
            "LiberationSans-Bold.ttf",
            "LiberationSans-Regular.ttf",
            "DejaVuSans-Bold.ttf",
            "DejaVuSans.ttf",
            "NotoSans-Bold.ttf",
            "NotoSans-Regular.ttf",
        ),
    ),
    "Helvetica-Oblique": (
        ("ariali.ttf", "arial.ttf"),
        (
            "LiberationSans-Italic.ttf",
            "DejaVuSans-Oblique.ttf",
            "DejaVuSans.ttf",
            "NotoSans-Italic.ttf",
            "LiberationSans-Regular.ttf",
        ),
    ),
    "Helvetica-BoldOblique": (
        ("arialbi.ttf", "arialbd.ttf", "arial.ttf"),
        (
            "LiberationSans-BoldItalic.ttf",
            "DejaVuSans-BoldOblique.ttf",
            "DejaVuSans-Bold.ttf",
            "NotoSans-BoldItalic.ttf",
            "LiberationSans-Bold.ttf",
        ),
    ),
    "Times-Roman": (
        ("times.ttf",),
        ("LiberationSerif-Regular.ttf", "DejaVuSerif.ttf", "NotoSerif-Regular.ttf"),
    ),
    "Times-Bold": (
        ("timesbd.ttf", "times.ttf"),
        (
            "LiberationSerif-Bold.ttf",
            "DejaVuSerif-Bold.ttf",
            "NotoSerif-Bold.ttf",
            "LiberationSerif-Regular.ttf",
        ),
    ),
    "Times-Italic": (
        ("timesi.ttf", "times.ttf"),
        (
            "LiberationSerif-Italic.ttf",
            "DejaVuSerif-Italic.ttf",
            "NotoSerif-Italic.ttf",
            "LiberationSerif-Regular.ttf",
        ),
    ),
    "Times-BoldItalic": (
        ("timesbi.ttf", "timesbd.ttf", "times.ttf"),
        (
            "LiberationSerif-BoldItalic.ttf",
            "DejaVuSerif-BoldItalic.ttf",
            "NotoSerif-BoldItalic.ttf",
            "LiberationSerif-Bold.ttf",
        ),
    ),
    "Courier": (
        ("cour.ttf",),
        ("LiberationMono-Regular.ttf", "DejaVuSansMono.ttf", "NotoSansMono-Regular.ttf"),
    ),
    "Courier-Bold": (
        ("courbd.ttf", "cour.ttf"),
        (
            "LiberationMono-Bold.ttf",
            "DejaVuSansMono-Bold.ttf",
            "NotoSansMono-Bold.ttf",
            "LiberationMono-Regular.ttf",
        ),
    ),
    "Courier-Oblique": (
        ("couri.ttf", "cour.ttf"),
        (
            "LiberationMono-Italic.ttf",
            "DejaVuSansMono-Oblique.ttf",
            "DejaVuSansMono.ttf",
            "LiberationMono-Regular.ttf",
        ),
    ),
    "Courier-BoldOblique": (
        ("courbi.ttf", "courbd.ttf", "cour.ttf"),
        (
            "LiberationMono-BoldItalic.ttf",
            "DejaVuSansMono-BoldOblique.ttf",
            "DejaVuSansMono-Bold.ttf",
            "LiberationMono-Bold.ttf",
        ),
    ),
}


def resolve_image_watermark_color(color: str) -> tuple[int, int, int]:
    """Resolve a preset image watermark color name or #RGB/#RRGGBB hex string to an RGB tuple."""
    cleaned = (color or "").strip()
    preset = _WATERMARK_COLORS.get(cleaned.lower())
    if preset is not None:
        return preset
    parsed = parse_hex_rgb(cleaned)
    if parsed is not None:
        return parsed
    raise InvalidRequest(
        "Invalid color. Choose red, green, blue, gray, black, white, or a #RGB/#RRGGBB hex color."
    )


validate_image_watermark_font = validate_watermark_font


def _load_watermark_font(
    px_size: int, font_name: str = "Helvetica-Bold"
) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    win_candidates, posix_candidates = _WATERMARK_FONT_CANDIDATES.get(
        font_name, _WATERMARK_FONT_CANDIDATES["Helvetica-Bold"]
    )
    candidates = win_candidates if sys.platform == "win32" else posix_candidates
    for name in candidates:
        try:
            return ImageFont.truetype(name, px_size)
        except OSError:
            continue
    return ImageFont.load_default(size=px_size)


def _composite_stamp(layer: Image.Image, stamp: Image.Image, cx: float, cy: float) -> None:
    """Alpha-composite ``stamp`` centered at ``(cx, cy)`` onto ``layer``, clipping to bounds."""
    w, h = layer.size
    sw, sh = stamp.size
    x0 = int(round(cx - sw / 2.0))
    y0 = int(round(cy - sh / 2.0))
    src_x0 = max(0, -x0)
    src_y0 = max(0, -y0)
    dst_x0 = max(0, x0)
    dst_y0 = max(0, y0)
    copy_w = min(sw - src_x0, w - dst_x0)
    copy_h = min(sh - src_y0, h - dst_y0)
    if copy_w <= 0 or copy_h <= 0:
        return
    layer.alpha_composite(
        stamp,
        dest=(dst_x0, dst_y0),
        source=(src_x0, src_y0, src_x0 + copy_w, src_y0 + copy_h),
    )


def _build_logo_stamp(
    resolved_image_path: str,
    target_w: int,
    target_h: int,
    image_scale: float,
    opacity: float,
    rotation: int,
    tile: bool,
) -> Image.Image:
    logo_rgba = decode_bounded_rgba(
        resolved_image_path,
        max_side=_MAX_LOGO_DECODE_SIDE,
        error_detail="Watermark image is invalid or unreadable.",
        skip_animated_exif=True,
    )

    lw, lh = logo_rgba.size
    aspect = float(lh) / float(lw) if lw > 0 else 1.0
    stamp_w = max(1.0, target_w * float(image_scale))
    stamp_h = stamp_w * aspect
    if tile:
        max_w = (target_w / 3.0) * 0.9
        max_h = (target_h / 3.0) * 0.9
        if stamp_w > max_w:
            stamp_w = max_w
            stamp_h = stamp_w * aspect
        if stamp_h > max_h:
            stamp_h = max_h
            stamp_w = stamp_h / aspect if aspect > 0 else stamp_w
    else:
        max_h = target_h * (1.0 - 2 * WATERMARK_MARGIN)
        if stamp_h > max_h:
            stamp_h = max_h
            stamp_w = stamp_h / aspect if aspect > 0 else stamp_w

    resized = logo_rgba.resize(
        (max(1, int(round(stamp_w))), max(1, int(round(stamp_h)))),
        Image.Resampling.LANCZOS,
    )
    logo_rgba.close()
    # Scale alpha in place via the band (no split/merge copies).
    alpha = resized.getchannel("A")
    resized.putalpha(alpha.point(lambda p: int(round(p * float(opacity)))))
    if rotation % 360 != 0:
        # Negate angle so positive rotation is clockwise, matching CSS rotate(Xdeg).
        rotated = resized.rotate(-rotation, expand=True, resample=Image.Resampling.BICUBIC)
        resized.close()
        return rotated
    return resized


def _build_text_stamp(
    text: str,
    color: str,
    opacity: float,
    font_size: int,
    rotation: int,
    target_w: int,
    target_h: int,
    tile: bool,
    font_name: str = "Helvetica-Bold",
) -> Image.Image:
    if len(text) > 200:
        raise InvalidRequest("Watermark text must be at most 200 characters.")
    resolved_font = validate_image_watermark_font(font_name)
    base_color = resolve_image_watermark_color(color)
    rgba_color = base_color + (int(round(float(opacity) * 255)),)

    effective_pt = min(font_size, 32) if tile else font_size
    px_size = max(8, int(round(target_w * (effective_pt / _WATERMARK_REF_WIDTH))))
    font = _load_watermark_font(px_size, resolved_font)

    probe = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    bbox = probe.textbbox((0, 0), text, font=font)
    text_w = max(1, bbox[2] - bbox[0])
    text_h = max(1, bbox[3] - bbox[1])
    pad = max(4, px_size // 8)

    # Bound the stamp allocation BEFORE Image.new: px_size scales with target width, so a long
    # string at max font on an 8000px image otherwise allocates GBs on the in-process light
    # lane. Shrinking the font first is invisible — the stamp is resized to fit the target
    # below anyway. 8.4M px ≈ 32 MiB RGBA (rotation expand can roughly double it, transiently).
    max_stamp_pixels = 8_388_608
    while (text_w + 2 * pad) * (text_h + 2 * pad) > max_stamp_pixels and px_size > 8:
        px_size = max(8, px_size // 2)
        font = _load_watermark_font(px_size, resolved_font)
        bbox = probe.textbbox((0, 0), text, font=font)
        text_w = max(1, bbox[2] - bbox[0])
        text_h = max(1, bbox[3] - bbox[1])
        pad = max(4, px_size // 8)

    stamp = Image.new("RGBA", (text_w + 2 * pad, text_h + 2 * pad), (0, 0, 0, 0))
    draw = ImageDraw.Draw(stamp)
    draw.text((pad - bbox[0], pad - bbox[1]), text, font=font, fill=rgba_color)

    if rotation % 360 != 0:
        rotated = stamp.rotate(-rotation, expand=True, resample=Image.Resampling.BICUBIC)
        stamp.close()
        stamp = rotated

    max_w = (target_w / 3.0) * 0.9 if tile else target_w * (1.0 - 2 * WATERMARK_MARGIN)
    max_h = (target_h / 3.0) * 0.9 if tile else target_h * (1.0 - 2 * WATERMARK_MARGIN)
    sw, sh = stamp.size
    if sw > max_w or sh > max_h:
        scale = min(max_w / sw, max_h / sh)
        new_size = (max(1, int(round(sw * scale))), max(1, int(round(sh * scale))))
        shrunk = stamp.resize(new_size, Image.Resampling.LANCZOS)
        stamp.close()
        stamp = shrunk

    return stamp


def watermark_image_task(
    file_path: str,
    text: str = "",
    color: str = "gray",
    opacity: float = 0.3,
    position: str = "center",
    original_filename: str | None = None,
    *,
    image_path: str | None = None,
    rotation: int = 0,
    font_size: int = 48,
    font_name: str = "Helvetica-Bold",
    image_scale: float = 0.25,
    tile: bool = False,
) -> FileArtifact:
    """Overlay a text or logo watermark on an image and return a FileArtifact.

    When both ``image_path`` and ``text`` are provided, ``image_path`` takes precedence.
    """
    logger.info(
        "Starting image watermark task for %s (mode=%s)",
        file_path,
        "image" if image_path else "text",
    )

    file_path = resolve_path(file_path)
    resolved_image_path = resolve_path(image_path) if image_path else None
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    if position == "tile":
        tile = True
        position = "center"

    clean_text = (text or "").strip()
    if resolved_image_path is None and not clean_text:
        raise InvalidRequest("Provide either watermark text or a watermark image.")

    ext = os.path.splitext(file_path)[1].lower()
    output_filename = f"watermarked_{uuid.uuid4()}{ext}"
    output_dir = os.path.dirname(file_path)
    output_path = os.path.join(output_dir, output_filename)

    keep_output = False
    try:

        def _composite_and_save(canvas: Image.Image, *, source_had_alpha: bool) -> None:
            w, h = canvas.size
            if resolved_image_path is not None:
                stamp = _build_logo_stamp(
                    resolved_image_path, w, h, image_scale, opacity, rotation, tile
                )
            else:
                stamp = _build_text_stamp(
                    clean_text,
                    color,
                    opacity,
                    font_size,
                    rotation,
                    w,
                    h,
                    tile,
                    font_name=font_name,
                )

            try:
                centers = (
                    tile_centers(w, h)
                    if tile
                    else [resolve_watermark_coords(position, w, h, *stamp.size, y_origin_top=True)]
                )
                for cx, cy in centers:
                    _composite_stamp(canvas, stamp, cx, cy)
            finally:
                stamp.close()

            if ext in [".jpg", ".jpeg"]:
                rgb_img = canvas.convert("RGB")
                try:
                    rgb_img.save(output_path, "JPEG")
                finally:
                    rgb_img.close()
            elif ext in (".heic", ".heif", ".avif"):
                out_img = canvas if source_had_alpha else canvas.convert("RGB")
                try:
                    _save_image_for_ext(out_img, output_path, ext)
                finally:
                    if out_img is not canvas:
                        out_img.close()
            else:
                canvas.save(output_path)

        oriented_img: Image.Image | None = None
        source_had_alpha = False
        with Image.open(file_path) as opened_img:
            _select_primary_frame(opened_img, ext)
            _validate_animated_budget(opened_img)
            candidate = _apply_exif_orientation(opened_img, ext=ext)
            candidate.load()
            source_had_alpha = _has_alpha(candidate)
            if candidate is opened_img:
                # Animated non-HEIF images are returned uncopied by _apply_exif_orientation;
                # composite while opened_img is open and avoid closing the context handle twice.
                canvas = opened_img if opened_img.mode == "RGBA" else opened_img.convert("RGBA")
                try:
                    _composite_and_save(canvas, source_had_alpha=source_had_alpha)
                finally:
                    if canvas is not opened_img:
                        canvas.close()
            else:
                oriented_img = candidate

        if oriented_img is not None:
            canvas = oriented_img if oriented_img.mode == "RGBA" else None
            try:
                if canvas is None:
                    canvas = oriented_img.convert("RGBA")
                    oriented_img.close()
                    oriented_img = None
                _composite_and_save(canvas, source_had_alpha=source_had_alpha)
            finally:
                if oriented_img is not None and oriented_img is not canvas:
                    oriented_img.close()
                if canvas is not None:
                    canvas.close()

        download_name = output_name("watermarked", original_filename, extension=ext)
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except Exception as e:
        logger.error(f"Image watermark failed: {e}")
        _raise_if_decode_error(e)
    finally:
        cleanup_paths(file_path, resolved_image_path)
        if not keep_output:
            cleanup_paths(output_path)


@dataclass(frozen=True)
class ImagePreviewResult(ArtifactResultMixin):
    """Bounded browser-renderable preview plus the original oriented dimensions."""

    _require_payload: ClassVar[bool] = True

    original_width: int
    original_height: int
    artifact: FileArtifact | None = None
    _data: bytes | None = field(default=None, repr=False)


def preview_image_task(
    file_path: str,
    original_filename: str | None = None,
    *,
    max_side: int = _PREVIEW_MAX_SIDE,
) -> ImagePreviewResult:
    """Render a bounded (<= ``max_side`` px) JPEG/PNG preview and return original dimensions."""
    file_path = resolve_path(file_path)
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"Input file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    output_dir = os.path.dirname(file_path)
    output_path: str | None = None
    keep_output = False
    try:
        with Image.open(file_path) as img:
            _select_primary_frame(img, ext)
            _validate_animated_budget(img)
            raw_w, raw_h = img.size
            if raw_w * raw_h > MAX_GATE_DECODE_PIXELS:
                raise InvalidRequest(
                    f"Image must be at most {MAX_GATE_DECODE_PIXELS // 1_000_000} "
                    "megapixels for a preview."
                )
            exif_orient = img.getexif().get(274)
            if exif_orient in (5, 6, 7, 8):
                orig_w, orig_h = raw_h, raw_w
            else:
                orig_w, orig_h = raw_w, raw_h
            if ext in (".jpg", ".jpeg") and img.mode == "RGB":
                with contextlib.suppress(Exception):
                    img.draft("RGB", (max_side, max_side))
            img = _apply_exif_orientation(img, ext=ext)
            img.load()
            if max(img.size) > max_side:
                img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)

            if _has_alpha(img):
                out_ext = ".png"
                output_path = os.path.join(output_dir, f"preview_{uuid.uuid4()}{out_ext}")
                img.convert("RGBA").save(output_path, "PNG", optimize=True)
            else:
                out_ext = ".jpg"
                output_path = os.path.join(output_dir, f"preview_{uuid.uuid4()}{out_ext}")
                img.convert("RGB").save(output_path, "JPEG", quality=85, optimize=True)

        download_name = output_name("preview", original_filename, extension=out_ext)
        keep_output = True
        return ImagePreviewResult(
            original_width=orig_w,
            original_height=orig_h,
            artifact=FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
            ),
        )
    except Exception as e:
        logger.error("Image preview generation failed: %s", e)
        _raise_if_decode_error(e)
    finally:
        cleanup_paths(file_path)
        if not keep_output and output_path:
            cleanup_paths(output_path)
