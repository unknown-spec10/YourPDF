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
    """Register HEIF/HEIC (and legacy AVIF when present) openers with Pillow once."""
    global _REGISTERED
    if _REGISTERED:
        return
    pillow_heif.register_heif_opener()
    # Pillow >= 11.3 ships native AVIF support via libavif and pillow-heif >= 1.0
    # removed register_avif_opener; call it only when present on older versions.
    register_avif = getattr(pillow_heif, "register_avif_opener", None)
    if callable(register_avif):
        register_avif()
    _REGISTERED = True


register_image_formats()
