"""Pre-decode and post-decode dimension checks for embedded PDF image XObjects.

Shared by both ``pdf-to-images`` (extract mode) and ``pdf-to-markdown`` workers so
oversized FlateDecode / Image XObjects (and their ``/SMask`` objects) are rejected
before PyMuPDF decompresses them into RAM.
"""

from __future__ import annotations

import math
from typing import TYPE_CHECKING

from app.errors import InvalidRequest
from app.limits import MAX_IMAGE_DIMENSION

if TYPE_CHECKING:
    import pymupdf

_MAX_INDIRECT_DEPTH = 5


def dimension_limit_message(max_dimension: int = MAX_IMAGE_DIMENSION) -> str:
    return f"Embedded image dimensions must be at most {max_dimension} pixels on each side."


def check_dimensions(width: int, height: int, *, max_dimension: int = MAX_IMAGE_DIMENSION) -> None:
    """Post-decode defense-in-depth check on decoded image width and height."""
    if width > max_dimension or height > max_dimension:
        raise InvalidRequest(dimension_limit_message(max_dimension))


def _parse_xref_ref(value: str) -> int | None:
    """Parse an indirect PDF reference string like ``'12 0 R'`` into its xref number."""
    parts = value.strip().split()
    if len(parts) == 3 and parts[2] == "R" and parts[0].isdigit() and parts[1].isdigit():
        xref = int(parts[0])
        return xref if xref > 0 else None
    return None


def _parse_numeric_token(raw: str) -> float | None:
    try:
        num = float(raw.strip())
    except ValueError:
        return None
    return num if math.isfinite(num) else math.inf


def _resolve_indirect_number(doc: pymupdf.Document, ref_val: str) -> float:
    """Resolve an indirect PDF numeric object (e.g. ``'5 0 R'``).

    Returns ``math.inf`` when the reference cannot be resolved to a finite number
    (cycle, depth limit, or non-numeric target) so callers fail closed.
    """
    xref_object = getattr(doc, "xref_object", None)
    if xref_object is None:
        return math.inf

    visited: set[int] = set()
    current_ref = ref_val
    for _ in range(_MAX_INDIRECT_DEPTH):
        target_xref = _parse_xref_ref(current_ref)
        if target_xref is None or target_xref in visited:
            return math.inf
        visited.add(target_xref)

        try:
            raw = str(xref_object(target_xref, compressed=True)).strip()
        except Exception:
            return math.inf

        num = _parse_numeric_token(raw)
        if num is not None:
            return num

        if _parse_xref_ref(raw) is not None:
            current_ref = raw
            continue

        return math.inf

    return math.inf


def _read_dimension_key(doc: pymupdf.Document, xref: int, key: str) -> float | None:
    """Read ``/Width`` or ``/Height`` from an XObject dictionary without decoding its stream.

    Returns ``None`` if the key is absent (``null``) or the document stub does not expose
    ``xref_get_key``, and ``math.inf`` if a present value is non-finite or unresolvable.
    """
    xref_get_key = getattr(doc, "xref_get_key", None)
    if xref_get_key is None:
        return None

    try:
        key_type, key_val = xref_get_key(xref, key)
    except Exception:
        return None

    if key_type == "null":
        return None
    if key_type in ("int", "float"):
        num = _parse_numeric_token(str(key_val))
        return num if num is not None else math.inf
    if key_type == "xref":
        return _resolve_indirect_number(doc, str(key_val))
    return math.inf


def xref_within_dimension_limits(
    doc: pymupdf.Document,
    xref: int,
    *,
    max_dimension: int = MAX_IMAGE_DIMENSION,
    check_smask: bool = True,
) -> bool:
    """Pre-check an image XObject's ``/Width`` and ``/Height`` (and optional ``/SMask``)
    from its PDF dictionary before any stream decompression or Pixmap allocation."""
    if xref <= 0:
        return True

    for key in ("Width", "Height"):
        val = _read_dimension_key(doc, xref, key)
        if val is not None and (not math.isfinite(val) or val > max_dimension):
            return False

    if check_smask:
        xref_get_key = getattr(doc, "xref_get_key", None)
        if xref_get_key is not None:
            try:
                smask_type, smask_val = xref_get_key(xref, "SMask")
            except Exception:
                smask_type, smask_val = ("null", "null")
            if smask_type == "xref":
                smask_xref = _parse_xref_ref(str(smask_val))
                if smask_xref is None:
                    return False
                if not xref_within_dimension_limits(
                    doc, smask_xref, max_dimension=max_dimension, check_smask=False
                ):
                    return False

    return True


def ensure_xref_within_dimension_limits(
    doc: pymupdf.Document,
    xref: int,
    *,
    max_dimension: int = MAX_IMAGE_DIMENSION,
    check_smask: bool = True,
) -> None:
    """Raise ``InvalidRequest`` if the XObject (or its ``/SMask``) exceeds dimension limits."""
    if not xref_within_dimension_limits(
        doc, xref, max_dimension=max_dimension, check_smask=check_smask
    ):
        raise InvalidRequest(dimension_limit_message(max_dimension))
