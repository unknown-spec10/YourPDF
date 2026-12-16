"""Shared PyMuPDF document save and scrub helpers for child worker engines.

This module imports nothing from ``app.tasks`` and never imports ``pymupdf``/``fitz``:
it operates only on the document object passed in by a worker engine so parent-child
import boundaries remain intact.
"""

from __future__ import annotations

import io

__all__ = ["save_document", "scrub_document"]


def save_document(
    doc,
    *,
    output_path: str | None,
    signatures_invalidated: bool,
    deflate_images: bool = True,
) -> dict | bytes:
    """Save ``doc`` to ``output_path`` or an in-memory buffer with canonical PDF flags."""
    save_kwargs: dict[str, object] = {
        "garbage": 4,
        "deflate": True,
        "clean": True,
    }
    if deflate_images:
        save_kwargs["deflate_images"] = True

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
