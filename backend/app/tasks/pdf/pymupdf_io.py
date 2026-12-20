"""Shared PyMuPDF document save and scrub helpers for child worker engines.

This module imports nothing from ``app.tasks`` and never imports ``pymupdf``/``fitz``:
it operates only on the document object passed in by a worker engine so parent-child
import boundaries remain intact.
"""

from __future__ import annotations

import io
from types import MappingProxyType
from typing import Literal

SaveProfile = Literal["light", "scrub", "redact"]

SAVE_PROFILES: MappingProxyType[SaveProfile, MappingProxyType[str, object]] = MappingProxyType(
    {
        "light": MappingProxyType(
            {
                "garbage": 1,
                "deflate": True,
                "deflate_images": False,
                "clean": False,
            }
        ),
        "scrub": MappingProxyType(
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": False,
                "clean": True,
            }
        ),
        "redact": MappingProxyType(
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": True,
                "clean": True,
            }
        ),
    }
)

__all__ = ["SAVE_PROFILES", "SaveProfile", "save_document", "scrub_document"]


def save_document(
    doc,
    *,
    output_path: str | None,
    signatures_invalidated: bool,
    profile: SaveProfile,
) -> dict | bytes:
    """Save ``doc`` to ``output_path`` or an in-memory buffer using an explicit save profile."""
    if not isinstance(profile, str) or profile not in SAVE_PROFILES:
        valid = ", ".join(sorted(SAVE_PROFILES))
        raise ValueError(f"Unknown save profile {profile!r}; expected one of: {valid}.")

    save_kwargs = SAVE_PROFILES[profile]

    if output_path is not None:
        doc.save(output_path, **save_kwargs)
        return {"signatures_invalidated": signatures_invalidated}

    output = io.BytesIO()
    doc.save(output, **save_kwargs)
    return output.getvalue()


def scrub_document(doc) -> None:
    """Scrub document metadata, XMP, JavaScript, embedded files, and thumbnails."""
    doc.scrub(
        metadata=True,
        xml_metadata=True,
        javascript=True,
        embedded_files=True,
        thumbnails=True,
        hidden_text=False,
        remove_links=False,
        reset_fields=False,
        redactions=False,
    )
