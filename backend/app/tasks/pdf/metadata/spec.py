"""Request validation for PDF metadata editing and sanitization.

Validated in the parent process before spawning the PyMuPDF worker so malformed
inputs fail fast with 400 ``InvalidRequest`` and never reach the PDF trailer.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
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
                "Use printable ASCII without spaces or PDF delimiters."
            )
        if key.lower() in RESERVED_INFO_KEYS_LOWER:
            raise InvalidRequest(
                f"Custom metadata key {key!r} conflicts with a standard PDF Info field."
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
