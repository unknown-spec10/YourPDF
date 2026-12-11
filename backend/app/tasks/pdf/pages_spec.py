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
import re

from app.errors import InvalidRequest
from app.limits import MAX_MERGE_PLAN_BLOCKS, MAX_SPLIT_RANGES, source_page_cap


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
