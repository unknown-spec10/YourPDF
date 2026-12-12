"""Pure page-alignment and word-diff logic for PDF comparison.

Nothing here imports PyMuPDF: page text, word boxes and rotations are handed in by
``engine.py``. That keeps the hard part — how two documents line up and where the words
changed — unit-testable without a PDF or a subprocess.
"""

from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass
from difflib import SequenceMatcher

# Two changed words on the same line closer than this (PDF points) are one highlight box.
# A normal inter-word space is 2-4 pt, so this joins a changed phrase without spanning the
# gap between columns.
MERGE_GAP_PT = 8.0
MAX_SNIPPET_CHARS = 160

STATUS_SAME = "same"
STATUS_CHANGED = "changed"
STATUS_INSERTED = "inserted"
STATUS_DELETED = "deleted"


@dataclass(frozen=True)
class WordToken:
    """One word in visual (top-left origin) page coordinates."""

    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    # (block_no, line_no) from PyMuPDF. Stable within one extraction and enough to decide
    # whether two boxes may be merged.
    line: tuple[int, int]


@dataclass(frozen=True)
class PagePair:
    """One row of the aligned comparison.

    Exactly one side is ``None`` for an inserted or deleted page.
    """

    page_a: int | None
    page_b: int | None
    status: str


_WHITESPACE = re.compile(r"\s+")


def normalize_page_text(text: str) -> str:
    """Collapse line breaks and runs of whitespace, and normalize Unicode forms.

    Page alignment must not treat a reflowed paragraph as a different page. Word-level
    comparison runs on the original words, so this normalization only decides pairing.
    """
    normalized = unicodedata.normalize("NFKC", text or "")
    return _WHITESPACE.sub(" ", normalized).strip()


def align_pages(texts_a: list[str], texts_b: list[str]) -> list[PagePair]:
    """Pair pages with a page-level ``SequenceMatcher``.

    Page texts are normalized here, so reflowed whitespace does not create a false change.
    ``replace`` blocks are paired in order; if one side has more pages than the other, the
    extras become deleted/inserted. That keeps every later page aligned instead of marking
    the whole tail as changed.
    """
    matcher = SequenceMatcher(
        None,
        [normalize_page_text(text) for text in texts_a],
        [normalize_page_text(text) for text in texts_b],
        autojunk=False,
    )
    pairs: list[PagePair] = []

    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for offset in range(i2 - i1):
                pairs.append(PagePair(i1 + offset, j1 + offset, STATUS_SAME))
        elif tag == "replace":
            shared = min(i2 - i1, j2 - j1)
            for offset in range(shared):
                pairs.append(PagePair(i1 + offset, j1 + offset, STATUS_CHANGED))
            for index in range(i1 + shared, i2):
                pairs.append(PagePair(index, None, STATUS_DELETED))
            for index in range(j1 + shared, j2):
                pairs.append(PagePair(None, index, STATUS_INSERTED))
        elif tag == "delete":
            for index in range(i1, i2):
                pairs.append(PagePair(index, None, STATUS_DELETED))
        elif tag == "insert":
            for index in range(j1, j2):
                pairs.append(PagePair(None, index, STATUS_INSERTED))

    return pairs


def _token_text(token: WordToken) -> str:
    return unicodedata.normalize("NFKC", token.text or "").strip()


def _clamp(value: float) -> float:
    return max(0.0, min(1.0, value))


def _normalized_rect(x0: float, y0: float, x1: float, y1: float, width: float, height: float):
    nx0 = _clamp(x0 / width)
    ny0 = _clamp(y0 / height)
    nx1 = _clamp(x1 / width)
    ny1 = _clamp(y1 / height)
    if nx1 <= nx0 or ny1 <= ny0:
        return None
    return [round(nx0, 5), round(ny0, 5), round(nx1, 5), round(ny1, 5)]


def _bound_snippet(words: list[str]) -> str:
    """Join normalized word tokens into a snippet capped at MAX_SNIPPET_CHARS."""
    text = _WHITESPACE.sub(" ", " ".join(word for word in words if word)).strip()
    if len(text) <= MAX_SNIPPET_CHARS:
        return text
    return text[: MAX_SNIPPET_CHARS - 1].rstrip() + "…"


def _rects_for_tokens(
    tokens: list[WordToken],
    width: float,
    height: float,
) -> list[tuple[list[float], str]]:
    """Merge adjacent changed words on one line into tight normalized boxes and snippets."""
    if width <= 0 or height <= 0:
        return []

    merged: list[dict] = []
    for token in tokens:
        if not (math.isfinite(token.x0) and math.isfinite(token.y0)):
            continue
        if token.x1 <= token.x0 or token.y1 <= token.y0:
            continue

        word_text = _token_text(token)
        if merged:
            last = merged[-1]
            if (
                last["line"] == token.line
                and token.x0 - last["x1"] <= MERGE_GAP_PT
                and token.x1 > last["x1"]
            ):
                last["x1"] = max(last["x1"], token.x1)
                last["y0"] = min(last["y0"], token.y0)
                last["y1"] = max(last["y1"], token.y1)
                if word_text:
                    last["words"].append(word_text)
                continue

        merged.append(
            {
                "line": token.line,
                "x0": token.x0,
                "y0": token.y0,
                "x1": token.x1,
                "y1": token.y1,
                "words": [word_text] if word_text else [],
            }
        )

    results: list[tuple[list[float], str]] = []
    for item in merged:
        rect = _normalized_rect(item["x0"], item["y0"], item["x1"], item["y1"], width, height)
        if rect is not None:
            results.append((rect, _bound_snippet(item["words"])))
    return results


def diff_words(
    words_a: list[WordToken],
    words_b: list[WordToken],
    *,
    width_a: float,
    height_a: float,
    width_b: float,
    height_b: float,
    page_a: int | None = None,
    page_b: int | None = None,
) -> dict:
    """Word-level diff for one aligned page pair.

    Returns normalized boxes for both sides, bounded change snippets linked by rect index,
    and the number of tokens added and removed.
    """
    tokens_a = [_token_text(token) for token in words_a]
    tokens_b = [_token_text(token) for token in words_b]
    matcher = SequenceMatcher(None, tokens_a, tokens_b, autojunk=False)

    diffs_a: list[list[float]] = []
    diffs_b: list[list[float]] = []
    changes: list[dict] = []
    added = 0
    removed = 0

    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        if tag in {"replace", "delete"}:
            removed += max(0, i2 - i1)
            for rect, snippet in _rects_for_tokens(words_a[i1:i2], width_a, height_a):
                rect_index = len(diffs_a)
                diffs_a.append(rect)
                changes.append(
                    {
                        "kind": "removed",
                        "text": snippet,
                        "page_a": page_a,
                        "page_b": page_b,
                        "rect_index": rect_index,
                    }
                )
        if tag in {"replace", "insert"}:
            added += max(0, j2 - j1)
            for rect, snippet in _rects_for_tokens(words_b[j1:j2], width_b, height_b):
                rect_index = len(diffs_b)
                diffs_b.append(rect)
                changes.append(
                    {
                        "kind": "added",
                        "text": snippet,
                        "page_a": page_a,
                        "page_b": page_b,
                        "rect_index": rect_index,
                    }
                )

    return {
        "diffs_a": diffs_a,
        "diffs_b": diffs_b,
        "changes": changes,
        "added": added,
        "removed": removed,
    }
