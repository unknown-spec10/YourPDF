"""Stable warning codes and the ASCII notice text sent in ``X-Job-Notice``."""

from __future__ import annotations

from app.limits import MAX_EXTRACTED_BYTES

SCANNED_PAGES = "SCANNED_PAGES"
IMAGE_LIMIT = "IMAGE_LIMIT"
IMAGE_SIZE_LIMIT = "IMAGE_SIZE_LIMIT"
TABLE_PARSE_FAILED = "TABLE_PARSE_FAILED"
IMAGE_PARSE_FAILED = "IMAGE_PARSE_FAILED"
NO_TEXT = "NO_TEXT"
LEGACY_INDIC_FONT = "LEGACY_INDIC_FONT"

_MESSAGES = {
    SCANNED_PAGES: ("Some pages have no text layer. Run OCR PDF first for those pages."),
    IMAGE_LIMIT: "Only the first 200 images were included.",
    IMAGE_SIZE_LIMIT: (
        f"Image extraction stopped at the {MAX_EXTRACTED_BYTES // (1024 * 1024)} MB "
        "size limit; remaining images were omitted."
    ),
    TABLE_PARSE_FAILED: "Some tables could not be read and were kept as text.",
    IMAGE_PARSE_FAILED: "Some images could not be extracted.",
    NO_TEXT: "No selectable text found. Run OCR PDF first.",
    LEGACY_INDIC_FONT: (
        "Legacy non-Unicode Indic font detected; extracted text may appear garbled. "
        "Try OCR PDF with Hindi or Bengali."
    ),
}


def add(warnings: list[str], code: str) -> None:
    if code not in warnings:
        warnings.append(code)


def notice_for(warnings: list[str]) -> str | None:
    """One ASCII sentence for the response header, or None."""
    messages = [_MESSAGES[w] for w in warnings if w in _MESSAGES]
    return " ".join(dict.fromkeys(messages)) or None


def details_for(warnings: list[str]) -> list[dict[str, str]]:
    """Structured warning items with stable code and plain-language message."""
    details: list[dict[str, str]] = []
    for code in dict.fromkeys(warnings):
        message = _MESSAGES.get(code, "A conversion notice was reported.")
        details.append({"code": code, "message": message})
    return details
