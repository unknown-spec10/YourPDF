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
import contextlib
import json
import os
import socket
import sys
import traceback
from collections.abc import Callable, Iterator
from pathlib import Path

from app.errors import DomainError
from app.limits import RenderBudgetExceeded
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


def memory_limit_mb(raw: str | None, default_mb: int = DEFAULT_MEMORY_LIMIT_MB) -> int | None:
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
    field: str | None = None,
) -> dict:
    error = {"kind": kind, "message": message}
    if status is not None:
        error["status"] = status
    if code:
        error["code"] = code
    if field:
        error["field"] = field
    return {"version": 1, "ok": False, "error": error}


def _run_one(handler: Handler, request_path: Path, result_path: Path) -> int:
    """Load one request file, run ``handler`` and write the atomic result envelope."""
    request = json.loads(request_path.read_text(encoding="utf-8"))
    output_dir = Path(request["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)

    try:
        payload = handler(request, output_dir)
    except EncryptedPdf as exc:
        write_result(
            result_path,
            _error("encrypted", describe_error(exc), field=getattr(exc, "field", None)),
        )
        return 0
    except RenderBudgetExceeded as exc:
        write_result(
            result_path,
            _error(
                "render_budget",
                exc.detail or describe_error(exc),
                status=exc.http_status,
                code=exc.code,
                field=exc.field,
            ),
        )
        return 0
    except DomainError as exc:
        write_result(
            result_path,
            _error(
                "invalid",
                exc.detail or describe_error(exc),
                status=exc.http_status,
                code=exc.code,
                field=exc.field,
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


def _flush_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if stream is not None:
            with contextlib.suppress(OSError):
                stream.flush()


@contextlib.contextmanager
def _redirect_job_stdio(log_path: Path | None) -> Iterator[None]:
    """Redirect OS fd 1/2 (both Python and native C stdout/stderr) to ``log_path`` for one job.

    Restores and closes ``log_path`` before returning so the runner can delete the per-job temp
    directory cleanly on Windows and never races against buffered output.
    """
    if log_path is None:
        yield
        return

    _flush_stdio()
    saved_out = os.dup(1)
    saved_err = os.dup(2)
    try:
        os.set_inheritable(saved_out, False)
        os.set_inheritable(saved_err, False)
    except OSError:
        pass

    log_file = open(log_path, "wb")
    try:
        log_fd = log_file.fileno()
        os.dup2(log_fd, 1)
        os.dup2(log_fd, 2)
        yield
    finally:
        _flush_stdio()
        with contextlib.suppress(OSError):
            os.dup2(saved_out, 1)
        with contextlib.suppress(OSError):
            os.dup2(saved_err, 2)
        for fd in (saved_out, saved_err):
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            log_file.close()


def _open_control_channel(args: argparse.Namespace):
    """Open the dedicated control channel separate from stdout and stderr."""
    if args.control_in_fd is not None and args.control_out_fd is not None:
        in_fd = int(args.control_in_fd)
        out_fd = int(args.control_out_fd)
        # Grandchildren (Ghostscript, ocrmypdf, etc.) must never inherit the control pipe.
        os.set_inheritable(in_fd, False)
        os.set_inheritable(out_fd, False)
        reader = os.fdopen(in_fd, "r", encoding="utf-8", errors="replace")
        writer = os.fdopen(out_fd, "w", encoding="utf-8", buffering=1)
        return reader, writer, None

    if args.control_port is not None:
        sock = socket.create_connection(("127.0.0.1", int(args.control_port)), timeout=30.0)
        sock.settimeout(None)
        reader = sock.makefile("r", encoding="utf-8", errors="replace")
        writer = sock.makefile("w", encoding="utf-8", buffering=1)
        return reader, writer, sock

    raise ValueError(
        "Persistent loop mode requires --control-in-fd/--control-out-fd or --control-port."
    )


def _serve_loop(handler: Handler, args: argparse.Namespace) -> int:
    """Process per-job descriptors arriving over the dedicated control channel until EOF."""
    apply_memory_limit()
    reader, writer, sock = _open_control_channel(args)
    try:
        ready: dict[str, object] = {"ready": True, "pid": os.getpid()}
        if args.control_token:
            ready["token"] = args.control_token
        writer.write(json.dumps(ready) + "\n")
        writer.flush()

        for raw_line in reader:
            line = raw_line.strip()
            if not line:
                continue
            job = json.loads(line)
            if job.get("shutdown"):
                break
            request_path = Path(job["request"])
            result_path = Path(job["result"])
            log_path = Path(job["log"]) if job.get("log") else None
            with _redirect_job_stdio(log_path):
                _run_one(handler, request_path, result_path)
            writer.write(json.dumps({"done": True, "pid": os.getpid()}) + "\n")
            writer.flush()
    finally:
        for handle in (writer, reader, sock):
            if handle is not None:
                with contextlib.suppress(OSError):
                    handle.close()
    return 0


def serve(handler: Handler) -> int:
    """Parse argv, load the request(s), run ``handler`` and write the result envelope."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--request")
    parser.add_argument("--result")
    parser.add_argument("--loop", action="store_true")
    parser.add_argument("--control-in-fd", type=int)
    parser.add_argument("--control-out-fd", type=int)
    parser.add_argument("--control-port", type=int)
    parser.add_argument("--control-token")
    args = parser.parse_args()

    if args.loop:
        return _serve_loop(handler, args)

    if not args.request or not args.result:
        parser.error("the following arguments are required: --request, --result")

    apply_memory_limit()
    return _run_one(handler, Path(args.request), Path(args.result))
