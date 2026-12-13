"""Request parsing for the redaction endpoints.

These validators lived in ``routers/pdf.py``, which meant a second consumer (batch mode, a
workflow step) had to import a router's private helpers. They only need ``DomainError``, so they
belong beside the rest of the redaction task and are testable without HTTP.
"""

from __future__ import annotations

import json
import math
import re

from app.errors import InvalidRequest
from app.tasks.pdf.redact.pii import (
    CATEGORIES,
    RegexCompileError,
    compile_custom_pattern,
    format_regex_error,
)

MAX_REDACTIONS = 500
MAX_CUSTOM_TERMS = 20
MAX_CUSTOM_TERM_LENGTH = 200


def json_array(value: str, field: str, *, max_items: int) -> list:
    if not value or not value.strip():
        return []
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError as exc:
        raise InvalidRequest(f"{field} must be a JSON array.") from exc
    if not isinstance(parsed, list):
        raise InvalidRequest(f"{field} must be a JSON array.")
    if len(parsed) > max_items:
        raise InvalidRequest(f"{field} may contain at most {max_items} items.")
    return parsed


def parse_categories(
    raw: str,
    custom_terms_raw: str,
    whole_word: bool = False,
    case_sensitive: bool = False,
    use_regex: bool = False,
) -> tuple[list[str], list[str]]:
    """Validate the PII category/term selection. Allowlist only, never a raw form value."""
    categories = json_array(raw, "categories", max_items=len(CATEGORIES))
    categories = [str(item) for item in categories]
    unknown = sorted(set(categories) - set(CATEGORIES))
    if unknown:
        raise InvalidRequest(f"Unknown PII categorie(s): {', '.join(unknown)}.")
    categories = list(dict.fromkeys(categories))

    terms = json_array(custom_terms_raw, "custom_terms", max_items=MAX_CUSTOM_TERMS)
    cleaned_terms: list[str] = []
    for term in terms:
        text = str(term).strip()
        if not text:
            continue
        if len(text) > MAX_CUSTOM_TERM_LENGTH:
            raise InvalidRequest(
                f"Each custom term must be {MAX_CUSTOM_TERM_LENGTH} characters or fewer."
            )
        cleaned_terms.append(text)
    cleaned_terms = list(dict.fromkeys(cleaned_terms))

    if use_regex:
        for term in cleaned_terms:
            try:
                compile_custom_pattern(
                    term,
                    whole_word=whole_word,
                    case_sensitive=case_sensitive,
                    use_regex=True,
                )
            except (re.error, RegexCompileError) as exc:
                raise InvalidRequest(
                    f"Invalid regular expression {term!r}: {format_regex_error(exc)}"
                ) from exc
            except ValueError as exc:
                raise InvalidRequest(f"Regular expression {term!r} is not allowed: {exc}") from exc

    if not categories and not cleaned_terms:
        raise InvalidRequest("Choose at least one PII category or custom term.")
    return categories, cleaned_terms


def parse_redactions(raw: str) -> list[dict]:
    """Normalised (0-1) boxes, validated so the engine never sees a nonsense geometry."""
    items = json_array(raw, "redactions", max_items=MAX_REDACTIONS)
    if not items:
        raise InvalidRequest("At least one redaction box is required.")

    parsed: list[dict] = []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise InvalidRequest(f"redactions[{index}] must be an object.")
        page = item.get("page")
        if isinstance(page, bool) or not isinstance(page, int) or page < 0:
            raise InvalidRequest(f"redactions[{index}].page must be a non-negative integer.")
        try:
            x0, y0, x1, y1 = (float(item[key]) for key in ("x0", "y0", "x1", "y1"))
        except (KeyError, TypeError, ValueError) as exc:
            raise InvalidRequest(f"redactions[{index}] coordinates must be numbers.") from exc
        if not all(math.isfinite(value) for value in (x0, y0, x1, y1)):
            raise InvalidRequest(f"redactions[{index}] coordinates must be finite.")
        if not (0.0 <= x0 < x1 <= 1.0 and 0.0 <= y0 < y1 <= 1.0):
            raise InvalidRequest(f"redactions[{index}] must be normalized 0-1 with x0<x1, y0<y1.")
        parsed.append({"page": page, "x0": x0, "y0": y0, "x1": x1, "y1": y1})
    return parsed
