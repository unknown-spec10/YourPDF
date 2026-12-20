"""PyMuPDF page-text and word extraction for PDF comparison.

Imported only by ``app.workers.pdf_compare_worker`` (and tests). The parent task and the
router never load PyMuPDF.
"""

from __future__ import annotations

import time

import pymupdf

from app.errors import InvalidRequest
from app.limits import validate_source_pages
from app.tasks.pdf.compare import align
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.textlayer import page_is_scanned

# A page rewritten end to end is one rect per line. This cap keeps a pathological pair from
# growing the JSON body past the host's response cap.
MAX_DIFF_RECTS = 20_000
MAX_DIFF_CHANGES = 5_000


def _open_unlocked(
    path: str,
    *,
    field: str | None = None,
    label: str = "This PDF",
) -> pymupdf.Document:
    try:
        doc = pymupdf.open(path)
    except Exception:
        # Corrupt bytes reached the worker as an unhandled FileDataError and returned a 500;
        # match sibling PDF tools that answer 422 CORRUPT_PDF with slot attribution.
        raise InvalidRequest(
            f"{label} could not be read as a PDF. It may be corrupt or truncated.",
            status_code=422,
            code="CORRUPT_PDF",
            field=field,
        )
    if doc.needs_pass and not doc.authenticate(""):
        doc.close()
        raise EncryptedPdf(
            f"Unlock {label} before comparing it.",
            field=field,
        )
    return doc


def _collect_pages(
    doc: pymupdf.Document,
    deadline: float,
) -> tuple[list[str], list[int], bool]:
    """Plain text per page, plus the pages that are raw scans.

    ``page_is_scanned`` is expensive (it inspects the text trace), so it only runs on pages
    whose plain-text extraction is empty. A non-empty text layer — visible or an OCR layer —
    already proves the page is not a raw scan.
    """
    texts: list[str] = []
    scanned: list[int] = []
    for page in doc:
        if time.monotonic() >= deadline:
            return texts, scanned, True
        text = page.get_text("text") or ""
        texts.append(text)
        if not text.strip() and page_is_scanned(page):
            scanned.append(page.number)
    return texts, scanned, False


def _page_words(page: pymupdf.Page) -> tuple[list[align.WordToken], float, float]:
    """Words in visual coordinates, already rotated into the page's displayed orientation."""
    rect = page.rect
    matrix = page.rotation_matrix
    tokens: list[align.WordToken] = []
    for raw in page.get_text("words"):
        x0, y0, x1, y1, text, block_no, line_no = raw[:7]
        rotated = pymupdf.Rect(x0, y0, x1, y1) * matrix
        tokens.append(
            align.WordToken(
                text=str(text),
                x0=float(rotated.x0),
                y0=float(rotated.y0),
                x1=float(rotated.x1),
                y1=float(rotated.y1),
                line=(int(block_no), int(line_no)),
            )
        )
    return tokens, float(rect.width), float(rect.height)


def _truncate_to_common_prefix(
    texts_a: list[str],
    texts_b: list[str],
    scanned_a: list[int],
    scanned_b: list[int],
) -> tuple[list[str], list[str], list[int], list[int]]:
    """When the scan budget stops mid-document, compare only the prefix both sides read.

    Otherwise the unread tail of one document would be reported as every page deleted.
    """
    length = min(len(texts_a), len(texts_b))
    return (
        texts_a[:length],
        texts_b[:length],
        [page for page in scanned_a if page < length],
        [page for page in scanned_b if page < length],
    )


