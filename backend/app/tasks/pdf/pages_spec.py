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
from app.limits import (
    MAX_MERGE_PLAN_BLOCKS,
    MAX_MERGE_PLAN_PAGES,
    MAX_PAGES_SPEC_CHARS,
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


def _expand_page_spec(
    pages: str,
    total_pages: int,
    *,
    max_pages: int | None,
    over_cap_detail: str,
    reject_leading_dash: bool,
    empty_detail: str,
    context_suffix: str = "",
) -> list[int]:
    """Validate and expand a 1-based page specification into zero-based indices.

    Enforces ``MAX_PAGES_SPEC_CHARS`` upfront before splitting and checks
    ``max_pages`` incrementally before appending any page or range so abusive
    inputs are rejected in O(1) memory and never allocate past the budget.
    ``max_pages=None`` disables the page-count cap (used when
    ``source_page_cap() == 0``); ``max_pages=0`` means zero remaining budget.
    """
    if not isinstance(pages, str):
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification{context_suffix}: "
            "must be a string like '1-3, 5' or 'all'.",
        )
    if len(pages) > MAX_PAGES_SPEC_CHARS:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification{context_suffix}: "
            f"input is too long (the limit is {MAX_PAGES_SPEC_CHARS} characters).",
        )
    s = pages.strip()
    if not s:
        raise InvalidRequest(
            status_code=400,
            detail=empty_detail,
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
        is_range = "-" in part and (not reject_leading_dash or not part.startswith("-"))
        if is_range:
            if part.count("-") != 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    f"could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            start_str, end_str = part.split("-", 1)
            start_str = start_str.strip()
            end_str = end_str.strip()
            if not start_str and not end_str:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    f"could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            try:
                start = 1 if not start_str else _page_number(start_str)
                end = total_pages if not end_str else _page_number(end_str)
            except ValueError:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    f"could not parse range '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if start < 1 or end < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    "page numbers must be >= 1.",
                )
            if start > end:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    f"start page {start} exceeds end page {end} in range '{part}'.",
                )
            if end > total_pages:
                bad_page = max(start, total_pages + 1)
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {bad_page} out of range{context_suffix}: "
                    f"file has {total_pages} pages.",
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
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    f"could not parse '{part}'. "
                    "Expected formats like '1-3', '5', '3-' or 'all'.",
                )
            if p < 1:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Invalid pages specification '{pages}'{context_suffix}: "
                    "page numbers must be >= 1.",
                )
            if p > total_pages:
                raise InvalidRequest(
                    status_code=400,
                    detail=f"Page {p} out of range{context_suffix}: "
                    f"file has {total_pages} pages.",
                )
            if max_pages is not None and len(result) + 1 > max_pages:
                raise InvalidRequest(status_code=400, detail=over_cap_detail)
            result.append(p - 1)
    if not result:
        raise InvalidRequest(
            status_code=400,
            detail=f"Invalid pages specification '{pages}'{context_suffix}: "
            "no pages selected. Expected formats like '1-3', '5', '3-' or 'all'.",
        )
    return result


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
    return _expand_page_spec(
        pages,
        total_pages,
        max_pages=cap if cap > 0 else None,
        over_cap_detail=(
            f"This selection exceeds the limit of {cap} pages per request "
            f"(the limit is {cap})."
        ),
        reject_leading_dash=True,
        empty_detail=(
            "Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'."
        ),
    )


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
    return _expand_page_spec(
        pages_spec,
        total_pages,
        max_pages=max_pages,
        over_cap_detail=(
            f"This merge plan would produce more than {limit_display} pages "
            f"(the limit is {limit_display}) and was refused. "
            "Fewer blocks or narrower page ranges will fit."
        ),
        reject_leading_dash=False,
        empty_detail=(
            f"Invalid pages specification for file index {file_index}: "
            "pages string must not be empty."
        ),
        context_suffix=f" for file index {file_index}",
    )


def _parse_watermark_pages(pages: str, total_pages: int) -> list[int]:
    """Parse a 1-based pages string into zero-based page indices.

    Supports ``all`` (case-insensitive), comma-separated numbers, closed
    ranges (``1-3``) and open-ended ranges (``3-`` means 3 to end).
    Raises ``InvalidRequest`` 400 for unparsable input, empty selection,
    or page numbers beyond ``total_pages``.
    """
    cap = source_page_cap()
    return _expand_page_spec(
        pages,
        total_pages,
        max_pages=cap if cap > 0 else None,
        over_cap_detail=(
            f"This selection exceeds the limit of {cap} pages per request "
            f"(the limit is {cap})."
        ),
        reject_leading_dash=False,
        empty_detail=(
            "Invalid pages specification: no pages selected. "
            "Expected formats like '1-3', '5', '3-' or 'all'."
        ),
    )
