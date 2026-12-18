"""One advisory, one code.

A task that wants to tell the user "this file was already optimized" returns a **code**; the
router turns that code into the prose in ``X-Job-Notice`` *and* sends the code in
``X-Job-Code``. The frontend branches on the code, so rewording a sentence can never change
which result card the user sees.

Before this, the same header was authored in a task, in the router and in a mapper, and
``compress/page.tsx`` recovered the state with
``notice.toLowerCase().includes("already optimized")``.
"""

from __future__ import annotations

from app.limits import MAX_EXTRACTED_BYTES, MAX_EXTRACTED_IMAGES, MAX_PII_MATCHES

NOTICE_HEADER = "X-Job-Notice"
CODE_HEADER = "X-Job-Code"

# Compress ---------------------------------------------------------------------------------
ALREADY_OPTIMIZED = "ALREADY_OPTIMIZED"
IMAGE_ALREADY_OPTIMIZED = "IMAGE_ALREADY_OPTIMIZED"
IMAGE_METADATA_STRIPPED_ONLY = "IMAGE_METADATA_STRIPPED_ONLY"
IMAGE_ALREADY_SMALLER = "IMAGE_ALREADY_SMALLER"
TARGET_ALREADY_MET = "TARGET_ALREADY_MET"
TARGET_MET_METADATA_STRIPPED = "TARGET_MET_METADATA_STRIPPED"
TARGET_NOT_REACHED = "TARGET_NOT_REACHED"

# Compare ----------------------------------------------------------------------------------
COMPARE_TIMED_OUT = "COMPARE_TIMED_OUT"
COMPARE_TRUNCATED = "COMPARE_TRUNCATED"

# Redaction --------------------------------------------------------------------------------
PII_SCAN_TIMED_OUT = "PII_SCAN_TIMED_OUT"
PII_TRUNCATED = "PII_TRUNCATED"

# Scanned PDFs -----------------------------------------------------------------------------
OCR_APPLIED = "OCR_APPLIED"

# Rewriting tools --------------------------------------------------------------------------
SIGNATURES_INVALIDATED = "SIGNATURES_INVALIDATED"
CLEANUP_SKIPPED = "CLEANUP_SKIPPED"

# Repair -----------------------------------------------------------------------------------
REPAIR_DEEP_REBUILD = "REPAIR_DEEP_REBUILD"
REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED = "REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED"
REPAIR_PARTIAL_LOSS = "REPAIR_PARTIAL_LOSS"

# Image extraction -------------------------------------------------------------------------
IMAGES_TRUNCATED = "IMAGES_TRUNCATED"
IMAGES_SIZE_TRUNCATED = "IMAGES_SIZE_TRUNCATED"

# Spreadsheet conversion -------------------------------------------------------------------
NO_TABLES_FOUND = "NO_TABLES_FOUND"
SCANNED_NO_TABLES = "SCANNED_NO_TABLES"

_MESSAGES: dict[str, str] = {
    ALREADY_OPTIMIZED: "This PDF is already optimized; original file returned.",
    IMAGE_ALREADY_OPTIMIZED: "This image is already optimized at this level, so it was not compressed further.",
    IMAGE_METADATA_STRIPPED_ONLY: "This image was already optimized, so it was re-encoded only to strip metadata.",
    IMAGE_ALREADY_SMALLER: "This image is already smaller than the target dimensions; the original file was returned.",
    TARGET_ALREADY_MET: "The file is already at or below the target size, so it was not compressed further.",
    TARGET_MET_METADATA_STRIPPED: "This image was already at or below the target size, so it was re-encoded only to strip metadata.",
    TARGET_NOT_REACHED: "The target size could not be reached; the closest result is returned.",
    COMPARE_TIMED_OUT: "Comparison stopped early; showing partial results.",
    COMPARE_TRUNCATED: "Some change highlights were omitted because there were too many.",
    PII_SCAN_TIMED_OUT: "Sensitive info scan stopped early; showing partial results.",
    PII_TRUNCATED: f"Only the first {MAX_PII_MATCHES} sensitive info matches are shown.",
    OCR_APPLIED: "This PDF had no text layer, so it was OCR'd automatically.",
    SIGNATURES_INVALIDATED: "This PDF was digitally signed. Rewriting it invalidated the signature - keep the original if you need the signed version.",
    CLEANUP_SKIPPED: "Scan cleanup was skipped because the document was too large or took too long. OCR ran on the original pages.",
    REPAIR_DEEP_REBUILD: "This PDF required a deep page rebuild to recover readable pages. Interactive forms, annotations, scripts, and layers may not survive a deep rebuild.",
    REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED: "This PDF required a deep page rebuild to recover readable pages, which invalidated its digital signature. Interactive forms, annotations, scripts, and layers may not survive a deep rebuild.",
    REPAIR_PARTIAL_LOSS: "Some pages could not be recovered and were dropped from the repaired PDF.",
    IMAGES_TRUNCATED: f"Only the first {MAX_EXTRACTED_IMAGES} embedded images were extracted.",
    IMAGES_SIZE_TRUNCATED: (
        f"Extraction stopped at the {MAX_EXTRACTED_BYTES // (1024 * 1024)} MB "
        "embedded-image size limit; only the first images were extracted."
    ),
    NO_TABLES_FOUND: (
        "No structured tables were detected in this PDF; text lines were exported instead."
    ),
    SCANNED_NO_TABLES: (
        "This PDF appears to be scanned and contains no selectable tables. "
        "Run OCR PDF first, then convert to Excel."
    ),
}


def message_for(code: str) -> str | None:
    """Prose for a notice code, or ``None`` for an unknown code.

    Unknown codes are sent verbatim as their own message rather than dropped: a client that
    branches on the code still gets a usable string.
    """
    return _MESSAGES.get(code)


def headers(code: str | None) -> dict[str, str]:
    """The two response headers for one notice code (empty when there is nothing to say)."""
    if not code:
        return {}
    return {NOTICE_HEADER: message_for(code) or code, CODE_HEADER: code}
