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
from app.limits import MAX_MERGE_PLAN_BLOCKS, MAX_MERGE_PLAN_PAGES, source_page_cap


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


def parse_page_selection(pages: str, total_pages: int) -> list[int]:
    """Parse a 1-based page selection into zero-based indices.

    Supports ``all`` (case-insensitive), comma-separated numbers, closed
    ranges (``1-3``), open-ended ranges (``3-`` means 3 to the last page)
    and repeated numbers. Order and duplicates are preserved so callers
    that reorder pages (organize) can repeat a page.

    Every malformed token raises ``InvalidRequest`` (400) with an
    actionable detail rather than leaking a bare ``ValueError``.
    """
    if not isinstance(pages, str):
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: must be a string like '1-3, 5' or 'all'.",
        )
    s = pages.strip()
    if not s:
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    if s.lower() == "all":
        return list(range(total_pages))

    result: list[int] = []
    for part in s.split(","):
        part = part.strip()
        if not part:
            continue
        # A leading '-' is a negative page number, not an open-start range.
        # The only open end this grammar supports is the trailing `3-`.
        if "-" in part and not part.startswith("-"):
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
                end = total_pages if not end_str else _page_number(end_str)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range "
                    f"'{part}'. Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if start < 1 or end < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': page numbers must be >= 1.",
                )
            if start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': start page {start} exceeds "
                    f"end page {end} in range '{part}'.",
                )
            for p in range(start, end + 1):
                if p > total_pages:
                    raise InvalidRequest(
                        status_code=400,
                        detail=f"Page {p} out of range: file has {total_pages} pages.",
                    )
                result.append(p - 1)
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
            if p > total_pages:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {p} out of range: file has {total_pages} pages.",
                )
            result.append(p - 1)
    if not result:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification '{pages}': no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    # One selection may not name more pages than the largest document the service accepts.
    # Without this, a ~200 KB 'pages'/'page_order' field could request a 100,000-page output
    # from a 2 KB upload and pin the request thread for minutes.
    cap = source_page_cap()
    if cap > 0 and len(result) > cap:
        raise InvalidRequest(
            status_code=400,
            detail=f"This selection names {len(result)} pages in total; the limit is "
            f"{cap} per request.",
        )
    return result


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

def _parse_merge_pages_spec(pages_spec: str, total_pages: int, file_index: int) -> list[int]:
    """Parse a 1-based pages string into zero-based page indices.

    Supports ``all``, comma-separated numbers, closed ranges (``1-3``) and
    open-ended ranges (``3-`` means 3 to end). Raises ``InvalidRequest`` 400
    for unparsable input or page numbers beyond ``total_pages``.
    """
    if not isinstance(pages_spec, str):
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification for file index {file_index}: "
            "must be a string like '1-3, 5' or 'all'.",
        )
    s = pages_spec.strip()
    if not s:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification for file index {file_index}: "
            "pages string must not be empty.",
        )
    if s.lower() == "all":
        return list(range(total_pages))
    pages: list[int] = []
    for part in s.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            if part.count("-") != 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            start_str, end_str = part.split("-", 1)
            start_str = start_str.strip()
            end_str = end_str.strip()
            if not start_str and not end_str:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            try:
                start = 1 if not start_str else _page_number(start_str)
                end = total_pages if not end_str else _page_number(end_str)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if start < 1 or end < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: page numbers must be >= 1.",
                )
            if start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: start page {start} exceeds end page {end} in range '{part}'.",
                )
            for p in range(start, end + 1):
                if p < 1 or p > total_pages:
                    raise InvalidRequest(
                        status_code=400,
                        detail=f"Page {p} out of range for file index {file_index}: "
                        f"file has {total_pages} pages.",
                    )
                pages.append(p - 1)
        else:
            try:
                p = _page_number(part)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: could not parse '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if p < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages_spec}' for file index "
                    f"{file_index}: page numbers must be >= 1.",
                )
            if p > total_pages:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {p} out of range for file index {file_index}: "
                    f"file has {total_pages} pages.",
                )
            pages.append(p - 1)
    if not pages:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification '{pages_spec}' for file index "
            f"{file_index}: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    return pages

def _parse_watermark_pages(pages: str, total_pages: int) -> list[int]:
    """Parse a 1-based pages string into zero-based page indices.

    Supports ``all`` (case-insensitive), comma-separated numbers, closed
    ranges (``1-3``) and open-ended ranges (``3-`` means 3 to end).
    Raises ``InvalidRequest`` 400 for unparsable input, empty selection,
    or page numbers beyond ``total_pages``.
    """
    if not isinstance(pages, str):
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: must be a string like '1-3, 5' or 'all'.",
        )
    s = pages.strip()
    if not s:
        raise InvalidRequest(
            status_code=400,
            detail="Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    if s.lower() == "all":
        return list(range(total_pages))
    result: list[int] = []
    for part in s.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            if part.count("-") != 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            start_str, end_str = part.split("-", 1)
            start_str = start_str.strip()
            end_str = end_str.strip()
            if not start_str and not end_str:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            try:
                start = 1 if not start_str else _page_number(start_str)
                end = total_pages if not end_str else _page_number(end_str)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if start < 1 or end < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': page numbers must be >= 1.",
                )
            if start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}': start page {start} exceeds "
                    f"end page {end} in range '{part}'.",
                )
            for p in range(start, end + 1):
                if p < 1 or p > total_pages:
                    raise InvalidRequest(
                        status_code=400,
                        detail=f"Page {p} out of range: file has {total_pages} pages.",
                    )
                result.append(p - 1)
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
            if p > total_pages:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {p} out of range: file has {total_pages} pages.",
                )
            result.append(p - 1)
    if not result:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification '{pages}': no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    # One selection may not name more pages than the largest document the service accepts.
    # Without this, a ~200 KB 'pages'/'page_order' field could request a 100,000-page output
    # from a 2 KB upload and pin the request thread for minutes.
    cap = source_page_cap()
    if cap > 0 and len(result) > cap:
        raise InvalidRequest(
            status_code=400,
            detail=f"This selection names {len(result)} pages in total; the limit is "
            f"{cap} per request.",
        )
    return result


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
