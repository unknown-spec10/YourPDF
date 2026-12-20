"""OCR language ISO 639-3 registry and local Tesseract pack checks.

The language value is passed to ``ocrmypdf -l``, so it must never be a raw user string.
Every ``+``-separated token is validated against the ISO 639-3 Tesseract pack registry and
checked against ``installed_tesseract_languages()`` before running OCR.
"""

from __future__ import annotations

import subprocess
from functools import lru_cache

from app.errors import InvalidRequest
from app.tasks.common import run_tool

MAX_OCR_LANGUAGES = 3

OCR_MODE_FLAGS: dict[str, str] = {
    "skip": "--skip-text",
    "force": "--force-ocr",
    "redo": "--redo-ocr",
}
DEFAULT_OCR_MODE = "skip"

OCR_OUTPUT_FORMATS: tuple[str, ...] = ("pdf", "txt")
DEFAULT_OCR_OUTPUT_FORMAT = "pdf"


def validate_ocr_mode(value: str | None) -> str:
    """Validate and normalize OCR mode (skip, force, redo)."""
    if value is None or not str(value).strip():
        return DEFAULT_OCR_MODE
    if not isinstance(value, str):
        raise InvalidRequest("OCR mode must be skip, force, or redo.")
    mode = value.strip().lower()
    if mode not in OCR_MODE_FLAGS:
        raise InvalidRequest("OCR mode must be skip, force, or redo.")
    return mode


def validate_ocr_output_format(value: str | None) -> str:
    """Validate and normalize OCR output format (pdf or txt)."""
    if value is None or not str(value).strip():
        return DEFAULT_OCR_OUTPUT_FORMAT
    if not isinstance(value, str):
        raise InvalidRequest("Output format must be pdf or txt.")
    fmt = value.strip().lower()
    if fmt not in OCR_OUTPUT_FORMATS:
        raise InvalidRequest("Output format must be pdf or txt.")
    return fmt


def validate_ocr_preprocess_mode(preprocess: bool, ocr_mode: str | None) -> None:
    """Reject scan cleanup combined with non-skip OCR modes.

    Scan cleanup leaves digital pages untouched, so ocrmypdf must keep ``--skip-text``
    after it; ``force`` and ``redo`` would re-OCR digital pages and discard the
    preserved text layer.
    """
    if preprocess and validate_ocr_mode(ocr_mode) != DEFAULT_OCR_MODE:
        raise InvalidRequest(
            "OCR mode must be 'skip' when scan cleanup is enabled. "
            "Disable scan cleanup to use Force OCR or Redo OCR."
        )


def validate_doc_ocr_preprocess(preprocess: bool, ocr_mode: str) -> None:
    """Reject scan cleanup combined with forced OCR in document converters.

    PDF-to-Word and PDF-to-Excel use ``ocr_mode=always`` for forced OCR; like the
    standalone OCR tool, scan cleanup must not be combined with it because cleanup
    deliberately leaves digital pages untouched while forced OCR rewrites every page.
    """
    if preprocess and (ocr_mode or "").strip().lower() == "always":
        raise InvalidRequest(
            "Scan cleanup cannot be combined with Always OCR. "
            "Disable Clean up scans or choose Auto or No OCR."
        )


# Non-document packs reported by `tesseract --list-langs` that should not be offered as
# document OCR languages.
_NON_DOCUMENT_PACKS: frozenset[str] = frozenset({"osd", "equ"})

# Curated 28-language default bundle matching `web/Dockerfile`'s `TESSERACT_LANGS` arg.
DEFAULT_BUNDLED_LANGUAGES: tuple[str, ...] = (
    "eng",
    "deu",
    "fra",
    "spa",
    "ita",
    "por",
    "nld",
    "pol",
    "ces",
    "rus",
    "ukr",
    "ara",
    "fas",
    "heb",
    "tur",
    "hin",
    "ben",
    "tam",
    "tel",
    "mar",
    "guj",
    "jpn",
    "kor",
    "chi_sim",
    "chi_tra",
    "vie",
    "tha",
    "ind",
)