def compare_text(
    input_a: str,
    input_b: str,
    *,
    page_offset: int = 0,
    page_limit: int = 50,
    max_pages: int = 300,
    time_budget_sec: float = 50.0,
) -> dict:
    """Compare two PDFs and return the JSON body for ``POST /compare/text``."""
    started = time.monotonic()
    deadline = started + time_budget_sec if time_budget_sec > 0 else float("inf")

    doc_a = _open_unlocked(input_a, field="file_a", label="Original PDF")
    try:
        doc_b = _open_unlocked(input_b, field="file_b", label="Modified PDF")
    except Exception:
        doc_a.close()
        raise
    try:
        validate_source_pages(doc_a.page_count, limit=max_pages)
        validate_source_pages(doc_b.page_count, limit=max_pages)

        texts_a, scanned_a, timed_a = _collect_pages(doc_a, deadline)
        texts_b, scanned_b, timed_b = _collect_pages(doc_b, deadline)
        timed_out = timed_a or timed_b

        if timed_out and (not texts_a or not texts_b):
            pairs: list[align.PagePair] = []
        else:
            if timed_out:
                texts_a, texts_b, scanned_a, scanned_b = _truncate_to_common_prefix(
                    texts_a, texts_b, scanned_a, scanned_b
                )
            pairs = align.align_pages(texts_a, texts_b)

        def scanned_ratio(pages: int, scanned: list[int]) -> float:
            return len(scanned) / pages if pages else 0.0

        recommended_mode = (
            "visual"
            if scanned_ratio(len(texts_a), scanned_a) >= 0.5
            or scanned_ratio(len(texts_b), scanned_b) >= 0.5
            else "text"
        )

        start = max(0, page_offset)
        window = pairs[start : start + page_limit]
        processed: list[dict] = []
        summary = {
            "added": 0,
            "removed": 0,
            "inserted_pages": 0,
            "deleted_pages": 0,
        }
        rect_count = 0
        change_count = 0
        truncated = False
        window_timed_out = False

        for pair in window:
            if time.monotonic() >= deadline:
                window_timed_out = True
                break

            if pair.page_a is None:
                summary["inserted_pages"] += 1
                processed.append(
                    {
                        "page_a": None,
                        "page_b": pair.page_b,
                        "status": align.STATUS_INSERTED,
                        "diffs_a": [],
                        "diffs_b": [],
                        "changes": [],
                    }
                )
                continue

            if pair.page_b is None:
                summary["deleted_pages"] += 1
                processed.append(
                    {
                        "page_a": pair.page_a,
                        "page_b": None,
                        "status": align.STATUS_DELETED,
                        "diffs_a": [],
                        "diffs_b": [],
                        "changes": [],
                    }
                )
                continue

            if pair.status == align.STATUS_SAME:
                processed.append(
                    {
                        "page_a": pair.page_a,
                        "page_b": pair.page_b,
                        "status": align.STATUS_SAME,
                        "diffs_a": [],
                        "diffs_b": [],
                        "changes": [],
                    }
                )
                continue

            words_a, width_a, height_a = _page_words(doc_a[pair.page_a])
            words_b, width_b, height_b = _page_words(doc_b[pair.page_b])
            diff = align.diff_words(
                words_a,
                words_b,
                width_a=width_a,
                height_a=height_a,
                width_b=width_b,
                height_b=height_b,
                page_a=pair.page_a,
                page_b=pair.page_b,
            )

            diffs_a = diff["diffs_a"]
            diffs_b = diff["diffs_b"]
            changes = diff["changes"]
            available = MAX_DIFF_RECTS - rect_count
            if available <= 0:
                if diffs_a or diffs_b:
                    truncated = True
                diffs_a, diffs_b = [], []
            elif len(diffs_a) + len(diffs_b) > available:
                truncated = True
                diffs_a = diffs_a[:available]
                diffs_b = diffs_b[: max(0, available - len(diffs_a))]
            rect_count += len(diffs_a) + len(diffs_b)

            # Drop any change entries whose highlight box was truncated by MAX_DIFF_RECTS.
            changes = [
                change
                for change in changes
                if (change["kind"] == "removed" and change["rect_index"] < len(diffs_a))
                or (change["kind"] == "added" and change["rect_index"] < len(diffs_b))
            ]

            available_changes = MAX_DIFF_CHANGES - change_count
            if available_changes <= 0:
                if changes:
                    truncated = True
                changes = []
            elif len(changes) > available_changes:
                truncated = True
                changes = changes[:available_changes]
            change_count += len(changes)

            summary["added"] += diff["added"]
            summary["removed"] += diff["removed"]
            changed = diff["added"] > 0 or diff["removed"] > 0
            processed.append(
                {
                    "page_a": pair.page_a,
                    "page_b": pair.page_b,
                    "status": align.STATUS_CHANGED if changed else align.STATUS_SAME,
                    "diffs_a": diffs_a,
                    "diffs_b": diffs_b,
                    "changes": changes,
                }
            )

        total_pairs = len(pairs)
        # A timeout during the word window means the next request must resume after the pairs
        # actually returned, not after the requested window size.
        reported_limit = len(processed) if window_timed_out else page_limit
        body = {
            "recommended_mode": recommended_mode,
            "page_count_a": doc_a.page_count,
            "page_count_b": doc_b.page_count,
            "total_pairs": total_pairs,
            "page_offset": start,
            "page_limit": reported_limit,
            "has_more": start + len(processed) < total_pairs,
            "timed_out": timed_out or window_timed_out,
            "truncated": truncated,
            "summary": summary,
            "pairs": processed,
        }
        return body
    finally:
        doc_a.close()
        doc_b.close()
