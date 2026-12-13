"""Pure PII detection and rawdict-to-rect mapping.

No PyMuPDF imports: the engine passes the `rawdict` structure in, and this module is cheap to
unit-test. Character boxes stay in PDF visual coordinates until `rects_for_range` normalizes
them against `page.rect`.
"""

from __future__ import annotations

import bisect
import ipaddress
import re
from collections.abc import Callable
from dataclasses import dataclass

try:  # Python 3.12 still ships the sre_* modules; 3.13+ moved them under re.
    import sre_constants
    import sre_parse
except ImportError:  # pragma: no cover - depends on interpreter version
    from re import (
        _constants as sre_constants,  # type: ignore[attr-defined]
        _parser as sre_parse,  # type: ignore[attr-defined]
    )

from app.limits import MAX_PII_MATCHES

CATEGORIES = ("email", "phone", "credit_card", "ssn", "aadhaar", "pan", "ip")
SEARCH_ORDER = ("custom", "email", "credit_card", "ssn", "aadhaar", "pan", "ip", "phone")

_EMAIL = re.compile(r"(?<![\w.+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}(?![\w.-])", re.IGNORECASE)
_SSN = re.compile(r"(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)")
_PAN = re.compile(r"(?<![A-Z0-9])[A-Z]{5}[0-9]{4}[A-Z](?![A-Z0-9])")
_IPV4 = re.compile(r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])")
_IPV6 = re.compile(r"(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Fa-f:])")
_PHONE = re.compile(r"\+?\d{7,15}")
_CARD = re.compile(r"\d{13,19}")
# Keep the usual 4-4-4 grouping so a +91 phone number is not mistaken for Aadhaar.
_AADHAAR = re.compile(r"(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)")

_DROP_FOR_NUMBER = set(" -().\n\r\u2010\u2011\u2013\u2014")


@dataclass(frozen=True)
class RawMatch:
    category: str
    start: int
    end: int


@dataclass
class FlatPage:
    text: str
    bboxes: list[tuple[float, float, float, float] | None]
    line_ids: list[int]


def flatten_dict(rawdict: dict) -> FlatPage:
    """Fast span-level map for dense pages.

    `rawdict` is character-level and tight, but it is an order of magnitude more expensive
    on very dense pages. `dict` gives span bboxes; we still map every character and group
    the final match by line, so the redaction rects remain line-level and accurate.
    """
    chars: list[str] = []
    boxes: list[tuple[float, float, float, float] | None] = []
    line_ids: list[int] = []
    line_id = 0

    for block in rawdict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            wrote_line = False
            for span in line.get("spans", []):
                text = str(span.get("text") or "")
                bbox = span.get("bbox")
                box = tuple(float(v) for v in bbox) if bbox else None
                for char in text:
                    chars.append(char)
                    boxes.append(box)
                    line_ids.append(line_id)
                    wrote_line = True
            if wrote_line:
                chars.append("\n")
                boxes.append(None)
                line_ids.append(line_id)
                line_id += 1

    return FlatPage("".join(chars), boxes, line_ids)


def flatten_rawdict(rawdict: dict) -> FlatPage:
    """Build a page string plus a char-index -> bbox/line map.

    Newlines are synthetic separators with no bbox. They let a regex span a line wrap
    without pretending there is a visible rectangle across the whole gap.
    """
    chars: list[str] = []
    boxes: list[tuple[float, float, float, float] | None] = []
    line_ids: list[int] = []
    line_id = 0

    for block in rawdict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            wrote_line = False
            for span in line.get("spans", []):
                for char in span.get("chars", []):
                    value = str(char.get("c") or "")
                    if not value:
                        continue
                    bbox = char.get("bbox")
                    chars.append(value)
                    boxes.append(tuple(float(v) for v in bbox) if bbox else None)
                    line_ids.append(line_id)
                    wrote_line = True
            if wrote_line:
                chars.append("\n")
                boxes.append(None)
                line_ids.append(line_id)
                line_id += 1

    return FlatPage("".join(chars), boxes, line_ids)


