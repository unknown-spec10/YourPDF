"""Synchronous PDF processing functions (in-request, no queue).

Each function takes an absolute (or backend-relative) input path, runs the
same conversion logic the old queued tasks used to run, and returns
``(output_bytes, download_filename)``. Callers stream the bytes straight
back as a ``Response``. ``extract_text`` is the exception: with
``export_txt=False`` it returns ``(text, None)`` and the router replies
with JSON.
"""

import json
import logging
import math
import re

from app.errors import InvalidRequest
from app.limits import (
    MAX_MERGE_PLAN_BLOCKS,
    MAX_MERGE_PLAN_PAGES,
    MAX_PAGES_SPEC_CHARS,
    MAX_SPLIT_RANGES,
    source_page_cap,
)

logger = logging.getLogger(__name__)

_PAGE_NUMBER_RE = re.compile(r"[0-9]+")


def _page_number(text: str) -> int:
    """Parse a page number using only ASCII digits.

    Python's ``int()`` also accepts Unicode digits, a leading ``+`` and underscore
    separators. Those strings are rejected by the UI preview, so the API must reject them too.
    Raising ``ValueError`` keeps the existing, more specific error messages in each parser.
    """
    value = text.strip()
    if not _PAGE_NUMBER_RE.fullmatch(value):
        raise ValueError(f"not an ASCII page number: {value!r}")
    return int(value)


def _parse_page_range_spec(
    pages: str,
    total_pages: int,
    *,
    file_index: int | None = None,
    allow_open_start: bool = False,
    max_pages: int | None = None,
    over_cap_detail: str = "",
    empty_detail: str | None = None,
) -> list[int]:
    """Parse a 1-based page-range specification into zero-based page indices.

    Shared core for ``parse_page_selection``, ``_parse_merge_pages_spec``, and
    ``_parse_watermark_pages``. Enforces ``MAX_PAGES_SPEC_CHARS`` upfront before
    splitting and checks ``max_pages`` incrementally before appending any page
    or range so abusive inputs are rejected in O(1) memory and never allocate
    past the budget. ``max_pages=None`` disables the page-count cap (used when
    ``source_page_cap() == 0``); ``max_pages=0`` means zero remaining budget.
    """
    context = f" for file index {file_index}" if file_index is not None else ""
    if not isinstance(pages, str):
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification{context}: "
            "must be a string like '1-3, 5' or 'all'.",
        )
    if len(pages) > MAX_PAGES_SPEC_CHARS:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification{context}: "
            f"input is too long (the limit is {MAX_PAGES_SPEC_CHARS} characters).",
        )
    s = pages.strip()
    if not s:
        empty_msg = (
            empty_detail
            if empty_detail is not None
            else "no pages selected. Expected formats like '1-3', '5', '3-' or 'all'."
        )
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification{context}: {empty_msg}",
        )
    if s.lower() == "all":
        if max_pages is not None and total_pages > max_pages:
            raise InvalidRequest(status_code=400, detail=over_cap_detail)
        return list(range(total_pages))

    result: list[int] = []
    for part in s.split(","):
        part = part.strip()
        if not part:
            continue
        is_range = "-" in part and (allow_open_start or not part.startswith("-"))
        if is_range:
            if part.count("-") != 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            start_str, end_str = part.split("-", 1)
            start_str = start_str.strip()
            end_str = end_str.strip()
            if not start_str and not end_str:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            try:
                start = 1 if not start_str else _page_number(start_str)
                end = total_pages if not end_str else _page_number(end_str)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if start < 1 or end < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: page numbers must be >= 1.",
                )
            if start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: start page {start} exceeds "
                    f"end page {end} in range '{part}'.",
                )
            if end > total_pages:
                bad_page = max(start, total_pages + 1)
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {bad_page} out of range{context}: file has {total_pages} pages.",
                )
            range_len = end - start + 1
            if max_pages is not None and len(result) + range_len > max_pages:
                raise InvalidRequest(status_code=400, detail=over_cap_detail)
            result.extend(range(start - 1, end))
        else:
            try:
                p = _page_number(part)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: could not parse '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if p < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context}: page numbers must be >= 1.",
                )
            if p > total_pages:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {p} out of range{context}: file has {total_pages} pages.",
                )
            if max_pages is not None and len(result) + 1 > max_pages:
                raise InvalidRequest(status_code=400, detail=over_cap_detail)
            result.append(p - 1)
    if not result:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification '{pages}'{context}: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    return result