# ISO 639-3 Tesseract language code -> human-readable label.
OCR_LANGUAGE_LABELS: dict[str, str] = {
    "afr": "Afrikaans",
    "amh": "Amharic",
    "ara": "Arabic",
    "asm": "Assamese",
    "aze": "Azerbaijani",
    "aze_cyrl": "Azerbaijani (Cyrillic)",
    "bel": "Belarusian",
    "ben": "Bengali",
    "bod": "Tibetan",
    "bos": "Bosnian",
    "bre": "Breton",
    "bul": "Bulgarian",
    "cat": "Catalan",
    "ceb": "Cebuano",
    "ces": "Czech",
    "chi_sim": "Chinese (Simplified)",
    "chi_sim_vert": "Chinese (Simplified, Vertical)",
    "chi_tra": "Chinese (Traditional)",
    "chi_tra_vert": "Chinese (Traditional, Vertical)",
    "chr": "Cherokee",
    "cos": "Corsican",
    "cym": "Welsh",
    "dan": "Danish",
    "deu": "German",
    "div": "Divehi",
    "dzo": "Dzongkha",
    "ell": "Greek",
    "eng": "English",
    "enm": "English (Middle)",
    "epo": "Esperanto",
    "est": "Estonian",
    "eus": "Basque",
    "fao": "Faroese",
    "fas": "Persian",
    "fil": "Filipino",
    "fin": "Finnish",
    "fra": "French",
    "frk": "German (Fraktur)",
    "frm": "French (Middle)",
    "fry": "Western Frisian",
    "gla": "Scottish Gaelic",
    "gle": "Irish",
    "glg": "Galician",
    "grc": "Greek (Ancient)",
    "guj": "Gujarati",
    "hat": "Haitian Creole",
    "heb": "Hebrew",
    "hin": "Hindi",
    "hrv": "Croatian",
    "hun": "Hungarian",
    "hye": "Armenian",
    "iku": "Inuktitut",
    "ind": "Indonesian",
    "isl": "Icelandic",
    "ita": "Italian",
    "ita_old": "Italian (Old)",
    "jav": "Javanese",
    "jpn": "Japanese",
    "jpn_vert": "Japanese (Vertical)",
    "kan": "Kannada",
    "kat": "Georgian",
    "kat_old": "Georgian (Old)",
    "kaz": "Kazakh",
    "khm": "Khmer",
    "kir": "Kyrgyz",
    "kmr": "Kurdish (Kurmanji)",
    "kor": "Korean",
    "kor_vert": "Korean (Vertical)",
    "lao": "Lao",
    "lat": "Latin",
    "lav": "Latvian",
    "lit": "Lithuanian",
    "ltz": "Luxembourgish",
    "mal": "Malayalam",
    "mar": "Marathi",
    "mkd": "Macedonian",
    "mlt": "Maltese",
    "mon": "Mongolian",
    "mri": "Maori",
    "msa": "Malay",
    "mya": "Burmese",
    "nep": "Nepali",
    "nld": "Dutch",
    "nor": "Norwegian",
    "oci": "Occitan",
    "ori": "Oriya",
    "pan": "Punjabi",
    "pol": "Polish",
    "por": "Portuguese",
    "pus": "Pashto",
    "que": "Quechua",
    "ron": "Romanian",
    "rus": "Russian",
    "san": "Sanskrit",
    "sin": "Sinhala",
    "slk": "Slovak",
    "slv": "Slovenian",
    "snd": "Sindhi",
    "spa": "Spanish",
    "spa_old": "Spanish (Old)",
    "sqi": "Albanian",
    "srp": "Serbian",
    "srp_latn": "Serbian (Latin)",
    "sun": "Sundanese",
    "swa": "Swahili",
    "swe": "Swedish",
    "syr": "Syriac",
    "tam": "Tamil",
    "tat": "Tatar",
    "tel": "Telugu",
    "tgk": "Tajik",
    "tgl": "Tagalog",
    "tha": "Thai",
    "tir": "Tigrinya",
    "ton": "Tongan",
    "tur": "Turkish",
    "uig": "Uyghur",
    "ukr": "Ukrainian",
    "urd": "Urdu",
    "uzb": "Uzbek",
    "uzb_cyrl": "Uzbek (Cyrillic)",
    "vie": "Vietnamese",
    "yid": "Yiddish",
    "yor": "Yoruba",
}

_MISSING_PACK_MESSAGE = "The selected OCR language pack is not installed on this server."


def validate_ocr_language(value: str | None) -> str:
    """Normalize and validate up to three ``+``-joined ISO 639-3 OCR language codes."""
    raw = (value or "").strip().lower()
    if not raw:
        raise InvalidRequest(
            "Unsupported OCR language. Choose one to three supported ISO 639-3 language codes."
        )

    parts = raw.split("+")
    normalized: list[str] = []
    seen: set[str] = set()
    for part in parts:
        code = part.strip()
        if not code or code not in OCR_LANGUAGE_LABELS:
            raise InvalidRequest(
                f"Unsupported OCR language '{part or raw}'. "
                "Choose supported ISO 639-3 language codes (for example eng, deu, or eng+deu)."
            )
        if code not in seen:
            seen.add(code)
            normalized.append(code)

    if len(normalized) > MAX_OCR_LANGUAGES:
        raise InvalidRequest(
            f"Unsupported OCR language combination: select at most {MAX_OCR_LANGUAGES} languages per request."
        )

    return "+".join(normalized)


def required_packs(language: str) -> frozenset[str]:
    return frozenset(language.split("+"))


@lru_cache(maxsize=1)
def installed_tesseract_languages() -> frozenset[str] | None:
    """The Tesseract packs visible on this machine, or None if it cannot be determined."""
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
        raise InvalidRequest(f"{_MISSING_PACK_MESSAGE} Missing: {', '.join(missing)}.")


def list_ocr_languages() -> list[dict[str, str]]:
    """Return installed Tesseract document languages (or bundled fallback) as code/label items."""
    installed = installed_tesseract_languages()
    if installed is None:
        codes = [code for code in DEFAULT_BUNDLED_LANGUAGES if code in OCR_LANGUAGE_LABELS]
    else:
        codes = [
            code
            for code in installed
            if code not in _NON_DOCUMENT_PACKS and code in OCR_LANGUAGE_LABELS
        ]

    items = [{"code": code, "label": OCR_LANGUAGE_LABELS[code]} for code in codes]
    items.sort(key=lambda item: (0 if item["code"] == "eng" else 1, item["label"].lower()))
    return items


def list_ocr_languages_payload() -> dict[str, object]:
    """JSON payload for ``GET /api/ocr/languages``."""
    return {
        "languages": list_ocr_languages(),
        "max_languages": MAX_OCR_LANGUAGES,
    }
