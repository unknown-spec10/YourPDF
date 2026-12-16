"""Request validation for PDF metadata editing and sanitization.

Validated in the parent process before spawning the PyMuPDF worker so malformed
inputs fail fast with 400 ``InvalidRequest`` and never reach the PDF trailer.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Literal

from app.errors import InvalidRequest

MetadataMode = Literal["edit", "scrub"]

STANDARD_FIELDS: tuple[str, ...] = (
    "title",
    "author",
    "subject",
    "keywords",
    "creator",
    "producer",
    "creation_date",
    "mod_date",
)

STANDARD_FIELD_SET: frozenset[str] = frozenset(STANDARD_FIELDS)

# PDF /Info dictionary standard keys (case-insensitive collision check for custom keys).
RESERVED_INFO_KEYS_LOWER: frozenset[str] = frozenset(
    {
        "title",
        "author",
        "subject",
        "keywords",
        "creator",
        "producer",
        "creationdate",
        "moddate",
        "trapped",
    }
)

MAX_CUSTOM_ENTRIES = 50
MAX_CUSTOM_KEY_LENGTH = 128
MAX_CUSTOM_VALUE_LENGTH = 1000
MAX_STANDARD_VALUE_LENGTH = 2000

# PDF Name tokens cannot contain whitespace, control characters, or PDF delimiter characters.
_INVALID_PDF_NAME_RE = re.compile(r"[\x00-\x20\x7f-\xff()<>[\]{}/%#]")

_DATE_FIELDS: frozenset[str] = frozenset({"creation_date", "mod_date"})
_DATE_FIELD_LABELS: dict[str, str] = {
    "creation_date": "creation date",
    "mod_date": "modification date",
}

# ISO 32000-1 §7.9.4 PDF date: D:YYYY[MM[DD[HH[mm[SS]]]]][Z | ±HH['mm']]
_PDF_DATE_RE = re.compile(
    r"^D:(?P<year>\d{4})"
    r"(?:(?P<month>\d{2})"
    r"(?:(?P<day>\d{2})"
    r"(?:(?P<hour>\d{2})"
    r"(?:(?P<minute>\d{2})"
    r"(?:(?P<second>\d{2}))?)?)?)?)?"
    r"(?:(?P<z>Z)|(?P<sign>[+-])(?P<tz_hour>\d{2})(?:'?(?P<tz_min>\d{2})'?)?)?$",
    re.IGNORECASE,
)


def _parse_metadata_datetime(raw: str) -> datetime | None:
    """Parse a PDF ``D:`` date or ISO 8601 timestamp into a ``datetime``, or ``None``."""
    text = raw.strip()
    if not text:
        return None

    pdf_match = _PDF_DATE_RE.match(text)
    if pdf_match:
        year = int(pdf_match.group("year"))
        month = int(pdf_match.group("month") or 1)
        day = int(pdf_match.group("day") or 1)
        hour = int(pdf_match.group("hour") or 0)
        minute = int(pdf_match.group("minute") or 0)
        second = int(pdf_match.group("second") or 0)

        tzinfo: timezone | None = None
        if pdf_match.group("z"):
            tzinfo = timezone.utc
        elif pdf_match.group("sign"):
            tz_hour = int(pdf_match.group("tz_hour"))
            tz_min = int(pdf_match.group("tz_min") or 0)
            if tz_hour > 23 or tz_min > 59:
                return None
            delta = timedelta(hours=tz_hour, minutes=tz_min)
            if pdf_match.group("sign") == "-":
                delta = -delta
            tzinfo = timezone(delta)

        try:
            return datetime(year, month, day, hour, minute, second, tzinfo=tzinfo)
        except ValueError:
            return None

    # Fall back to ISO 8601 parsing (Python 3.11+ handles trailing 'Z').
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    # PDF date offsets are whole minutes (HH'mm'); reject ISO offsets carrying seconds
    # instead of silently truncating/rounding them when formatting the PDF D: value.
    offset = dt.utcoffset()
    if offset is not None and offset.total_seconds() % 60 != 0:
        return None
    return dt


def _format_pdf_date(dt: datetime) -> str:
    base = dt.strftime("D:%Y%m%d%H%M%S")
    if dt.tzinfo is None:
        return base
    offset = dt.utcoffset()
    if offset is None or offset == timedelta(0):
        return f"{base}Z"
    total_minutes = int(offset.total_seconds() // 60)
    sign = "+" if total_minutes >= 0 else "-"
    abs_minutes = abs(total_minutes)
    tz_h, tz_m = divmod(abs_minutes, 60)
    return f"{base}{sign}{tz_h:02d}'{tz_m:02d}'"


def normalize_pdf_date(raw: str, *, field_key: str) -> str:
    """Validate and normalize a date field to PDF ``D:YYYYMMDDHHmmSS...`` format."""
    text = raw.strip()
    if not text:
        return ""
    dt = _parse_metadata_datetime(text)
    if dt is None:
        label = _DATE_FIELD_LABELS.get(field_key, field_key)
        raise InvalidRequest(f"Invalid {label}. Choose a valid date and time.")
    return _format_pdf_date(dt)


def pdf_date_to_iso8601(raw: str) -> str:
    """Convert a PDF ``D:`` or ISO 8601 date string to ISO 8601 for XMP packets.

    Unparseable legacy strings are returned untouched so unedited files are never blocked.
    """
    text = raw.strip()
    if not text:
        return ""
    dt = _parse_metadata_datetime(text)
    if dt is None:
        return raw
    iso = dt.replace(microsecond=0).isoformat()
    if iso.endswith("+00:00"):
        return f"{iso[:-6]}Z"
    return iso


@dataclass(frozen=True)
class MetadataApplySpec:
    mode: MetadataMode
    standard_fields: dict[str, str]
    custom_fields: dict[str, str]
    clear_xmp: bool


def parse_mode(raw: str) -> MetadataMode:
    mode = (raw or "").strip().lower()
    if mode == "edit":
        return "edit"
    if mode == "scrub":
        return "scrub"
    raise InvalidRequest("Invalid mode. Choose 'edit' or 'scrub'.")


def _parse_json_object(raw: str | None, field: str) -> dict:
    if not raw or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise InvalidRequest(f"{field} must be a JSON object.") from exc
    if not isinstance(parsed, dict):
        raise InvalidRequest(f"{field} must be a JSON object.")
    return parsed


def parse_standard_fields(raw: str | None) -> dict[str, str]:
    parsed = _parse_json_object(raw, "standard_fields")
    unknown = sorted(set(parsed.keys()) - STANDARD_FIELD_SET)
    if unknown:
        raise InvalidRequest(f"Unknown standard metadata field(s): {', '.join(unknown)}.")

    cleaned: dict[str, str] = {}
    for key, value in parsed.items():
        if value is None:
            cleaned[key] = ""
            continue
        if not isinstance(value, str):
            raise InvalidRequest(f"standard_fields.{key} must be a string.")
        if "\x00" in value:
            raise InvalidRequest(f"standard_fields.{key} cannot contain null bytes.")
        if len(value) > MAX_STANDARD_VALUE_LENGTH:
            raise InvalidRequest(
                f"standard_fields.{key} must be {MAX_STANDARD_VALUE_LENGTH} characters or fewer."
            )
        if key in _DATE_FIELDS:
            cleaned[key] = normalize_pdf_date(value, field_key=key)
        else:
            cleaned[key] = value
    return cleaned


def parse_custom_fields(raw: str | None) -> dict[str, str]:
    parsed = _parse_json_object(raw, "custom_fields")
    if len(parsed) > MAX_CUSTOM_ENTRIES:
        raise InvalidRequest(f"At most {MAX_CUSTOM_ENTRIES} custom metadata entries are allowed.")

    cleaned: dict[str, str] = {}
    for raw_key, raw_value in parsed.items():
        if not isinstance(raw_key, str):
            raise InvalidRequest("Custom metadata keys must be strings.")
        key = raw_key.strip()
        if not key:
            raise InvalidRequest("Custom metadata keys cannot be empty.")
        if len(key) > MAX_CUSTOM_KEY_LENGTH:
            raise InvalidRequest(
                f"Custom metadata key {key[:32]!r} exceeds {MAX_CUSTOM_KEY_LENGTH} characters."
            )
        if _INVALID_PDF_NAME_RE.search(key):
            raise InvalidRequest(
                f"Custom metadata key {key!r} contains invalid characters. "
                "Use standard letters, numbers, or basic symbols without spaces."
            )
        if key.lower() in RESERVED_INFO_KEYS_LOWER:
            raise InvalidRequest(
                f"Custom metadata key {key!r} conflicts with a standard document property."
            )

        if raw_value is None:
            value = ""
        elif isinstance(raw_value, str):
            value = raw_value
        else:
            raise InvalidRequest(f"Custom metadata value for {key!r} must be a string.")

        if "\x00" in value:
            raise InvalidRequest(f"Custom metadata value for {key!r} cannot contain null bytes.")
        if len(value) > MAX_CUSTOM_VALUE_LENGTH:
            raise InvalidRequest(
                f"Custom metadata value for {key!r} must be "
                f"{MAX_CUSTOM_VALUE_LENGTH} characters or fewer."
            )
        cleaned[key] = value
    return cleaned


def parse_metadata_request(
    *,
    mode: str,
    standard_fields: str | None = None,
    custom_fields: str | None = None,
    clear_xmp: bool = False,
) -> MetadataApplySpec:
    resolved_mode = parse_mode(mode)
    if resolved_mode == "scrub":
        return MetadataApplySpec(
            mode="scrub",
            standard_fields={},
            custom_fields={},
            clear_xmp=True,
        )
    return MetadataApplySpec(
        mode="edit",
        standard_fields=parse_standard_fields(standard_fields),
        custom_fields=parse_custom_fields(custom_fields),
        clear_xmp=bool(clear_xmp),
    )
