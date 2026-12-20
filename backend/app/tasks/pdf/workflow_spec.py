"""Validation and normalization for custom workflow recipes.

The workflow endpoint accepts a JSON array of steps. This module is the single gate for the
step allowlist, ordering rules and per-step options; the router uses it before saving any
upload and the worker validates the same payload again.
"""

from __future__ import annotations

import json
import re
from typing import Any

from app.errors import InvalidRequest
from app.limits import TARGET_KB_MAX, TARGET_KB_MIN
from app.pdf_security import permissions_flag_restricts, validate_permissions_flag
from app.tasks.pdf.annotate_spec import (
    parse_and_validate_slots,
    resolve_watermark_color,
    validate_page_number_options,
    validate_watermark_text_options,
)
from app.tasks.pdf.enhance_scan.spec import parse_bool, parse_options
from app.tasks.pdf.metadata.spec import parse_metadata_request
from app.tasks.pdf.nup import resolve_sheet_geometry, validate_nup_options
from app.tasks.pdf.ocr_languages import (
    validate_ocr_language,
    validate_ocr_mode,
    validate_ocr_output_format,
    validate_ocr_preprocess_mode,
)
from app.tasks.pdf.pages_spec import (
    validate_crop_bounds,
    validate_page_range_syntax,
    validate_page_rotations_syntax,
)
from app.tasks.pdf.resize import validate_resize_options
from app.tasks.watermark_spec import validate_watermark_font

MAX_STEPS = 5
MAX_STEPS_JSON = 20_000

TOOLS = {
    "merge",
    "split_range",
    "organize",
    "compress",
    "rotate",
    "crop",
    "nup",
    "resize",
    "watermark",
    "page_numbers",
    "ocr",
    "flatten",
    "metadata",
    "repair",
    "unlock",
    "protect",
}