def validate_page_range_syntax(
    pages: str,
    *,
    allow_open_start: bool = False,
) -> str:
    """Validate page-range syntax without knowing the document's page count.

    Enforces the exact same grammar rules as ``_parse_page_range_spec`` (and
    ``frontend/src/lib/pageRanges.ts`` with ``total = null``) so workflow steps
    reject malformed specs before files are saved or workers are spawned.
    """
    if not isinstance(pages, str):
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: must be a string like '1-3, 5' or 'all'.",
        )
    if len(pages) > MAX_PAGES_SPEC_CHARS:
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: "
            f"input is too long (the limit is {MAX_PAGES_SPEC_CHARS} characters).",
        )
    s = pages.strip()
    if not s:
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    if s.lower() == "all":
        return s

    has_part = False
    for part in s.split(","):
        part = part.strip()
        if not part:
            continue
        is_range = "-" in part and (allow_open_start or not part.startswith("-"))
        if is_range:
            if part.count("-") != 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            start_str, end_str = part.split("-", 1)
            start_str = start_str.strip()
            end_str = end_str.strip()
            if not start_str and not end_str:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            try:
                start = 1 if not start_str else _page_number(start_str)
                end = None if not end_str else _page_number(end_str)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if start < 1 or (end is not None and end < 1):
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': page numbers must be >= 1.",
                )
            if end is not None and start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': start page {start} exceeds "
                    f"end page {end} in range '{part}'.",
                )
            has_part = True
        else:
            try:
                p = _page_number(part)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if p < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': page numbers must be >= 1.",
                )
            has_part = True

    if not has_part:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification '{pages}': no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    return s


def parse_page_selection(pages: str, total_pages: int) -> list[int]:
    """Parse a 1-based page selection into zero-based indices.

    Supports ``all`` (case-insensitive), comma-separated numbers, closed
    ranges (``1-3``), open-ended ranges (``3-`` means 3 to the last page)
    and repeated numbers. Order and duplicates are preserved so callers
    that reorder pages (organize) can repeat a page.

    Every malformed token raises ``InvalidRequest`` (400) with an
    actionable detail rather than leaking a bare ``ValueError``.
    """
    cap = source_page_cap()
    return _parse_page_range_spec(
        pages,
        total_pages,
        allow_open_start=False,
        max_pages=cap if cap > 0 else None,
        over_cap_detail=(
            f"This selection exceeds the limit of {cap} pages per request (the limit is {cap})."
        ),
    )


def parse_split_ranges(ranges_json, total_pages: int) -> list[tuple[str, list[int]]]:
    """Parse a JSON array of split ranges into ``[(label, [zero_based_indices]), ...]``.

    Each element may be:
    - a dict ``{"from": <1-based int>, "to": <1-based int | None>}`` (also accepts ``start``/``end``),
      where an omitted or null ``to``/``end`` means ``total_pages``; or
    - a page-selection string like ``"1-4"``, ``"5"``, or ``"3-"``.

    Enforces ``MAX_SPLIT_RANGES`` on range count and ``source_page_cap()`` on total output pages.
    """
    if ranges_json is None:
        raise InvalidRequest(
            status_code=400,
            detail="At least one page range is required.",
        )
    if isinstance(ranges_json, str):
        if not ranges_json.strip():
            raise InvalidRequest(
                status_code=400,
                detail="At least one page range is required.",
            )
        try:
            parsed = json.loads(ranges_json)
        except Exception:
            raise InvalidRequest(
                status_code=400,
                detail="Invalid ranges_json: must be a JSON array of page ranges, "
                'e.g. \'[{"from": 1, "to": 4}, {"from": 5, "to": 8}]\'.',
            )
    else:
        parsed = ranges_json

    if not isinstance(parsed, list) or len(parsed) == 0:
        raise InvalidRequest(
            status_code=400,
            detail="Invalid ranges_json: must be a non-empty JSON array of page ranges.",
        )

    if len(parsed) > MAX_SPLIT_RANGES:
        raise InvalidRequest(
            status_code=400,
            detail=f"A split request may contain at most {MAX_SPLIT_RANGES} ranges; "
            f"this one has {len(parsed)}.",
        )

    ranges: list[tuple[str, list[int]]] = []
    total_output_pages = 0
    cap = source_page_cap()

    for idx, item in enumerate(parsed):
        if isinstance(item, str):
            indices = parse_page_selection(item, total_pages)
            first_page = indices[0] + 1
            last_page = indices[-1] + 1
            label = f"{first_page}" if len(indices) == 1 else f"{first_page}-{last_page}"
        elif isinstance(item, dict):
            raw_start = item.get("from", item.get("start"))
            raw_end = item.get("to", item.get("end"))
            if isinstance(raw_start, bool) or not isinstance(raw_start, int):
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid range at index {idx}: 'from' must be a positive integer.",
                )
            if raw_end is None or raw_end == "":
                end = total_pages
            elif isinstance(raw_end, bool) or not isinstance(raw_end, int):
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid range at index {idx}: 'to' must be a positive integer.",
                )
            else:
                end = raw_end
            start = raw_start
            if start < 1 or end < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid range at index {idx}: page numbers must be >= 1.",
                )
            if start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid range at index {idx}: start page {start} exceeds end page {end}.",
                )
            if start > total_pages or end > total_pages:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Range {start}-{end} is out of range: file has {total_pages} pages.",
                )
            indices = list(range(start - 1, end))
            label = f"{start}" if start == end else f"{start}-{end}"
        else:
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid range at index {idx}: each entry must be a {{from, to}} object or range string.",
            )

        total_output_pages += len(indices)
        if cap > 0 and total_output_pages > cap:
            raise InvalidRequest(
                status_code=400,
                detail=f"This split names {total_output_pages} pages in total; the limit is "
                f"{cap} per request.",
            )
        ranges.append((label, indices))

    return ranges


