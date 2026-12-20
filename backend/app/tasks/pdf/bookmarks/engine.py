"""PyMuPDF bookmark inspection, heading detection, and TOC writing engine.

Imported only inside the child worker process (``app.workers.pdf_bookmarks_worker``).
"""

from __future__ import annotations

import logging
import re
from collections import Counter

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_pymupdf
from app.tasks.pdf.bookmarks.spec import (
    MAX_BOOKMARKS,
    MAX_TITLE_LENGTH,
    sanitize_bookmark_title,
)
from app.tasks.pdf.encrypted import EncryptedPdf, open_unlocked
from app.tasks.pdf.pymupdf_io import save_document
from app.tasks.pdf.pymupdf_text import extract_text_dict

logger = logging.getLogger(__name__)

__all__ = ["EncryptedPdf", "inspect_bookmarks", "apply_bookmarks"]

_MAX_DETECTED_HEADINGS = 200
_MAX_HEADING_SCAN_PAGES = 120
_MAX_HEADING_SCAN_LINES = 12_000
_MAX_HEADING_BLOCKS_PER_PAGE = 2_000
_MAX_HEADING_SPANS_PER_LINE = 64
_WHITESPACE_RE = re.compile(r"\s+")
_NUMERIC_OR_PUNCT_RE = re.compile(r"^[\d\s.,:/\-–—()\[\]]+$")


def _normalize_hierarchy(items: list[dict[str, int | str]]) -> list[dict[str, int | str]]:
    """Ensure levels satisfy PyMuPDF TOC rules (first == 1, step <= +1)."""
    normalized: list[dict[str, int | str]] = []
    prev_level = 0
    for item in items:
        level = max(1, int(item["level"]))
        if prev_level == 0:
            level = 1
        elif level > prev_level + 1:
            level = prev_level + 1
        normalized.append(
            {
                "level": level,
                "title": str(item["title"]),
                "page": int(item["page"]),
            }
        )
        prev_level = level
    return normalized


def _read_existing_bookmarks(doc: pymupdf.Document) -> list[dict[str, int | str]]:
    """Read the document outline via ``get_toc(simple=False)`` and validate it strictly.

    The editor can only represent plain internal page destinations with bounded titles, so
    external/unsupported destinations and oversized outlines are refused instead of being
    silently coerced and overwritten on save.
    """
    num_pages = doc.page_count
    raw_toc = doc.get_toc(simple=False) or []
    if len(raw_toc) > MAX_BOOKMARKS:
        raise InvalidRequest(
            f"This PDF has more than {MAX_BOOKMARKS:,} existing bookmarks and cannot be edited safely."
        )
    entries: list[dict[str, int | str]] = []

    for idx, item in enumerate(raw_toc, start=1):
        if not isinstance(item, (list, tuple)) or len(item) < 3:
            raise InvalidRequest(f"Existing bookmark #{idx} has an unsupported structure.")
        raw_level, raw_title, raw_page = item[0], item[1], item[2]
        dest = item[3] if len(item) > 3 else None
        if isinstance(dest, dict):
            kind = dest.get("kind")
            if kind is not None:
                try:
                    kind_int = int(kind)
                except (TypeError, ValueError):
                    kind_int = -1
                if kind_int != pymupdf.LINK_GOTO:
                    raise InvalidRequest(
                        f"Existing bookmark #{idx} uses an external or unsupported destination "
                        "and cannot be edited safely."
                    )
            dest_page = dest.get("page")
            if isinstance(dest_page, int) and dest_page < 0:
                raise InvalidRequest(
                    f"Existing bookmark #{idx} uses an external or unsupported destination "
                    "and cannot be edited safely."
                )
        if (
            isinstance(raw_page, bool)
            or not isinstance(raw_page, int)
            or raw_page < 1
            or raw_page > num_pages
        ):
            raise InvalidRequest(
                f"Existing bookmark #{idx} uses an external or unsupported destination "
                "and cannot be edited safely."
            )
        try:
            level = int(raw_level)
        except (TypeError, ValueError) as exc:
            raise InvalidRequest(f"Existing bookmark #{idx} has an unsupported structure.") from exc
        if level < 1:
            raise InvalidRequest(f"Existing bookmark #{idx} has an unsupported structure.")

        title = sanitize_bookmark_title(str(raw_title or ""))
        if not title:
            raise InvalidRequest(f"Existing bookmark #{idx} has an empty title.")
        if len(title) > MAX_TITLE_LENGTH:
            raise InvalidRequest(
                f"Existing bookmark #{idx} title exceeds {MAX_TITLE_LENGTH} characters."
            )
        entries.append({"level": level, "title": title, "page": raw_page})

    return _normalize_hierarchy(entries)


