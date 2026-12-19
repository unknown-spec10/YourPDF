"""Request validation for PDF bookmark editing.

Validated in the parent process before spawning the PyMuPDF worker so malformed
inputs fail fast with 400 ``InvalidRequest`` and never reach the worker.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

from app.errors import InvalidRequest

MAX_BOOKMARKS = 2000
MAX_TITLE_LENGTH = 200
MAX_BOOKMARKS_PAYLOAD_BYTES = 1024 * 1024

_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]+")


def sanitize_bookmark_title(raw: str) -> str:
    """Strip ASCII control characters and surrounding whitespace from a bookmark title."""
    return _CONTROL_CHARS.sub(" ", raw).strip()


@dataclass(frozen=True)
class BookmarkEntry:
    level: int
    title: str
    page: int

    def to_dict(self) -> dict[str, int | str]:
        return {
            "level": self.level,
            "title": self.title,
            "page": self.page,
        }


def _is_strict_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def parse_bookmarks_payload(raw: str | None) -> list[BookmarkEntry]:
    """Parse and validate a JSON array of bookmark entries.

    Enforces PyMuPDF TOC nesting rules (first entry at level 1, each subsequent entry
    increases depth by at most 1), payload caps (max 2,000 bookmarks, max 200-char titles),
    control-character stripping, non-empty titles, and positive target page numbers.
    """
    if raw is None or not raw.strip():
        raise InvalidRequest("bookmarks must be a valid JSON array.")
    if len(raw.encode("utf-8")) > MAX_BOOKMARKS_PAYLOAD_BYTES:
        raise InvalidRequest(
            f"bookmarks exceeds the {MAX_BOOKMARKS_PAYLOAD_BYTES // 1024} KiB payload limit."
        )

    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, RecursionError, OverflowError, ValueError) as exc:
        raise InvalidRequest("bookmarks must be a valid JSON array.") from exc

    if not isinstance(parsed, list):
        raise InvalidRequest("bookmarks must be a JSON array.")

    if len(parsed) > MAX_BOOKMARKS:
        raise InvalidRequest(f"At most {MAX_BOOKMARKS:,} bookmarks are allowed per document.")

    entries: list[BookmarkEntry] = []
    prev_level = 0

    for idx, item in enumerate(parsed, start=1):
        if not isinstance(item, dict):
            raise InvalidRequest(f"Bookmark #{idx} must be an object with level, title, and page.")

        raw_level = item.get("level")
        if not _is_strict_int(raw_level) or raw_level < 1:
            raise InvalidRequest(f"Bookmark #{idx} level must be a positive integer.")

        if idx == 1 and raw_level != 1:
            raise InvalidRequest("The first bookmark must be at level 1.")
        if idx > 1 and raw_level > prev_level + 1:
            raise InvalidRequest(
                f"Bookmark #{idx} jumps from level {prev_level} to level {raw_level}. "
                "Nested bookmarks can increase depth by at most one level at a time."
            )

        raw_title = item.get("title")
        if not isinstance(raw_title, str):
            raise InvalidRequest(f"Bookmark #{idx} title must be a string.")
        cleaned_title = sanitize_bookmark_title(raw_title)
        if not cleaned_title:
            raise InvalidRequest(f"Bookmark #{idx} title cannot be empty.")
        if len(cleaned_title) > MAX_TITLE_LENGTH:
            raise InvalidRequest(
                f"Bookmark #{idx} title must be {MAX_TITLE_LENGTH} characters or fewer."
            )

        raw_page = item.get("page")
        if not _is_strict_int(raw_page) or raw_page < 1:
            raise InvalidRequest(f"Bookmark #{idx} page must be 1 or greater.")

        entries.append(BookmarkEntry(level=raw_level, title=cleaned_title, page=raw_page))
        prev_level = raw_level

    return entries
