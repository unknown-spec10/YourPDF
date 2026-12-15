"""Register Pillow decoder/encoder plugins for HEIF/HEIC and AVIF images.

Imported at startup by ``app.main``, ``app.validation``, ``app.tasks.image_tasks``, and
``app.tasks.pdf.rasterise`` so HTTP routes, tasks, and unit tests all decode ``.heic``,
``.heif``, and ``.avif`` through ``PIL.Image.open`` without touching Pillow's
``MAX_IMAGE_PIXELS`` or ``libheif`` security limits.
"""

from __future__ import annotations

import pillow_heif

_REGISTERED = False


def register_image_formats() -> None:
    """Register HEIF/HEIC openers with Pillow once."""
    global _REGISTERED
    if _REGISTERED:
        return
    pillow_heif.register_heif_opener()
    _REGISTERED = True


register_image_formats()