def _detect_heading_candidates(doc: pymupdf.Document) -> list[dict[str, int | str]]:
    """Heuristically extract likely heading candidates from document text styles."""
    num_pages = doc.page_count
    if num_pages <= 0:
        return []

    size_weights: Counter[float] = Counter()
    line_records: list[tuple[int, str, float, bool]] = []
    text_pages: dict[str, set[int]] = {}
    line_budget = _MAX_HEADING_SCAN_LINES

    for page_index in range(min(num_pages, _MAX_HEADING_SCAN_PAGES)):
        page_num = page_index + 1
        try:
            page_dict = extract_text_dict(doc[page_index])
        except Exception:
            continue
        blocks = page_dict.get("blocks", []) if isinstance(page_dict, dict) else []
        stop_scan = False
        for block in blocks[:_MAX_HEADING_BLOCKS_PER_PAGE]:
            if not isinstance(block, dict) or block.get("type") != 0:
                continue
            block_lines = block.get("lines", [])
            if not isinstance(block_lines, list):
                continue
            for line in block_lines:
                if line_budget <= 0:
                    stop_scan = True
                    break
                line_budget -= 1
                spans = line.get("spans", []) if isinstance(line, dict) else []
                if not isinstance(spans, list):
                    spans = []
                parts: list[str] = []
                max_size = 0.0
                bold_chars = 0
                total_chars = 0
                for span in spans[:_MAX_HEADING_SPANS_PER_LINE]:
                    if not isinstance(span, dict):
                        continue
                    text = str(span.get("text") or "")
                    if not text.strip():
                        if parts:
                            parts.append(text)
                        continue
                    parts.append(text)
                    size = float(span.get("size") or 0.0)
                    rounded = round(size * 2.0) / 2.0
                    char_len = len(text.strip())
                    if rounded > 0:
                        size_weights[rounded] += char_len
                    if size > max_size:
                        max_size = size
                    flags = int(span.get("flags") or 0)
                    font_name = str(span.get("font") or "").lower()
                    is_span_bold = bool(flags & 16) or "bold" in font_name
                    if is_span_bold:
                        bold_chars += char_len
                    total_chars += char_len

                if total_chars == 0:
                    continue
                cleaned = _WHITESPACE_RE.sub(" ", sanitize_bookmark_title("".join(parts))).strip()
                if len(cleaned) < 2 or len(cleaned) > 120:
                    continue
                if _NUMERIC_OR_PUNCT_RE.match(cleaned):
                    continue
                is_bold = bold_chars >= (total_chars * 0.6)
                rounded_max = round(max_size * 2.0) / 2.0
                line_records.append((page_num, cleaned, rounded_max, is_bold))
                text_pages.setdefault(cleaned.lower(), set()).add(page_num)
            if stop_scan:
                break
        if stop_scan or line_budget <= 0:
            break

    if not size_weights or not line_records:
        return []

    body_size = size_weights.most_common(1)[0][0]
    repeated_texts = {
        key
        for key, pages in text_pages.items()
        if num_pages >= 5 and len(pages) >= 3 and (len(pages) / num_pages) >= 0.4
    }

    candidates: list[tuple[int, str, float]] = []
    seen_on_page: set[tuple[int, str]] = set()
    for page_num, text, size, is_bold in line_records:
        key = text.lower()
        if key in repeated_texts:
            continue
        is_large = size >= max(body_size * 1.15, body_size + 1.5)
        is_bold_heading = is_bold and size >= body_size * 1.05 and len(text) <= 90
        if not (is_large or is_bold_heading):
            continue
        dedupe_key = (page_num, key)
        if dedupe_key in seen_on_page:
            continue
        seen_on_page.add(dedupe_key)
        candidates.append((page_num, text[:MAX_TITLE_LENGTH], size))
        if len(candidates) >= _MAX_DETECTED_HEADINGS:
            break

    if not candidates:
        return []

    distinct_sizes = sorted({size for _, _, size in candidates}, reverse=True)
    # Cluster up to 3 heading levels by font size.
    size_to_level: dict[float, int] = {}
    for idx, size in enumerate(distinct_sizes):
        size_to_level[size] = min(idx + 1, 3)

    raw_items: list[dict[str, int | str]] = [
        {"level": size_to_level[size], "title": text, "page": page_num}
        for page_num, text, size in candidates
    ]
    return _normalize_hierarchy(raw_items)