def _parse_merge_plan(plan, num_files: int) -> list | None:
    """Parse the optional merge ``plan`` into a list of {file, pages} blocks.

    ``plan`` is the raw JSON string from the ``plan`` form field (or an
    already-decoded list, accepted for direct unit use). Returns ``None``
    when the plan is missing/empty so callers keep the legacy append-all
    behavior. Raises ``InvalidRequest`` 400 on any shape/index error.
    """
    if plan is None:
        return None
    if isinstance(plan, str):
        if not plan.strip():
            return None
        try:
            parsed = json.loads(plan)
        except Exception:
            raise InvalidRequest(
                status_code=400,
                detail="Invalid merge plan: must be a JSON array string, "
                'e.g. \'[{"file": 0, "pages": "1-2"}]\'.',
            )
    else:
        parsed = plan
    if parsed is None:
        return None
    if isinstance(parsed, list) and len(parsed) == 0:
        return None
    if not isinstance(parsed, list):
        raise InvalidRequest(
            status_code=400,
            detail="Invalid merge plan: must be a JSON array of {file, pages} blocks.",
        )
    # A plan is a short recipe; without a block cap a ~60 KB plan of 'all' blocks could ask
    # for hundreds of thousands of page clones in the request thread.
    if len(parsed) > MAX_MERGE_PLAN_BLOCKS:
        raise InvalidRequest(
            status_code=400,
            detail=f"A merge plan may contain at most {MAX_MERGE_PLAN_BLOCKS} blocks; "
            f"this one has {len(parsed)}.",
        )
    for i, block in enumerate(parsed):
        if not isinstance(block, dict):
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid merge plan block at index {i}: "
                "each block must be an object with 'file' and 'pages'.",
            )
        if "file" not in block or "pages" not in block:
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid merge plan block at index {i}: "
                "each block must contain 'file' and 'pages'.",
            )
        f = block["file"]
        if isinstance(f, bool) or not isinstance(f, int):
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid file index at plan block {i}: "
                "'file' must be a zero-based integer index.",
            )
        if f < 0 or f >= num_files:
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid file index {f} at plan block {i}: "
                f"only {num_files} files uploaded (valid range 0-{num_files - 1}).",
            )
        p = block["pages"]
        if not isinstance(p, str):
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid pages specification at plan block {i} for file index {f}: "
                "must be a string like '1-3, 5' or 'all'.",
            )
        if not p.strip():
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid pages specification at plan block {i} for file index {f}: "
                "pages string must not be empty.",
            )
    return parsed


def _parse_merge_pages_spec(
    pages_spec: str,
    total_pages: int,
    file_index: int,
    max_pages: int = MAX_MERGE_PLAN_PAGES,
) -> list[int]:
    """Parse a 1-based pages string into zero-based page indices.

    Supports ``all``, comma-separated numbers, closed ranges (``1-3``) and
    open-ended ranges (``3-`` means 3 to end). Raises ``InvalidRequest`` 400
    for unparsable input, page numbers beyond ``total_pages``, or selections
    exceeding ``max_pages``.
    """
    limit_display = max(max_pages, MAX_MERGE_PLAN_PAGES)
    return _parse_page_range_spec(
        pages_spec,
        total_pages,
        file_index=file_index,
        allow_open_start=True,
        max_pages=max_pages,
        over_cap_detail=(
            f"This merge plan would produce more than {limit_display} pages "
            f"(the limit is {limit_display}) and was refused. "
            "Fewer blocks or narrower page ranges will fit."
        ),
        empty_detail="pages string must not be empty.",
    )


