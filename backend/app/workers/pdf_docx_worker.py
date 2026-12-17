"""Child entrypoint for PDF to DOCX. Keeps PyMuPDF and pdf2docx out of the FastAPI process."""

from __future__ import annotations

import logging
from pathlib import Path

import pymupdf

from app.errors import DomainError, InvalidRequest
from app.tasks.pdf.image_limits import ensure_xref_within_dimension_limits
from app.tasks.pdf.textlayer import page_text_flags
from app.workers.protocol import serve

logger = logging.getLogger(__name__)


def validate_pdf_embedded_images(doc: pymupdf.Document) -> None:
    """Reject any embedded image XObject (or its ``/SMask``) exceeding ``MAX_IMAGE_DIMENSION``."""
    seen_xrefs: set[int] = set()
    seen_smasks: set[int] = set()
    for page in doc:
        for image in page.get_images(full=True):
            xref = int(image[0])
            if xref > 0 and xref not in seen_xrefs:
                ensure_xref_within_dimension_limits(doc, xref)
                seen_xrefs.add(xref)
            smask_hint = int(image[1] or 0) if len(image) > 1 else 0
            if smask_hint > 0 and smask_hint not in seen_smasks:
                ensure_xref_within_dimension_limits(doc, smask_hint, check_smask=False)
                seen_smasks.add(smask_hint)


def _classify_pdf_text_layout_with_status(
    file_path: str,
    *,
    validate_images: bool = False,
    include_scanned_pages: bool = False,
) -> tuple[str, bool, list[int]]:
    """Classify the text layer, validation status, and optional scanned-page indices."""
    scanned_pages: list[int] = []
    images_validated = False
    try:
        with pymupdf.open(file_path) as doc:
            if validate_images:
                validate_pdf_embedded_images(doc)
                images_validated = True
            total = doc.page_count
            displayed = 0
            not_displayed = 0
            hidden = 0
            for page_idx, page in enumerate(doc):
                page_displayed, page_hidden = page_text_flags(page)
                if page_displayed:
                    displayed += 1
                else:
                    not_displayed += 1
                hidden += page_hidden
                if include_scanned_pages:
                    if not page_displayed and not page_hidden:
                        scanned_pages.append(page_idx)
                elif displayed and not_displayed:
                    return "mixed", images_validated, []
    except DomainError:
        raise
    except Exception as exc:
        logger.warning("Could not inspect the text layer of %s: %s", file_path, exc)
        return "digital", False, []

    if total == 0 or displayed == total:
        return "digital", images_validated, scanned_pages
    if displayed == 0:
        return ("ocr" if hidden else "scan"), images_validated, scanned_pages
    return "mixed", images_validated, scanned_pages


def classify_pdf_text_layout(file_path: str, *, validate_images: bool = False) -> str:
    """Classify a PDF's text layer as ``digital``, ``ocr``, ``scan`` or ``mixed``.

    When ``validate_images`` is true, every embedded image XObject is checked against
    ``MAX_IMAGE_DIMENSION`` before classifying the text layer so oversized images fail with
    ``InvalidRequest`` (HTTP 400) before any OCR or conversion work runs.
    """
    layout, _, _ = _classify_pdf_text_layout_with_status(file_path, validate_images=validate_images)
    return layout


def classify_pdf_text_layout_with_scanned_pages(
    file_path: str,
    *,
    validate_images: bool = False,
) -> tuple[str, list[int]]:
    """Classify a PDF's text layer and return all 0-based pages without any text layer.

    Unlike :func:`classify_pdf_text_layout`, this scans every page so mixed PDFs report
    each page where ``page_text_flags(page)`` returns ``(False, False)``. Pages with
    hidden OCR text are excluded from ``scanned_pages``.
    """
    layout, _, scanned_pages = _classify_pdf_text_layout_with_status(
        file_path,
        validate_images=validate_images,
        include_scanned_pages=True,
    )
    return layout, scanned_pages


def _open_and_validate_images(input_path: str) -> None:
    try:
        with pymupdf.open(input_path) as doc:
            validate_pdf_embedded_images(doc)
    except DomainError:
        raise
    except (pymupdf.FileDataError, RuntimeError, ValueError) as exc:
        logger.warning("PDF to DOCX worker failed to open PDF: %s", type(exc).__name__)
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        ) from exc


def _handler(request: dict, output_dir: Path) -> dict:
    action = str(request.get("action") or "convert").strip().lower()
    input_path = str(request["input_path"])

    if action == "layout":
        validate_images = bool(request.get("validate_images", False))
        include_scanned_pages = bool(request.get("include_scanned_pages"))
        layout, images_validated, scanned_pages = _classify_pdf_text_layout_with_status(
            input_path,
            validate_images=validate_images,
            include_scanned_pages=include_scanned_pages,
        )
        payload: dict[str, object] = {
            "layout": layout,
            "images_validated": images_validated,
        }
        if include_scanned_pages:
            payload["scanned_pages"] = scanned_pages
        return payload

    if action == "validate_images":
        _open_and_validate_images(input_path)
        return {"validated": True}

    if action == "convert":
        if bool(request.get("validate_images", True)):
            _open_and_validate_images(input_path)
        from pdf2docx import Converter

        output_path = output_dir / "output.docx"
        converter_ocr = int(request.get("converter_ocr", 0))
        cv = Converter(input_path)
        try:
            cv.convert(str(output_path), start=0, end=None, ocr=converter_ocr)
        finally:
            cv.close()
        return {"artifacts": {"docx": "output.docx"}}

    raise InvalidRequest(f"Unsupported PDF to DOCX worker action: {action!r}.")


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
