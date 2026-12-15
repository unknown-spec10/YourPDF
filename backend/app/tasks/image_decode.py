"""Shared lazy-Pillow bounded RGBA decode helpers for overlay tasks.

This is a leaf module under ``app.tasks``: it deliberately avoids top-level
``PIL`` imports so callers like ``app.tasks.pdf.annotate`` keep Pillow lazy,
and it imports no HTTP/router modules or sibling tasks.
"""

from __future__ import annotations

import contextlib
import io
import os
from typing import Any

from app.errors import DomainError, InvalidRequest

# Bound decoded overlay image dimensions before RGBA conversion so large
# uploads (e.g. 8000x8000 PNGs) cannot allocate huge full-size RGBA buffers.
DEFAULT_MAX_OVERLAY_DECODE_SIDE = 2000


def decode_bounded_rgba(
    image_path: str,
    *,
    max_side: int = DEFAULT_MAX_OVERLAY_DECODE_SIDE,
    error_detail: str = "Image is invalid or unreadable.",
    skip_animated_exif: bool = False,
) -> Any:
    """Decode ``image_path`` into a bounded live ``RGBA`` Pillow image.

    Checks file existence, lazy-imports Pillow, draft-decodes JPEGs, validates
    non-positive dimensions, thumbnails to ``(max_side, max_side)`` with
    LANCZOS, applies EXIF orientation (optionally skipping animated images),
    converts to ``RGBA``, and closes intermediate images in ``finally``.

    Callers own closing the returned ``RGBA`` image.
    """
    if not os.path.exists(image_path):
        raise InvalidRequest(status_code=400, detail=error_detail)
    try:
        from PIL import Image as PILImage, ImageOps as PILImageOps

        with PILImage.open(image_path) as im:
            with contextlib.suppress(Exception):
                im.draft("RGB", (max_side, max_side))
            im.load()
            src_w, src_h = im.size
            if src_w <= 0 or src_h <= 0:
                raise ValueError("empty image")
            im.thumbnail((max_side, max_side), PILImage.Resampling.LANCZOS)
            if skip_animated_exif and getattr(im, "is_animated", False):
                oriented = im
            else:
                oriented = PILImageOps.exif_transpose(im)
            rgba = None
            try:
                rgba = oriented.convert("RGBA")
                return rgba
            finally:
                if oriented is not im and oriented is not rgba:
                    oriented.close()
    except DomainError:
        raise
    except Exception:
        raise InvalidRequest(status_code=400, detail=error_detail)


def decode_bounded_rgba_png(
    image_path: str,
    *,
    max_side: int = DEFAULT_MAX_OVERLAY_DECODE_SIDE,
    error_detail: str = "Image is invalid or unreadable.",
    opacity: float | None = None,
    skip_animated_exif: bool = False,
) -> tuple[bytes, int, int]:
    """Decode ``image_path`` to bounded RGBA, optionally scale alpha, and encode PNG bytes.

    Always closes the intermediate ``RGBA`` image in ``finally`` and returns
    ``(png_bytes, width, height)``.
    """
    rgba = decode_bounded_rgba(
        image_path,
        max_side=max_side,
        error_detail=error_detail,
        skip_animated_exif=skip_animated_exif,
    )
    try:
        if opacity is not None:
            # Scale alpha in place via the band (no split/merge copies).
            alpha = rgba.getchannel("A")
            rgba.putalpha(alpha.point(lambda p: int(round(p * float(opacity)))))
        png_buf = io.BytesIO()
        rgba.save(png_buf, format="PNG")
        out_w, out_h = rgba.size
        return png_buf.getvalue(), out_w, out_h
    except DomainError:
        raise
    except Exception:
        raise InvalidRequest(status_code=400, detail=error_detail)
    finally:
        rgba.close()