COMPRESS_LEVELS = {"low", "medium", "high"}
ROTATE_ANGLES = {90, 180, 270}
REPAIR_MODES = {"auto", "deep"}
_ASSET_KEY_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_MAX_ASSET_KEY_LENGTH = 100
_WATERMARK_IMAGE_SCALE_MIN = 0.05
_WATERMARK_IMAGE_SCALE_MAX = 1.0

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
        validate_page_range_syntax(pages, allow_open_start=False)
        return {"tool": tool, "options": {"pages": pages}}

    if tool == "organize":
        _reject_unknown(options, {"page_order"}, tool)
        page_order = _string(options.get("page_order"), "organize.page_order", maximum=500)
        validate_page_range_syntax(page_order, allow_open_start=False)
        return {"tool": tool, "options": {"page_order": page_order}}

    if tool == "compress":
        _reject_unknown(options, {"level", "target_kb", "grayscale", "linearize"}, tool)
        grayscale = parse_bool(options.get("grayscale"), "compress.grayscale", False, strict=True)
        linearize = parse_bool(options.get("linearize"), "compress.linearize", False, strict=True)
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
            normalized_compress: dict[str, Any] = {"target_kb": target_kb}
        else:
            level = _string(
                options.get("level"), "compress.level", maximum=10, default="medium"
            ).lower()
            if level not in COMPRESS_LEVELS:
                _fail("compress.level must be low, medium or high.")
            normalized_compress = {"level": level}
        if grayscale:
            normalized_compress["grayscale"] = True
        if linearize:
            normalized_compress["linearize"] = True
        return {"tool": tool, "options": normalized_compress}

    if tool == "rotate":
        _reject_unknown(options, {"angle", "pages", "page_rotations"}, tool)
        raw_angle = options.get("angle")
        raw_page_rotations = options.get("page_rotations")
        if raw_angle is None and raw_page_rotations is None:
            _fail("rotate requires angle or page_rotations.")
        normalized_rotate: dict[str, Any] = {}
        if raw_angle is not None:
            angle = _number(raw_angle, "rotate.angle", minimum=0, maximum=360, integer=True)
            if angle not in ROTATE_ANGLES:
                _fail("rotate.angle must be 90, 180 or 270.")
            normalized_rotate["angle"] = angle
        if raw_page_rotations is not None:
            normalized_rotate["page_rotations"] = validate_page_rotations_syntax(raw_page_rotations)
        if "pages" in options:
            pages = _string(options.get("pages"), "rotate.pages", maximum=200)
            if pages.lower() != "all":
                _fail("Workflow rotate currently applies to all pages; use pages='all'.")
        normalized_rotate["pages"] = "all"
        return {"tool": tool, "options": normalized_rotate}

    if tool == "crop":
        _reject_unknown(options, {"x0", "y0", "x1", "y1", "pages"}, tool)
        for coord in ("x0", "y0", "x1", "y1"):
            if coord not in options:
                _fail(f"crop.{coord} is required.")
        fx0, fy0, fx1, fy1 = validate_crop_bounds(
            options["x0"],
            options["y0"],
            options["x1"],
            options["y1"],
        )
        pages = _string(options.get("pages"), "crop.pages", maximum=200, default="all")
        validate_page_range_syntax(pages, allow_open_start=True)
        return {
            "tool": tool,
            "options": {
                "x0": fx0,
                "y0": fy0,
                "x1": fx1,
                "y1": fy1,
                "pages": pages,
            },
        }

    if tool == "nup":
        _reject_unknown(
            options,
            {
                "pages_per_sheet",
                "paper_size",
                "orientation",
                "order",
                "margin",
                "spacing",
                "border",
                "border_color",
                "pages",
            },
            tool,
        )
        pages_per_sheet = _number(
            options.get("pages_per_sheet", 4),
            "nup.pages_per_sheet",
            minimum=2,
            maximum=16,
            integer=True,
        )
        paper_size = _string(options.get("paper_size"), "nup.paper_size", maximum=16, default="a4")
        orientation = _string(
            options.get("orientation"), "nup.orientation", maximum=16, default="auto"
        )
        order = _string(options.get("order"), "nup.order", maximum=16, default="ltr")
        margin = _number(
            options.get("margin", 18.0),
            "nup.margin",
            minimum=0.0,
            maximum=300.0,
            integer=False,
        )
        spacing = _number(
            options.get("spacing", 12.0),
            "nup.spacing",
            minimum=0.0,
            maximum=300.0,
            integer=False,
        )
        border = parse_bool(options.get("border"), "nup.border", False, strict=True)
        border_color = _string(
            options.get("border_color"), "nup.border_color", maximum=20, default="gray"
        )
        pages = _string(options.get("pages"), "nup.pages", maximum=200, default="all")
        opts = validate_nup_options(
            pages_per_sheet=pages_per_sheet,
            paper_size=paper_size,
            orientation=orientation,
            order=order,
            margin=margin,
            spacing=spacing,
            border=border,
            border_color=border_color,
            pages=pages,
        )
        if opts.paper_size != "auto":
            resolve_sheet_geometry(
                pages_per_sheet=opts.pages_per_sheet,
                paper_size=opts.paper_size,
                orientation=opts.orientation,
                margin=opts.margin,
                spacing=opts.spacing,
                sample_width=595.276,
                sample_height=841.89,
            )
        return {
            "tool": tool,
            "options": {
                "pages_per_sheet": opts.pages_per_sheet,
                "paper_size": opts.paper_size,
                "orientation": opts.orientation,
                "order": opts.order,
                "margin": opts.margin,
                "spacing": opts.spacing,
                "border": opts.border,
                "border_color": opts.border_color,
                "pages": opts.pages,
            },
        }

    if tool == "resize":
        _reject_unknown(
            options,
            {
                "paper_size",
                "width",
                "height",
                "unit",
                "orientation",
                "scale_mode",
                "margin",
                "pages",
            },
            tool,
        )
        paper_size = _string(
            options.get("paper_size"), "resize.paper_size", maximum=16, default="a4"
        )
        unit = _string(options.get("unit"), "resize.unit", maximum=8, default="mm")
        orientation = _string(
            options.get("orientation"), "resize.orientation", maximum=16, default="auto"
        )
        scale_mode = _string(
            options.get("scale_mode"), "resize.scale_mode", maximum=16, default="fit"
        )
        margin = _number(
            options.get("margin", 0.0),
            "resize.margin",
            minimum=0.0,
            maximum=300.0,
            integer=False,
        )
        pages = _string(options.get("pages"), "resize.pages", maximum=200, default="all")
        raw_width = options.get("width")
        raw_height = options.get("height")
        width_val: float | None = None
        height_val: float | None = None
        if paper_size.lower() == "custom":
            width_val = _number(
                raw_width, "resize.width", minimum=0.001, maximum=14400.0, integer=False
            )
            height_val = _number(
                raw_height, "resize.height", minimum=0.001, maximum=14400.0, integer=False
            )
        opts = validate_resize_options(
            paper_size=paper_size,
            width=width_val,
            height=height_val,
            unit=unit,
            orientation=orientation,
            scale_mode=scale_mode,
            margin=margin,
            pages=pages,
        )
        normalized_resize: dict[str, Any] = {
            "paper_size": opts.paper_size,
            "unit": opts.unit,
            "orientation": opts.orientation,
            "scale_mode": opts.scale_mode,
            "margin": opts.margin,
            "pages": opts.pages,
        }
        if opts.paper_size == "custom":
            normalized_resize["width"] = opts.width
            normalized_resize["height"] = opts.height
        return {
            "tool": tool,
            "options": normalized_resize,
        }

    if tool == "watermark":
        _reject_unknown(
            options,
            {
                "text",
                "color",
                "opacity",
                "rotation",
                "font_size",
                "font_name",
                "pages",
                "position",
                "tile",
                "layer",
                "asset_key",
                "image_scale",
            },
            tool,
        )
        raw_asset_key = options.get("asset_key")
        has_image = raw_asset_key is not None
        asset_key: str | None = None
        if has_image:
            asset_key = _string(
                raw_asset_key,
                "watermark.asset_key",
                maximum=_MAX_ASSET_KEY_LENGTH,
            )
            if not _ASSET_KEY_RE.fullmatch(asset_key) or asset_key in {".", ".."}:
                _fail(
                    "watermark.asset_key may only contain letters, digits, dots, hyphens, and underscores."
                )

        color, position, layer = validate_watermark_text_options(
            color=_string(options.get("color"), "watermark.color", maximum=20, default="gray"),
            position=_string(
                options.get("position"), "watermark.position", maximum=20, default="center"
            ),
            layer=_string(options.get("layer"), "watermark.layer", maximum=10, default="over"),
        )
        tile = parse_bool(options.get("tile"), "watermark.tile", False, strict=True)
        pages = _string(options.get("pages"), "watermark.pages", maximum=200, default="all")
        validate_page_range_syntax(pages, allow_open_start=True)
        opacity = _number(
            options.get("opacity", 0.3),
            "watermark.opacity",
            minimum=0,
            maximum=1,
            integer=False,
        )
        rotation = _number(
            options.get("rotation", 45),
            "watermark.rotation",
            minimum=0,
            maximum=359,
            integer=True,
        )
        if has_image:
            image_scale = _number(
                options.get("image_scale", 0.25),
                "watermark.image_scale",
                minimum=_WATERMARK_IMAGE_SCALE_MIN,
                maximum=_WATERMARK_IMAGE_SCALE_MAX,
                integer=False,
            )
            return {
                "tool": tool,
                "options": {
                    "asset_key": asset_key,
                    "image_scale": image_scale,
                    "opacity": opacity,
                    "rotation": rotation,
                    "pages": pages,
                    "position": position,
                    "tile": tile,
                    "layer": layer,
                },
            }

        raw_font_name = _string(
            options.get("font_name"), "watermark.font_name", maximum=30, default="Helvetica"
        )
        font_name = validate_watermark_font(raw_font_name)
        resolved_color = resolve_watermark_color(color)
        return {
            "tool": tool,
            "options": {
                "text": _string(options.get("text"), "watermark.text", maximum=200),
                "color": resolved_color,
                "opacity": opacity,
                "rotation": rotation,
                "font_size": _number(
                    options.get("font_size", 48),
                    "watermark.font_size",
                    minimum=12,
                    maximum=200,
                    integer=True,
                ),
                "font_name": font_name,
                "pages": pages,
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
                "slots",
                "bates_prefix",
                "bates_suffix",
                "bates_digits",
                "date_format",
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
        validate_page_range_syntax(pages, allow_open_start=True)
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
        raw_slots = options.get("slots")
        if raw_slots is not None and not isinstance(raw_slots, dict):
            _fail("page_numbers.slots must be an object mapping positions to templates.")
        raw_bates_prefix = options.get("bates_prefix")
        if raw_bates_prefix is None:
            bates_prefix = ""
        elif not isinstance(raw_bates_prefix, str):
            _fail("page_numbers.bates_prefix must be a string.")
        else:
            bates_prefix = raw_bates_prefix
        raw_bates_suffix = options.get("bates_suffix")
        if raw_bates_suffix is None:
            bates_suffix = ""
        elif not isinstance(raw_bates_suffix, str):
            _fail("page_numbers.bates_suffix must be a string.")
        else:
            bates_suffix = raw_bates_suffix
        bates_digits = _number(
            options.get("bates_digits", 6),
            "page_numbers.bates_digits",
            minimum=1,
            maximum=10,
            integer=True,
        )
        date_format = _string(
            options.get("date_format"),
            "page_numbers.date_format",
            maximum=30,
            default="%Y-%m-%d",
        )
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
            slots=raw_slots,
            bates_prefix=bates_prefix,
            bates_suffix=bates_suffix,
            bates_digits=bates_digits,
            date_format=date_format,
        )
        normalized_options: dict[str, Any] = {
            "position": position,
            "pages": pages,
            "skip_first": skip_first,
            "start_number": start_number,
            "format_template": template,
            "bates_prefix": bates_prefix,
            "bates_suffix": bates_suffix,
            "bates_digits": bates_digits,
            "date_format": date_format,
            "font_name": font_name,
            "font_size": font_size,
            "color": color_key,
            "margin": margin,
            "page_mode": page_mode,
        }
        if raw_slots is not None:
            normalized_options["slots"] = parse_and_validate_slots(raw_slots)
        return {
            "tool": tool,
            "options": normalized_options,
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
        preprocess = parse_bool(options.get("preprocess"), "OCR scan cleanup", False, strict=True)
        ocr_mode = validate_ocr_mode(options.get("ocr_mode"))
        validate_ocr_preprocess_mode(preprocess, ocr_mode)
        auto_rotate = parse_bool(options.get("auto_rotate"), "OCR auto-rotate", False, strict=True)
        output_format = validate_ocr_output_format(options.get("output_format"))
        if output_format != "pdf":
            _fail("OCR output format must be pdf in a workflow.")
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

    if tool == "flatten":
        _reject_unknown(options, {"flatten_forms", "flatten_annotations"}, tool)
        flatten_forms = parse_bool(
            options.get("flatten_forms"), "flatten.flatten_forms", True, strict=True
        )
        flatten_annotations = parse_bool(
            options.get("flatten_annotations"), "flatten.flatten_annotations", True, strict=True
        )
        if not flatten_forms and not flatten_annotations:
            _fail("flatten requires flatten_forms or flatten_annotations to be enabled.")
        return {
            "tool": tool,
            "options": {
                "flatten_forms": flatten_forms,
                "flatten_annotations": flatten_annotations,
            },
        }

    if tool == "metadata":
        _reject_unknown(options, {"mode", "standard_fields", "custom_fields", "clear_xmp"}, tool)
        mode = _string(options.get("mode"), "metadata.mode", maximum=10, default="edit")
        raw_standard = options.get("standard_fields")
        if raw_standard is None:
            standard_json: str | None = None
        elif isinstance(raw_standard, dict):
            standard_json = json.dumps(raw_standard)
        elif isinstance(raw_standard, str):
            standard_json = raw_standard
        else:
            _fail("metadata.standard_fields must be an object.")

        raw_custom = options.get("custom_fields")
        if raw_custom is None:
            custom_json: str | None = None
        elif isinstance(raw_custom, dict):
            custom_json = json.dumps(raw_custom)
        elif isinstance(raw_custom, str):
            custom_json = raw_custom
        else:
            _fail("metadata.custom_fields must be an object.")

        clear_xmp = parse_bool(options.get("clear_xmp"), "metadata.clear_xmp", False, strict=True)
        spec = parse_metadata_request(
            mode=mode,
            standard_fields=standard_json,
            custom_fields=custom_json,
            clear_xmp=clear_xmp,
        )
        return {
            "tool": tool,
            "options": {
                "mode": spec.mode,
                "standard_fields": spec.standard_fields,
                "custom_fields": spec.custom_fields,
                "clear_xmp": spec.clear_xmp,
            },
        }

    if tool == "repair":
        _reject_unknown(options, {"mode"}, tool)
        mode = _string(options.get("mode"), "repair.mode", maximum=10, default="auto").lower()
        if mode not in REPAIR_MODES:
            _fail("Repair mode must be 'auto' or 'deep'.")
        return {"tool": tool, "options": {"mode": mode}}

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
            _fail("Protect permissions settings must be a valid whole number.")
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
