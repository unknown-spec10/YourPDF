"""Validation and normalization for custom workflow recipes.

The workflow endpoint accepts a JSON array of steps. This module is the single gate for the
step allowlist, ordering rules and per-step options; the router uses it before saving any
upload and the worker validates the same payload again.
"""

from __future__ import annotations

import json
from typing import Any

from app.errors import InvalidRequest
from app.limits import TARGET_KB_MAX, TARGET_KB_MIN
from app.pdf_security import permissions_flag_restricts, validate_permissions_flag
from app.tasks.pdf.annotate_spec import (
    validate_page_number_options,
    validate_watermark_text_options,
)
from app.tasks.pdf.enhance_scan.spec import parse_bool, parse_options
from app.tasks.pdf.ocr_languages import (
    validate_ocr_language,
    validate_ocr_mode,
    validate_ocr_output_format,
)

MAX_STEPS = 5
MAX_STEPS_JSON = 20_000

TOOLS = {
    "merge",
    "split_range",
    "organize",
    "compress",
    "rotate",
    "watermark",
    "page_numbers",
    "enhance_scan",
    "ocr",
    "unlock",
    "protect",
}

COMPRESS_LEVELS = {"low", "medium", "high"}
ROTATE_ANGLES = {90, 180, 270}

_STEP_KEYS = {"tool", "options", "id"}


def _fail(message: str) -> None:
    raise InvalidRequest(message)


def _object(value: Any, field: str) -> dict:
    if not isinstance(value, dict):
        _fail(f"{field} must be an object.")
    return value


def _string(value: Any, field: str, *, maximum: int, default: str | None = None) -> str:
    if value is None and default is not None:
        return default
    if not isinstance(value, str):
        _fail(f"{field} must be a string.")
    text = value.strip()
    if not text:
        _fail(f"{field} must not be empty.")
    if len(text) > maximum:
        _fail(f"{field} must be {maximum} characters or fewer.")
    return text


def _number(value: Any, field: str, *, minimum: float, maximum: float, integer: bool):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _fail(f"{field} must be a number.")
    if integer and not isinstance(value, int):
        _fail(f"{field} must be a whole number.")
    if not (minimum <= float(value) <= maximum):
        _fail(f"{field} must be between {minimum:g} and {maximum:g}.")
    return int(value) if integer else float(value)


def _reject_unknown(options: dict, allowed: set[str], tool: str) -> None:
    unknown = sorted(set(options) - allowed)
    if unknown:
        _fail(f"Step '{tool}' does not support: {', '.join(unknown)}.")


