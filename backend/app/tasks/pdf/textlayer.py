"""Per-page text-layer facts, for the PyMuPDF worker engines.

``page_is_scanned`` used to live in ``tasks/pdf/text.py``, a module that imports
``pdf2docx``, ``pypdf`` and the OCR task at module scope. The Markdown, redaction and compare
workers only need these two helpers, but importing them dragged the whole pdf2docx stack (and
its dependencies) into every worker process, which is the memory peak on a 1-vCPU instance.

This module imports nothing from ``app.tasks`` and only touches the page object it is given.
"""

from __future__ import annotations


def page_text_flags(page) -> tuple[bool, bool]:
    """Return ``(displayed, hidden)`` for one PyMuPDF page."""
    try:
        spans = page.get_texttrace()
    except Exception:
        # Malformed fonts can break span introspection; fall back to plain extraction.
        return bool(page.get_text().strip()), False
    displayed = False
    hidden = False
    for span in spans:
        if span.get("type") == 3:
            hidden = True
        else:
            displayed = True
        if displayed and hidden:
            return True, True
    return displayed, hidden


def page_is_scanned(page) -> bool:
    """True when this page has neither displayed nor hidden text.

    An OCR layer (invisible text) is not a scan, which is why the hidden flag counts.
    """
    try:
        plain = page.get_text("text")
    except Exception:
        plain = ""
    if (plain or "").strip():
        return False
    displayed, hidden = page_text_flags(page)
    return not displayed and not hidden
