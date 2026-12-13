"""PyMuPDF redaction worker implementation. Imported only in the child process."""

from __future__ import annotations

import io
import logging
import os
import re
import time
from typing import Any

import pymupdf

from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.redact import pii
from app.tasks.pdf.textlayer import page_is_scanned

logger = logging.getLogger(__name__)

__all__ = ["EncryptedPdf", "detect_pii", "apply_redactions"]


def _open_unlocked(path: str) -> pymupdf.Document:
    return open_unlocked(path)


def detect_pii(
    input_path: str,
    *,
    categories: list[str],
    custom_terms: list[str],
    whole_word: bool = False,
    case_sensitive: bool = False,
    use_regex: bool = False,
    max_pages: int = 300,
    max_matches: int = pii.MAX_PII_MATCHES,
    time_budget_sec: float = 50.0,
) -> dict:
    compiled_custom_patterns: list[Any] = []
    for term in custom_terms:
        if not term:
            continue
        try:
            compiled_custom_patterns.append(
                pii.compile_custom_pattern(
                    term,
                    whole_word=whole_word,
                    case_sensitive=case_sensitive,
                    use_regex=use_regex,
                )
            )
        except (re.error, pii.RegexCompileError) as exc:
            raise InvalidRequest(
                f"Invalid regular expression {term!r}: {pii.format_regex_error(exc)}"
            ) from exc
        except ValueError as exc:
            raise InvalidRequest(f"Regular expression {term!r} is not allowed: {exc}") from exc

    doc = _open_unlocked(input_path)
    started = time.monotonic()

    def budget_exhausted() -> bool:
        return time_budget_sec > 0 and time.monotonic() - started >= time_budget_sec

    try:
        validate_source_pages(doc.page_count, limit=max_pages)

        scanned_pages: list[int] = []
        matches: list[dict] = []
        truncated = False
        timed_out = False
        counter = 0

        for page_index in range(doc.page_count):
            if len(matches) >= max_matches:
                truncated = True
                break
            if budget_exhausted():
                truncated = True
                timed_out = True
                break

            page = doc[page_index]
            # Cheap prefilter: plain text is much cheaper than texttrace/rawdict.
            # Only inspect the text trace when plain text is empty, and only build the
            # char->bbox map for pages that actually contain a candidate.
            plain = page.get_text("text") or ""
            if not plain.strip() and page_is_scanned(page):
                scanned_pages.append(page_index)
                continue
            if not plain:
                continue
            probe = pii.FlatPage(plain, [], [])
            candidates, _ = pii.find_matches(
                probe,
                categories,
                custom_terms,
                whole_word=whole_word,
                case_sensitive=case_sensitive,
                use_regex=use_regex,
                compiled_custom_patterns=compiled_custom_patterns,
                should_stop=budget_exhausted,
                max_matches=1,
            )
            if budget_exhausted():
                truncated = True
                timed_out = True
                break
            if not candidates:
                continue

            # Dense pages are disproportionately expensive in rawdict. Span boxes still
            # give correct line-level redaction rectangles after normalization.
            if len(plain) > 4000:
                flat = pii.flatten_dict(page.get_text("dict"))
            else:
                flat = pii.flatten_rawdict(page.get_text("rawdict"))
            if budget_exhausted():
                truncated = True
                timed_out = True
                break
            found, page_truncated = pii.find_matches(
                flat,
                categories,
                custom_terms,
                whole_word=whole_word,
                case_sensitive=case_sensitive,
                use_regex=use_regex,
                compiled_custom_patterns=compiled_custom_patterns,
                should_stop=budget_exhausted,
                max_matches=max_matches - len(matches),
            )
            page_timed_out = budget_exhausted()
            for match in found:
                value = flat.text[match.start : match.end]
                rects, bbox = pii.rects_for_range(
                    flat, match.start, match.end, page.rect.width, page.rect.height
                )
                if not rects or bbox is None:
                    continue
                matches.append(
                    {
                        "id": f"m_{counter}",
                        "category": match.category,
                        "preview": pii.mask_preview(match.category, value),
                        "page": page_index,
                        "rects": rects,
                        "bbox": bbox,
                    }
                )
                counter += 1
                if len(matches) >= max_matches:
                    truncated = True
                    break
            if page_timed_out:
                truncated = True
                timed_out = True
                break
            if page_truncated or truncated:
                truncated = True
                break

        elapsed_ms = int((time.monotonic() - started) * 1000)
        logger.info(
            "PII detect file=%s pages=%s matches=%s elapsed_ms=%s timed_out=%s truncated=%s",
            os.path.basename(input_path),
            doc.page_count,
            len(matches),
            elapsed_ms,
            timed_out,
            truncated,
        )
        return {
            "page_count": doc.page_count,
            "scanned_pages": scanned_pages,
            "matches": sorted(
                matches,
                key=lambda item: (
                    item["page"],
                    item["bbox"][1],
                    item["bbox"][0],
                    item["id"],
                ),
            ),
            "truncated": truncated,
            "timed_out": timed_out,
        }
    finally:
        doc.close()