def _normalize_step(step: Any, index: int) -> dict:
    if not isinstance(step, dict):
        _fail(f"Step {index + 1} must be an object.")
    unknown = sorted(set(step) - _STEP_KEYS)
    if unknown:
        _fail(f"Step {index + 1} has unsupported field(s): {', '.join(unknown)}.")
    tool = step.get("tool")
    if not isinstance(tool, str) or tool not in TOOLS:
        _fail(f"Step {index + 1} has an unknown tool. Choose one of: {', '.join(sorted(TOOLS))}.")
    options = _object(step.get("options") or {}, f"Step {index + 1} options")

    if tool == "merge":
        _reject_unknown(options, set(), tool)
        return {"tool": tool, "options": {}}

    if tool == "split_range":
        _reject_unknown(options, {"pages"}, tool)
        pages = _string(options.get("pages"), "split_range.pages", maximum=200)
        return {"tool": tool, "options": {"pages": pages}}

    if tool == "organize":
        _reject_unknown(options, {"page_order"}, tool)
        page_order = _string(options.get("page_order"), "organize.page_order", maximum=500)
        return {"tool": tool, "options": {"page_order": page_order}}

    if tool == "compress":
        _reject_unknown(options, {"level", "target_kb"}, tool)
        if "target_kb" in options:
            if "level" in options:
                _fail("compress uses either level or target_kb, not both.")
            target_kb = _number(
                options.get("target_kb"),
                "compress.target_kb",
                minimum=TARGET_KB_MIN,
                maximum=TARGET_KB_MAX,
                integer=True,
            )
            return {"tool": tool, "options": {"target_kb": target_kb}}
        level = _string(
            options.get("level"), "compress.level", maximum=10, default="medium"
        ).lower()
        if level not in COMPRESS_LEVELS:
            _fail("compress.level must be low, medium or high.")
        return {"tool": tool, "options": {"level": level}}

    if tool == "rotate":
        _reject_unknown(options, {"angle", "pages"}, tool)
        angle = _number(options.get("angle"), "rotate.angle", minimum=0, maximum=360, integer=True)
        if angle not in ROTATE_ANGLES:
            _fail("rotate.angle must be 90, 180 or 270.")
        if "pages" in options:
            pages = _string(options.get("pages"), "rotate.pages", maximum=200)
            if pages.lower() != "all":
                _fail("Workflow rotate currently applies to all pages; use pages='all'.")
        return {"tool": tool, "options": {"angle": angle, "pages": "all"}}

    if tool == "watermark":
        _reject_unknown(
            options,
            {
                "text",
                "color",
                "opacity",
                "rotation",
                "font_size",
                "pages",
                "position",
                "tile",
                "layer",
            },
            tool,
        )
        color, position, layer = validate_watermark_text_options(
            color=_string(options.get("color"), "watermark.color", maximum=20, default="gray"),
            position=_string(
                options.get("position"), "watermark.position", maximum=20, default="center"
            ),
            layer=_string(options.get("layer"), "watermark.layer", maximum=10, default="over"),
        )
        tile = parse_bool(options.get("tile"), "watermark.tile", False, strict=True)
        return {
            "tool": tool,
            "options": {
                "text": _string(options.get("text"), "watermark.text", maximum=200),
                "color": color,
                "opacity": _number(
                    options.get("opacity", 0.3),
                    "watermark.opacity",
                    minimum=0,
                    maximum=1,
                    integer=False,
                ),
                "rotation": _number(
                    options.get("rotation", 45),
                    "watermark.rotation",
                    minimum=0,
                    maximum=359,
                    integer=True,
                ),
                "font_size": _number(
                    options.get("font_size", 48),
                    "watermark.font_size",
                    minimum=12,
                    maximum=200,
                    integer=True,
                ),
                "pages": _string(
                    options.get("pages"), "watermark.pages", maximum=200, default="all"
                ),
                "position": position,
                "tile": tile,
                "layer": layer,
            },
        }

    if tool == "page_numbers":
        _reject_unknown(
            options,
            {
                "position",
                "pages",
                "skip_first",
                "start_number",
                "format_template",
                "font_name",
                "font_size",
                "color",
                "margin",
                "page_mode",
            },
            tool,
        )
        position = _string(
            options.get("position"),
            "page_numbers.position",
            maximum=30,
            default="bottom-center",
        )
        pages = _string(options.get("pages"), "page_numbers.pages", maximum=200, default="all")
        skip_first = _number(
            options.get("skip_first", 0),
            "page_numbers.skip_first",
            minimum=0,
            maximum=1_000_000,
            integer=True,
        )
        start_number = _number(
            options.get("start_number", 1),
            "page_numbers.start_number",
            minimum=1,
            maximum=1_000_000,
            integer=True,
        )
        raw_template = options.get("format_template")
        if raw_template is None:
            format_template = "Page {n} of {total}"
        elif not isinstance(raw_template, str):
            _fail("page_numbers.format_template must be a string.")
        else:
            format_template = raw_template
        font_name = _string(
            options.get("font_name"),
            "page_numbers.font_name",
            maximum=30,
            default="Helvetica",
        )
        font_size = _number(
            options.get("font_size", 10),
            "page_numbers.font_size",
            minimum=6,
            maximum=72,
            integer=True,
        )
        color = _string(options.get("color"), "page_numbers.color", maximum=20, default="gray")
        margin = _number(
            options.get("margin", 36.0),
            "page_numbers.margin",
            minimum=6.0,
            maximum=144.0,
            integer=False,
        )
        page_mode = _string(
            options.get("page_mode"),
            "page_numbers.page_mode",
            maximum=20,
            default="single",
        ).lower()
        color_key, template = validate_page_number_options(
            position=position,
            skip_first=skip_first,
            start_number=start_number,
            format_template=format_template,
            font_name=font_name,
            font_size=font_size,
            color=color,
            margin=margin,
            page_mode=page_mode,
        )
        return {
            "tool": tool,
            "options": {
                "position": position,
                "pages": pages,
                "skip_first": skip_first,
                "start_number": start_number,
                "format_template": template,
                "font_name": font_name,
                "font_size": font_size,
                "color": color_key,
                "margin": margin,
                "page_mode": page_mode,
            },
        }

    if tool == "enhance_scan":
        _reject_unknown(
            options,
            {"mode", "deskew", "remove_shadows", "only_scanned_pages", "dpi"},
            tool,
        )
        cleanup = parse_options(
            mode=options.get("mode"),
            deskew=options.get("deskew"),
            remove_shadows=options.get("remove_shadows"),
            only_scanned_pages=options.get("only_scanned_pages"),
            dpi=options.get("dpi"),
            lossless_pdf=False,
            strict_bools=True,
        )
        return {
            "tool": tool,
            "options": {
                "mode": cleanup.mode,
                "deskew": cleanup.deskew,
                "remove_shadows": cleanup.remove_shadows,
                "only_scanned_pages": cleanup.only_scanned_pages,
                "dpi": cleanup.dpi,
            },
        }

    if tool == "ocr":
        _reject_unknown(
            options,
            {
                "language",
                "preprocess",
                "mode",
                "deskew",
                "remove_shadows",
                "only_scanned_pages",
                "dpi",
                "ocr_mode",
                "auto_rotate",
                "output_format",
            },
            tool,
        )
        raw_language = options.get("language", "eng")
        if not isinstance(raw_language, str) or not raw_language.strip():
            _fail("ocr.language must be a language name.")
        language = validate_ocr_language(raw_language)
        preprocess = parse_bool(options.get("preprocess"), "ocr.preprocess", False, strict=True)
        ocr_mode = validate_ocr_mode(options.get("ocr_mode"))
        if preprocess and ocr_mode != "skip":
            # Cleanup preserves digital pages untouched, so ocrmypdf must keep
            # --skip-text after it (AGENTS.md trap): redo/force would destroy the
            # preserved text layer's advantage and re-OCR digital pages.
            _fail("ocr.ocr_mode must be 'skip' when ocr.preprocess is enabled in a workflow.")
        auto_rotate = parse_bool(options.get("auto_rotate"), "ocr.auto_rotate", False, strict=True)
        output_format = validate_ocr_output_format(options.get("output_format"))
        if output_format != "pdf":
            _fail("ocr.output_format must be pdf in a workflow.")
        cleanup = parse_options(
            mode=options.get("mode"),
            deskew=options.get("deskew"),
            remove_shadows=options.get("remove_shadows"),
            only_scanned_pages=options.get("only_scanned_pages"),
            dpi=options.get("dpi"),
            strict_bools=True,
        )
        return {
            "tool": tool,
            "options": {
                "language": language,
                "preprocess": preprocess,
                "ocr_mode": ocr_mode,
                "auto_rotate": auto_rotate,
                "output_format": output_format,
                "mode": cleanup.mode,
                "deskew": cleanup.deskew,
                "remove_shadows": cleanup.remove_shadows,
                "only_scanned_pages": cleanup.only_scanned_pages,
                "dpi": cleanup.dpi,
            },
        }

    if tool == "unlock":
        _reject_unknown(options, {"password"}, tool)
        password = options.get("password")
        if not isinstance(password, str) or not password:
            _fail("unlock.password is required.")
        if len(password) > 200:
            _fail("unlock.password must be 200 characters or fewer.")
        return {"tool": tool, "options": {"password": password}}

    # protect
    _reject_unknown(options, {"password", "owner_password", "permissions_flag"}, tool)
    raw_password = options.get("password")
    if raw_password is None:
        password = ""
    elif not isinstance(raw_password, str):
        _fail("protect.password must be a string.")
    else:
        if len(raw_password) > 200:
            _fail("protect.password must be 200 characters or fewer.")
        password = raw_password

    raw_owner = options.get("owner_password")
    if raw_owner is None or raw_owner == "":
        owner_password: str | None = None
    elif not isinstance(raw_owner, str):
        _fail("protect.owner_password must be a string.")
    else:
        if len(raw_owner) > 200:
            _fail("protect.owner_password must be 200 characters or fewer.")
        owner_password = raw_owner

    raw_flag = options.get("permissions_flag")
    permissions_flag: int | None = None
    if raw_flag is not None:
        if isinstance(raw_flag, bool) or not isinstance(raw_flag, int):
            _fail("protect.permissions_flag must be an integer bitmask.")
        try:
            validate_permissions_flag(raw_flag)
        except ValueError as exc:
            _fail(str(exc))
        permissions_flag = raw_flag

    if not password and not owner_password:
        _fail("protect requires an open password or a permissions password.")
    if (
        permissions_flag is not None
        and permissions_flag_restricts(permissions_flag)
        and not owner_password
    ):
        _fail("A permissions password is required when restricting permissions.")

    normalized_protect: dict[str, Any] = {"password": password}
    if owner_password is not None:
        normalized_protect["owner_password"] = owner_password
    if permissions_flag is not None:
        normalized_protect["permissions_flag"] = permissions_flag
    return {"tool": tool, "options": normalized_protect}