def _parse_watermark_pages(pages: str, total_pages: int) -> list[int]:
    """Parse a 1-based pages string into zero-based page indices.

    Supports ``all`` (case-insensitive), comma-separated numbers, closed
    ranges (``1-3``) and open-ended ranges (``3-`` means 3 to end).
    Raises ``InvalidRequest`` 400 for unparsable input, empty selection,
    or page numbers beyond ``total_pages``.
    """
    cap = source_page_cap()
    return _parse_page_range_spec(
        pages,
        total_pages,
        allow_open_start=True,
        max_pages=cap if cap > 0 else None,
        over_cap_detail=(
            f"This selection exceeds the limit of {cap} pages per request (the limit is {cap})."
        ),
    )


_MAX_BLANK_DIMENSION_PT = 14_400.0  # PDF 1.7 max user space unit (200 inches)


def _validate_blank_dimension(value, name: str, index: int) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid blank page {name} at plan index {index}: must be a positive number.",
        )
    dim = float(value)
    if not math.isfinite(dim) or dim <= 0 or dim > _MAX_BLANK_DIMENSION_PT:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid blank page {name} at plan index {index}: "
            f"must be between 1 and {int(_MAX_BLANK_DIMENSION_PT)} points.",
        )
    return dim


def _validate_rotation(value, index: int) -> int:
    if value is None:
        return 0
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid rotation at plan index {index}: must be a multiple of 90 degrees.",
        )
    if value % 90 != 0:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid rotation {value} at plan index {index}: must be a multiple of 90 degrees.",
        )
    return value % 360


def parse_organize_plan(plan, num_files: int) -> list[dict]:
    """Parse and validate a structured organize ``plan``.

    Each item is either:
    - a source page: ``{"file": <0-based int>, "page": <1-based int>, "rotation"?: <multiple of 90>}``
      (optional ``"type": "page"``), or
    - a blank page: ``{"type": "blank", "width"?: <pt>, "height"?: <pt>, "rotation"?: <multiple of 90>}``.

    Raises ``InvalidRequest`` (400) on malformed JSON, invalid entries, or when the output
    page count exceeds ``MAX_MERGE_PLAN_PAGES``.
    """
    if isinstance(plan, str):
        if not plan.strip():
            raise InvalidRequest(status_code=400, detail="Organize plan must not be empty.")
        try:
            parsed = json.loads(plan)
        except Exception:
            raise InvalidRequest(
                status_code=400,
                detail="Invalid organize plan: must be a JSON array of page entries.",
            )
    else:
        parsed = plan

    if not isinstance(parsed, list):
        raise InvalidRequest(
            status_code=400,
            detail="Invalid organize plan: must be a JSON array of page entries.",
        )
    if len(parsed) == 0:
        raise InvalidRequest(
            status_code=400,
            detail="Organize plan must contain at least one page.",
        )
    if len(parsed) > MAX_MERGE_PLAN_PAGES:
        raise InvalidRequest(
            status_code=400,
            detail=f"This organize plan would produce {len(parsed)} pages, "
            f"which exceeds the limit of {MAX_MERGE_PLAN_PAGES} pages.",
        )

    normalized: list[dict] = []
    for i, item in enumerate(parsed):
        if not isinstance(item, dict):
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid organize plan entry at index {i}: must be an object.",
            )
        item_type = item.get("type", "page")
        if item_type == "blank":
            width = (
                _validate_blank_dimension(item["width"], "width", i)
                if item.get("width") is not None
                else None
            )
            height = (
                _validate_blank_dimension(item["height"], "height", i)
                if item.get("height") is not None
                else None
            )
            rotation = _validate_rotation(item.get("rotation", 0), i)
            normalized.append(
                {
                    "type": "blank",
                    "width": width,
                    "height": height,
                    "rotation": rotation,
                }
            )
            continue

        if item_type != "page":
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid organize plan entry type '{item_type}' at index {i}: "
                "expected 'page' or 'blank'.",
            )

        if "file" not in item or "page" not in item:
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid organize plan entry at index {i}: "
                "source pages require 'file' and 'page'.",
            )

        file_idx = item["file"]
        if isinstance(file_idx, bool) or not isinstance(file_idx, int):
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid file index at plan index {i}: 'file' must be a zero-based integer.",
            )
        if file_idx < 0 or file_idx >= num_files:
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid file index {file_idx} at plan index {i}: "
                f"only {num_files} file(s) uploaded (valid range 0-{num_files - 1}).",
            )

        page_num = item["page"]
        if isinstance(page_num, bool) or not isinstance(page_num, int) or page_num < 1:
            raise InvalidRequest(
                status_code=400,
                detail=f"Invalid page number at plan index {i}: 'page' must be a 1-based integer >= 1.",
            )

        rotation = _validate_rotation(item.get("rotation", 0), i)
        normalized.append(
            {
                "type": "page",
                "file": file_idx,
                "page": page_num,
                "rotation": rotation,
            }
        )

    return normalized