def _smask_image_rects(page: pymupdf.Page) -> list[pymupdf.Rect]:
    """Rects of images on this page that carry a soft mask.

    Collected once per page: the old helper re-enumerated `get_images` + `get_image_rects`
    for every redaction box, which is quadratic on a page with many boxes.
    """
    rects: list[pymupdf.Rect] = []
    try:
        for image in page.get_images(full=True):
            if len(image) < 2 or not image[1]:
                continue
            rects.extend(page.get_image_rects(image[0]))
    except Exception:
        return []
    return rects


def apply_redactions(
    input_path: str,
    *,
    redactions: list[dict],
    strip_metadata: bool,
    fill_color: str,
    max_pages: int = 300,
    output_path: str | None = None,
) -> bytes | dict:
    try:
        fill = pii.parse_hex_color(fill_color)
    except ValueError as exc:
        raise DomainError(str(exc)) from exc

    pages = {}
    for item in redactions:
        pages.setdefault(int(item["page"]), []).append(item)
    validate_source_pages(len(pages), limit=max_pages)

    doc = _open_unlocked(input_path)
    try:
        signatures_invalidated = has_digital_signature_pymupdf(doc, input_path)
        for page_index, items in pages.items():
            if page_index < 0 or page_index >= doc.page_count:
                raise DomainError(f"Page {page_index + 1} is outside this document.")
            page = doc[page_index]
            rects: list[pymupdf.Rect] = []
            for item in items:
                rect = pymupdf.Rect(
                    float(item["x0"]) * page.rect.width,
                    float(item["y0"]) * page.rect.height,
                    float(item["x1"]) * page.rect.width,
                    float(item["y1"]) * page.rect.height,
                )
                page.add_redact_annot(rect, fill=fill)
                rects.append(rect)

            smask_rects = _smask_image_rects(page)
            smask = any(rect.intersects(candidate) for rect in rects for candidate in smask_rects)
            image_mode = (
                pymupdf.PDF_REDACT_IMAGE_REMOVE if smask else pymupdf.PDF_REDACT_IMAGE_PIXELS
            )
            if smask:
                logger.warning(
                    "Redaction page %s: smask overlap; using PDF_REDACT_IMAGE_REMOVE",
                    page_index + 1,
                )
            page.apply_redactions(
                images=image_mode,
                graphics=pymupdf.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                text=pymupdf.PDF_REDACT_TEXT_REMOVE,
            )

            for annot in list(page.annots() or []):
                try:
                    if any(annot.rect.intersects(rect) for rect in rects):
                        page.delete_annot(annot)
                except Exception:
                    logger.warning("Could not delete an annotation on page %s", page_index + 1)

            for link in list(page.get_links() or []):
                try:
                    link_rect = link.get("from")
                    if link_rect is not None and any(
                        pymupdf.Rect(link_rect).intersects(rect) for rect in rects
                    ):
                        page.delete_link(link)
                except Exception:
                    logger.warning("Could not delete a link on page %s", page_index + 1)

            for widget in list(page.widgets()):
                try:
                    if widget.rect.intersects(rects[0]) or any(
                        widget.rect.intersects(rect) for rect in rects
                    ):
                        page.delete_widget(widget)
                except Exception:
                    logger.warning("Could not delete a form widget on page %s", page_index + 1)

        if strip_metadata:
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

        if output_path is not None:
            doc.save(
                output_path,
                garbage=4,
                deflate=True,
                deflate_images=True,
                clean=True,
            )
            return {"signatures_invalidated": signatures_invalidated}

        output = io.BytesIO()
        doc.save(
            output,
            garbage=4,
            deflate=True,
            deflate_images=True,
            clean=True,
        )
        return output.getvalue()
    finally:
        doc.close()
