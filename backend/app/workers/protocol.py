"""The child-process protocol every worker speaks, written once.

A worker provides one function:

    def handler(request: dict, output_dir: Path) -> dict:
        ...                # write artifacts into output_dir
        return {"artifacts": {...}, "page_count": 3, ...}

and ``serve(handler)`` owns argv parsing, the request decode, the ``version: 1`` result
envelope and the error ladder.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from collections.abc import Callable
from pathlib import Path

from app.errors import DomainError
from app.tasks.pdf.encrypted import EncryptedPdf

# Optional soft cap on *virtual address space*. OFF by default.
#
# It used to default to 1024 MB, which killed exactly the tools that allocate the most:
# WeasyPrint (Pango/Cairo font maps), the compare pixel diff (NumPy/OpenBLAS arenas) and the
# workflow chain. RLIMIT_AS counts reserved virtual memory, not resident memory — native
# libraries reserve far more than they use — so a value that looks generous in RSS terms is
# not. The cap is also skipped on Windows, which is why the failure never appeared on a
# developer laptop.
#
# The real guards are already in place: the runner kills the whole process group at
# `HEAVY_TASK_TIMEOUT_SEC`, uploads are capped, and the container has a hard memory limit.
# Set WORKER_MEMORY_LIMIT_MB only if you want an additional, deliberate ceiling.
MEMORY_LIMIT_ENV = "WORKER_MEMORY_LIMIT_MB"
DEFAULT_MEMORY_LIMIT_MB = 0

Handler = Callable[[dict, Path], dict]


def memory_limit_mb(
    raw: str | None, default_mb: int = DEFAULT_MEMORY_LIMIT_MB
) -> int | None:
    """Parse the cap. Empty, `0`, a negative number or nonsense all mean "no cap"."""
    text = (raw if raw is not None else str(default_mb)).strip()
    if not text:
        return None
    try:
        value = int(text)
    except ValueError:
        return None
    return value if value > 0 else None


def write_result(path: Path, payload: dict) -> None:
    """Write the result file atomically so a half-written JSON is never read."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(tmp, path)


def apply_memory_limit(default_mb: int = DEFAULT_MEMORY_LIMIT_MB) -> None:
    """Apply the optional address-space cap. No-op on Windows and when unset."""
    if sys.platform == "win32":
        return
    limit_mb = memory_limit_mb(os.environ.get(MEMORY_LIMIT_ENV), default_mb)
    if limit_mb is None:
        return
    try:
        import resource

        limit = limit_mb * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    except (ValueError, OSError):
        # A soft limit is advisory; a bad value must not kill the worker before it starts.
        pass


def describe_error(exc: BaseException) -> str:
    """A message that is never empty.

    `MemoryError` and several native-loader failures stringify to `""`, which used to reach the
    client as the useless "The PDF processing worker failed." The class name at least names the
    failure.
    """
    message = str(exc).strip()
    return message or type(exc).__name__


def _error(
    kind: str,
    message: str,
    *,
    status: int | None = None,
    code: str | None = None,
) -> dict:
    error = {"kind": kind, "message": message}
    if status is not None:
        error["status"] = status
    if code:
        error["code"] = code
    return {"version": 1, "ok": False, "error": error}


def serve(handler: Handler) -> int:
    """Parse argv, load the request, run ``handler`` and write the result envelope."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    parser.add_argument("--result", required=True)
    args = parser.parse_args()

    result_path = Path(args.result)
    request = json.loads(Path(args.request).read_text(encoding="utf-8"))
    output_dir = Path(request["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)

    apply_memory_limit()

    try:
        payload = handler(request, output_dir)
    except EncryptedPdf as exc:
        write_result(result_path, _error("encrypted", describe_error(exc)))
        return 0
    except DomainError as exc:
        write_result(
            result_path,
            _error(
                "invalid",
                exc.detail or describe_error(exc),
                status=exc.http_status,
                code=exc.code,
            ),
        )
        return 0
    except Exception as exc:  # noqa: BLE001 - the envelope is the only way to report it
        # The traceback goes to the worker log, which the runner appends to its own error for
        # internal failures. Without this the process exits 0 with only a class name.
        traceback.print_exc()
        write_result(result_path, _error("internal", describe_error(exc)))
        return 0

    write_result(result_path, {"version": 1, "ok": True, **payload})
    return 0