def validate_crop_bounds(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
) -> tuple[float, float, float, float]:
    """Validate normalized visual crop bounds in ``[0, 1]`` with positive area."""
    coords = (x0, y0, x1, y1)
    for value in coords:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise InvalidRequest("Crop coordinates must be finite numbers between 0 and 1.")
        if not math.isfinite(float(value)):
            raise InvalidRequest("Crop coordinates must be finite numbers between 0 and 1.")

    fx0, fy0, fx1, fy1 = float(x0), float(y0), float(x1), float(y1)
    if (
        fx0 < 0.0
        or fx0 > 1.0
        or fy0 < 0.0
        or fy0 > 1.0
        or fx1 < 0.0
        or fx1 > 1.0
        or fy1 < 0.0
        or fy1 > 1.0
    ):
        raise InvalidRequest("Crop coordinates must be between 0 and 1.")
    if fx0 >= fx1 or fy0 >= fy1:
        raise InvalidRequest(
            "Invalid crop area: right must be greater than left and bottom must be greater than top."
        )
    return fx0, fy0, fx1, fy1


def validate_page_rotations_syntax(raw: str | dict) -> dict[str, float]:
    """Validate ``page_rotations`` syntax without requiring a page count.

    Accepts a non-empty dict (or JSON object string) mapping 1-based ASCII page numbers
    to finite non-zero angles strictly in ``(-360, 360)``. Returns a normalized
    ``{page_str: angle}`` map suitable for JSON serialization.
    """
    if isinstance(raw, str):
        if not raw.strip():
            raise InvalidRequest(
                "Invalid page_rotations: must be a non-empty JSON object mapping page numbers to angles."
            )
        try:
            parsed = json.loads(raw)
        except Exception as exc:
            raise InvalidRequest(
                "Invalid page_rotations: must be a JSON object mapping page numbers to angles."
            ) from exc
    else:
        parsed = raw

    if not isinstance(parsed, dict) or len(parsed) == 0:
        raise InvalidRequest(
            "Invalid page_rotations: must be a non-empty JSON object mapping page numbers to angles."
        )

    max_entries = source_page_cap()
    if max_entries > 0 and len(parsed) > max_entries:
        raise InvalidRequest(f"page_rotations may contain at most {max_entries} page entries.")

    normalized: dict[str, float] = {}
    for key, val in parsed.items():
        if isinstance(key, bool):
            raise InvalidRequest(
                f"Invalid page number {key!r} in page_rotations: must be a 1-based integer."
            )
        if isinstance(key, int):
            page_num = key
        elif isinstance(key, str) and _PAGE_NUMBER_RE.fullmatch(key):
            page_num = int(key)
        else:
            raise InvalidRequest(
                f"Invalid page number {key!r} in page_rotations: must be a 1-based integer."
            )

        if page_num < 1:
            raise InvalidRequest(
                f"Invalid page number {key!r} in page_rotations: must be a 1-based integer."
            )

        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise InvalidRequest(
                f"Invalid rotation angle for page {page_num}: must be a finite number."
            )
        angle = float(val)
        if not math.isfinite(angle):
            raise InvalidRequest(
                f"Invalid rotation angle for page {page_num}: must be a finite number."
            )
        if angle <= -360 or angle >= 360:
            raise InvalidRequest(
                f"Invalid rotation angle {val} for page {page_num}: must be between -360 and 360 degrees."
            )
        if angle == 0:
            raise InvalidRequest(
                f"Invalid rotation angle {val} for page {page_num}: must be non-zero."
            )
        normalized[str(page_num)] = angle

    return normalized
