"""OCR language allowlist and local Tesseract pack checks.

The language value is passed to ``ocrmypdf -l``, so it must never be a raw user string.
Kiwi/Indic support is intentionally small: English, Hindi, Bengali and the two combined
modes. Adding a language means adding it here, to the Docker image, and to the UI list.
"""

from __future__ import annotations

from functools import lru_cache
import subprocess

from app.errors import InvalidRequest
from app.tasks.common import run_tool

# The value sent to ocrmypdf, and the label used by the UI/error copy.
OCR_LANGUAGE_LABELS: dict[str, str] = {
    "eng": "English",
    "eng+hin": "English + Hindi",
    "eng+ben": "English + Bengali",
    "hin": "Hindi",
    "ben": "Bengali",
}

_MISSING_PACK_MESSAGE = (
    "The selected OCR language pack is not installed on this server. "
    "Choose English, or use the server image that includes Hindi and Bengali packs."
)


def validate_ocr_language(value: str | None) -> str:
    """Normalize and allowlist an OCR language value; raise a 400 otherwise."""
    language = (value or "").strip().lower()
    if language not in OCR_LANGUAGE_LABELS:
        raise InvalidRequest(
            "Unsupported OCR language. Choose English, English + Hindi, "
            "English + Bengali, Hindi, or Bengali."
        )
    return language


def required_packs(language: str) -> frozenset[str]:
    return frozenset(language.split("+"))


@lru_cache(maxsize=1)
def installed_tesseract_languages() -> frozenset[str] | None:
    """The Tesseract packs visible on this machine, or None if it cannot be determined.

    This is a local-development guard. The container installs ``eng``, ``hin`` and ``ben``;
    on Windows those packs are often absent, and a clear 400 is better than ocrmypdf's
    traineddata traceback.
    """
    try:
        proc = run_tool(["tesseract", "--list-langs"], timeout=10, check=False)
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None

    names: set[str] = set()
    for line in f"{proc.stdout or ''}\n{proc.stderr or ''}".splitlines():
        name = line.strip()
        if not name or name.lower().startswith("list of available languages"):
            continue
        names.add(name)
    return frozenset(names)


def ensure_ocr_languages(language: str) -> None:
    """Refuse a language whose traineddata is visibly missing on this machine."""
    installed = installed_tesseract_languages()
    if installed is None:
        return
    missing = sorted(required_packs(language) - installed)
    if missing:
        raise InvalidRequest(
            f"{_MISSING_PACK_MESSAGE} Missing: {', '.join(missing)}."
        )