def normalize_with_map(text: str, drop: set[str]) -> tuple[str, list[int]]:
    """Remove separators while retaining original character indexes."""
    out: list[str] = []
    index_map: list[int] = []
    for index, char in enumerate(text):
        if char in drop:
            continue
        out.append(char)
        index_map.append(index)
    return "".join(out), index_map


def _luhn(digits: str) -> bool:
    if not digits.isdigit() or not 13 <= len(digits) <= 19:
        return False
    total = 0
    parity = len(digits) % 2
    for index, char in enumerate(digits):
        value = int(char)
        if index % 2 == parity:
            value *= 2
            if value > 9:
                value -= 9
        total += value
    return total % 10 == 0


def _ip_valid(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
        return True
    except ValueError:
        return False


def _overlaps(start: int, end: int, occupied: list[tuple[int, int]]) -> bool:
    idx = bisect.bisect_right(occupied, (start, end))
    if idx > 0 and occupied[idx - 1][1] > start:
        return True
    if idx < len(occupied) and occupied[idx][0] < end:
        return True
    return False


def _trim_at_line_break(text: str, start: int, end: int, drop: set[str], validate) -> int:
    """Stop a numeric match at a line break once it already validates.

    Matching runs on text with separators (including newlines) removed, so a phone number at
    the end of a line absorbs the first digit of the next one ("...45671" + "1. Summary"
    reads as a 13-digit run) and paints a box on a heading. Trimming at the break keeps
    genuinely wrapped numbers — a card split over two lines is still invalid at the break and
    is allowed to continue.
    """
    for index in range(start, end):
        if text[index] != "\n":
            continue
        prefix = "".join(char for char in text[start:index] if char not in drop)
        if prefix and validate(prefix):
            return index
    return end


def _find_normalized(
    text: str,
    pattern: re.Pattern[str],
    drop: set[str],
    validate,
    limit: int = 0,
    precomputed: tuple[str, list[int]] | None = None,
) -> list[tuple[int, int]]:
    normalized, index_map = (
        precomputed if precomputed is not None else normalize_with_map(text, drop)
    )
    found: list[tuple[int, int]] = []
    for match in pattern.finditer(normalized):
        value = normalized[match.start() : match.end()]
        if not validate(value):
            continue
        original_start = index_map[match.start()]
        original_end = index_map[match.end() - 1] + 1
        found.append(
            (
                original_start,
                _trim_at_line_break(text, original_start, original_end, drop, validate),
            )
        )
        if limit and len(found) >= limit:
            break
    return found


def _take(iterable, limit: int) -> list:
    result = []
    for item in iterable:
        result.append(item)
        if limit and len(result) >= limit:
            break
    return result


_REPEAT_OPS = frozenset({sre_constants.MAX_REPEAT, sre_constants.MIN_REPEAT})


def _subtree_has_repeat(parsed) -> bool:
    """True when any repeat operator appears anywhere inside a parsed subpattern."""
    for op, arg in parsed:
        if op in _REPEAT_OPS:
            return True
        if op is sre_constants.SUBPATTERN and _subtree_has_repeat(arg[-1]):
            return True
        if op is sre_constants.BRANCH and any(_subtree_has_repeat(b) for b in arg[1]):
            return True
        if op is sre_constants.ATOMIC_GROUP and _subtree_has_repeat(arg):
            return True
    return False


def _has_nested_repeat(parsed) -> bool:
    """True when a repeat with ``hi != 1`` wraps a body containing another repeat.

    ``(a+)+``, ``(x+x+)+y`` and friends backtrack catastrophically inside a single
    ``finditer`` call, where no between-patterns budget check can interrupt them.
    Python's ``re`` has no per-call timeout, so such shapes are refused up front.
    """
    for op, arg in parsed:
        if op in _REPEAT_OPS:
            _lo, hi, sub = arg
            if hi != 1 and _subtree_has_repeat(sub):
                return True
            if _has_nested_repeat(sub):
                return True
        elif op is sre_constants.SUBPATTERN:
            if _has_nested_repeat(arg[-1]):
                return True
        elif op is sre_constants.BRANCH:
            if any(_has_nested_repeat(branch) for branch in arg[1]):
                return True
        elif op is sre_constants.ATOMIC_GROUP:
            if _has_nested_repeat(arg):
                return True
    return False


def reject_nested_quantifiers(term: str, flags: int) -> None:
    """Raise ``ValueError`` for user regexes with catastrophic-backtracking shapes."""
    parsed = sre_parse.parse(term, flags)
    if _has_nested_repeat(parsed):
        raise ValueError(
            "nested quantifiers (a quantified group containing another quantifier) "
            "can hang the matcher; simplify the pattern"
        )


def compile_custom_pattern(
    term: str,
    *,
    whole_word: bool = False,
    case_sensitive: bool = False,
    use_regex: bool = False,
) -> re.Pattern[str]:
    """Compile a custom search term into a regex with optional match-mode flags."""
    body = term if use_regex else re.escape(term)
    flags = 0 if case_sensitive else re.IGNORECASE
    if use_regex:
        reject_nested_quantifiers(term, flags)
    if whole_word:
        body = rf"(?<!\w)(?:{body})(?!\w)"
    return re.compile(body, flags)


def find_matches(
    page: FlatPage,
    categories: tuple[str, ...] | list[str],
    custom_terms: list[str],
    *,
    whole_word: bool = False,
    case_sensitive: bool = False,
    use_regex: bool = False,
    compiled_custom_patterns: list[re.Pattern[str]] | None = None,
    should_stop: Callable[[], bool] | None = None,
    max_matches: int = MAX_PII_MATCHES,
    max_candidates: int = 2000,
) -> tuple[list[RawMatch], bool]:
    """Return non-overlapping matches in priority order, capped at ``max_matches``."""
    allowed = set(CATEGORIES)
    requested = [category for category in categories if category in allowed]
    occupied: list[tuple[int, int]] = []
    matches: list[RawMatch] = []
    truncated = False
    candidate_cap = max_candidates if max_candidates > 0 else 0
    normalized_number: tuple[str, list[int]] | None = None
    custom_patterns = (
        compiled_custom_patterns
        if compiled_custom_patterns is not None
        else [
            compile_custom_pattern(
                term,
                whole_word=whole_word,
                case_sensitive=case_sensitive,
                use_regex=use_regex,
            )
            for term in custom_terms
            if term
        ]
    )

    for category in SEARCH_ORDER:
        if should_stop is not None and should_stop():
            truncated = True
            break
        if category == "custom":
            candidates: list[tuple[int, int]] = []
            stopped_early = False
            for pattern in custom_patterns:
                if should_stop is not None and should_stop():
                    stopped_early = True
                    truncated = True
                    break
                candidates.extend(
                    (match.start(), match.end())
                    for match in _take(pattern.finditer(page.text), candidate_cap)
                )
            if stopped_early and not candidates:
                break
        elif category not in requested:
            continue
        elif category == "email":
            candidates = _take(
                ((m.start(), m.end()) for m in _EMAIL.finditer(page.text)), candidate_cap
            )
        elif category == "ssn":
            candidates = _take(
                ((m.start(), m.end()) for m in _SSN.finditer(page.text)), candidate_cap
            )
        elif category == "pan":
            candidates = _take(
                ((m.start(), m.end()) for m in _PAN.finditer(page.text)), candidate_cap
            )
        elif category == "credit_card":
            if normalized_number is None:
                normalized_number = normalize_with_map(page.text, _DROP_FOR_NUMBER)
            candidates = _find_normalized(
                page.text,
                _CARD,
                _DROP_FOR_NUMBER,
                _luhn,
                limit=candidate_cap,
                precomputed=normalized_number,
            )
        elif category == "aadhaar":
            candidates = _take(
                (
                    (match.start(), match.end())
                    for match in _AADHAAR.finditer(page.text)
                    if len(re.sub(r"\D", "", match.group(0))) == 12
                    and re.sub(r"\D", "", match.group(0))[0] in "23456789"
                ),
                candidate_cap,
            )
        elif category == "phone":
            if normalized_number is None:
                normalized_number = normalize_with_map(page.text, _DROP_FOR_NUMBER)
            candidates = _find_normalized(
                page.text,
                _PHONE,
                _DROP_FOR_NUMBER,
                lambda value: 7 <= len(value.lstrip("+")) <= 15,
                limit=candidate_cap,
                precomputed=normalized_number,
            )
        elif category == "ip":
            candidates = _take(
                (
                    (m.start(), m.end())
                    for m in (*_IPV4.finditer(page.text), *_IPV6.finditer(page.text))
                    if _ip_valid(m.group(0))
                ),
                candidate_cap,
            )
        else:
            continue

        for start, end in sorted(candidates):
            if start >= end or _overlaps(start, end, occupied):
                continue
            if len(matches) >= max_matches:
                truncated = True
                break
            matches.append(RawMatch(category, start, end))
            bisect.insort(occupied, (start, end))
        if truncated:
            break

    return matches, truncated


def rects_for_range(
    page: FlatPage,
    start: int,
    end: int,
    page_width: float,
    page_height: float,
) -> tuple[list[list[float]], list[float] | None]:
    """Group character boxes by line and normalize them against page.rect."""
    by_line: dict[int, list[tuple[float, float, float, float]]] = {}
    for index in range(max(0, start), min(end, len(page.bboxes))):
        bbox = page.bboxes[index]
        if bbox is None:
            continue
        by_line.setdefault(page.line_ids[index], []).append(bbox)

    if not by_line or page_width <= 0 or page_height <= 0:
        return [], None

    rects: list[list[float]] = []
    for line_id in sorted(by_line):
        boxes = by_line[line_id]
        x0 = min(box[0] for box in boxes)
        y0 = min(box[1] for box in boxes)
        x1 = max(box[2] for box in boxes)
        y1 = max(box[3] for box in boxes)
        rects.append(
            [
                max(0.0, min(1.0, x0 / page_width)),
                max(0.0, min(1.0, y0 / page_height)),
                max(0.0, min(1.0, x1 / page_width)),
                max(0.0, min(1.0, y1 / page_height)),
            ]
        )

    union = [
        min(rect[0] for rect in rects),
        min(rect[1] for rect in rects),
        max(rect[2] for rect in rects),
        max(rect[3] for rect in rects),
    ]
    return rects, union


def parse_hex_color(value: str) -> tuple[float, float, float]:
    """Parse #RRGGBB or #RGB into PyMuPDF's 0.0-1.0 fill tuple."""
    text = (value or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", text):
        text = "#" + "".join(char * 2 for char in text[1:])
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", text):
        raise ValueError("fill_color must be a hex color such as #000000.")
    return tuple(int(text[index : index + 2], 16) / 255.0 for index in (1, 3, 5))


def mask_preview(category: str, value: str) -> str:
    text = value.strip()
    if not text:
        return ""
    if category == "email":
        local, _, domain = text.partition("@")
        return f"{local[:1] or '*'}***@{domain}" if domain else "***"
    digits = re.sub(r"\D", "", text)
    if category in {"phone", "credit_card", "ssn", "aadhaar"}:
        return f"***{digits[-4:]}" if len(digits) >= 4 else "***"
    if category == "pan":
        return f"{text[:2]}***{text[-1:]}"
    if category == "ip":
        return "***"
    if len(text) <= 4:
        return "***"
    return f"{text[:1]}***{text[-1:]}"