def inspect_bookmarks(file_path: str, *, max_pages: int = 300) -> dict:
    """Inspect a PDF's page count, existing outline, signature state, and heading candidates."""
    doc = open_unlocked(file_path)
    try:
        num_pages = doc.page_count
        if num_pages <= 0:
            raise InvalidRequest("This PDF has no pages.")
        validate_source_pages(num_pages, limit=max_pages)
        has_signatures = has_digital_signature_pymupdf(doc, path=file_path)
        bookmarks = _read_existing_bookmarks(doc)
        detected_headings = _detect_heading_candidates(doc)
        return {
            "num_pages": num_pages,
            "has_signatures": has_signatures,
            "bookmarks": bookmarks,
            "detected_headings": detected_headings,
        }
    finally:
        doc.close()


def apply_bookmarks(
    file_path: str,
    *,
    bookmarks: list[dict[str, int | str]],
    max_pages: int = 300,
    output_path: str | None = None,
) -> dict | bytes:
    """Replace the PDF's outline with ``bookmarks`` via PyMuPDF ``set_toc()``."""
    doc = open_unlocked(file_path)
    try:
        num_pages = doc.page_count
        if num_pages <= 0:
            raise InvalidRequest("This PDF has no pages.")
        validate_source_pages(num_pages, limit=max_pages)
        # Refuse to overwrite outlines the editor cannot safely round-trip.
        _read_existing_bookmarks(doc)

        if len(bookmarks) > MAX_BOOKMARKS:
            raise InvalidRequest(f"At most {MAX_BOOKMARKS:,} bookmarks are allowed per document.")

        toc: list[list[int | str]] = []
        prev_level = 0
        for idx, item in enumerate(bookmarks, start=1):
            level = int(item["level"])
            title = sanitize_bookmark_title(str(item["title"]))
            page = int(item["page"])

            if level < 1:
                raise InvalidRequest(f"Bookmark #{idx} level must be a positive integer.")
            if idx == 1 and level != 1:
                raise InvalidRequest("The first bookmark must be at level 1.")
            if idx > 1 and level > prev_level + 1:
                raise InvalidRequest(
                    f"Bookmark #{idx} jumps from level {prev_level} to level {level}. "
                    "Nested bookmarks can increase depth by at most one level at a time."
                )
            if not title:
                raise InvalidRequest(f"Bookmark #{idx} title cannot be empty.")
            if len(title) > MAX_TITLE_LENGTH:
                raise InvalidRequest(
                    f"Bookmark #{idx} title must be {MAX_TITLE_LENGTH} characters or fewer."
                )
            if page < 1 or page > num_pages:
                raise InvalidRequest(
                    f"Bookmark #{idx} targets page {page}, but the document has "
                    f"{num_pages} page{'s' if num_pages != 1 else ''}."
                )

            toc.append([level, title, page])
            prev_level = level

        signatures_invalidated = has_digital_signature_pymupdf(doc, path=file_path)
        doc.set_toc(toc)

        return save_document(
            doc,
            output_path=output_path,
            signatures_invalidated=signatures_invalidated,
            profile="light",
        )
    finally:
        doc.close()