def validate_steps(raw: str | list | None) -> list[dict]:
    """Parse and validate the step array. Raises InvalidRequest (400) on any violation."""
    if raw is None:
        # An omitted field is a missing step, not a malformed array: say what to do.
        _fail("Add at least one workflow step.")
    if isinstance(raw, str):
        if not raw.strip():
            _fail("Add at least one workflow step.")
        if len(raw) > MAX_STEPS_JSON:
            _fail("The workflow definition is too large.")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise InvalidRequest("steps must be a JSON array.") from exc
    else:
        parsed = raw

    if not isinstance(parsed, list):
        _fail("steps must be a JSON array.")
    if not parsed:
        _fail("Add at least one workflow step.")
    if len(parsed) > MAX_STEPS:
        _fail(f"A workflow may contain at most {MAX_STEPS} steps.")

    steps = [_normalize_step(step, index) for index, step in enumerate(parsed)]

    for index, step in enumerate(steps):
        if step["tool"] == "merge" and index != 0:
            _fail("Merge can only be the first workflow step.")
        if step["tool"] == "protect" and index != len(steps) - 1:
            _fail("Protect PDF must be the final workflow step.")

    return steps


def validate_files_for_steps(steps: list[dict], file_count: int) -> None:
    needs_merge = steps and steps[0]["tool"] == "merge"
    if needs_merge:
        if file_count < 2:
            _fail("The first step is Merge, so upload at least 2 PDFs.")
    elif file_count != 1:
        _fail("This workflow starts with a single-PDF step, so upload exactly one PDF.")
