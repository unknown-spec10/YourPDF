"""The child-process protocol every worker speaks, written once.

Five worker entrypoints each re-implemented argparse, the request decode, the ``version: 1``
result envelope and a three-arm error ladder. Two of them had no memory cap at all, and the
three that did read three different environment variables with two different defaults.

A worker now provides one function:

    def handler(request: dict, output_dir: Path) -> dict:
        ...                # write artifacts into output_dir
        return {"artifacts": {...}, "page_count": 3, ...}

and ``serve(handler)`` owns everything else.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Callable

from app.errors import DomainError
from app.tasks.pdf.encrypted import EncryptedPdf

# One env var, one default. `0` (or empty) disables the soft cap.
MEMORY_LIMIT_ENV = "WORKER_MEMORY_LIMIT_MB"
DEFAULT_MEMORY_LIMIT_MB = 1024

Handler = Callable[[dict, Path], dict]


def write_result(path: Path, payload: dict) -> None:
    """Write the result file atomically so a half-written JSON is never read."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(tmp, path)


def apply_memory_limit(default_mb: int = DEFAULT_MEMORY_LIMIT_MB) -> None:
    """A soft address-space cap; the parent's process-group timeout is the hard stop."""
    if sys.platform == "win32":
        return
    raw = os.environ.get(MEMORY_LIMIT_ENV, str(default_mb)).strip()
    if not raw or raw == "0":
        return
    try:
        import resource

        limit = int(raw) * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    except (ValueError, OSError):
        # A soft limit is advisory; a bad value must not kill the worker before it starts.
        pass


def _error(kind: str, message: str) -> dict:
    return {"version": 1, "ok": False, "error": {"kind": kind, "message": message}}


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
        write_result(result_path, _error("encrypted", str(exc)))
        return 0
    except DomainError as exc:
        write_result(result_path, _error("invalid", exc.detail or str(exc)))
        return 0
    except Exception as exc:  # noqa: BLE001 - the envelope is the only way to report it
        write_result(result_path, _error("internal", str(exc)))
        return 0

    write_result(result_path, {"version": 1, "ok": True, **payload})
    return 0
