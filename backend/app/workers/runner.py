"""Run a Python worker in a fresh process and collect a result file.

Why a subprocess rather than a thread: PyMuPDF is not thread-safe, and a Python thread cannot
be killed. A malformed document that hangs inside MuPDF would otherwise hold the request slot
until the platform timeout. The child is started in its own process group so a timeout can
kill it and anything it spawned.

The child writes JSON to ``--result`` and never to stdout. PyMuPDF prints layout hints to
stdout (``Consider using the pymupdf_layout package...``), so stdout is sent to a log file.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.process import kill_tree, posix, popen_group_kwargs
from app.storage import BACKEND_ROOT, ensure_tmp_dir


class WorkerTimeout(DomainError):
    """The worker exceeded its hard deadline."""

    http_status = 504


@dataclass(frozen=True)
class WorkerRun:
    payload: dict
    file_paths: dict[str, Path] = field(default_factory=dict)
    work_dir: Path | None = None

    @property
    def files(self) -> dict[str, bytes]:
        """Lazy bytes view for callers/tests that expect in-memory artifact bytes."""
        return {name: path.read_bytes() for name, path in self.file_paths.items()}

    def cleanup(self) -> None:
        """Remove the worker's temporary directory."""
        if self.work_dir is not None:
            shutil.rmtree(self.work_dir, ignore_errors=True)


def _tail(path: Path, limit: int = 4000) -> str:
    try:
        data = path.read_bytes()
    except OSError:
        return ""
    return data[-limit:].decode("utf-8", errors="replace")


def _artifact_path(root: Path, value: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        path = root / path
    resolved = path.resolve()
    if not resolved.is_relative_to(root.resolve()):
        raise RuntimeError("Worker returned a path outside its output directory.")
    return resolved


def _raise_worker_error(payload: dict, log_path: Path | None = None) -> None:
    error = payload.get("error") or {}
    kind = error.get("kind")
    message = str(error.get("message") or "").strip()

    if kind == "encrypted":
        raise InvalidRequest(
            message or "Unlock this PDF before processing.",
            status_code=422,
            code="ENCRYPTED_PDF",
        )
    if kind == "invalid":
        status = error.get("status")
        code = error.get("code")
        raise InvalidRequest(
            message or "The document could not be processed.",
            status_code=int(status) if status else None,
            code=str(code) if code else None,
        )
    if kind == "internal" and log_path is not None:
        # The worker prints its traceback to this log. It stays in the server log: `main.py`
        # turns the RuntimeError into a generic 500, so no path or library banner reaches the
        # client, but an operator can see why the child failed.
        detail = _tail(log_path)
        if detail:
            raise RuntimeError(
                f"{message or 'The PDF processing worker failed.'}\n{detail}"
            )
    raise RuntimeError(message or "The PDF processing worker failed.")


def run_json_worker(
    module: str,
    request: dict,
    *,
    timeout_sec: float | None = None,
    prefix: str = "worker_",
) -> WorkerRun:
    """Run ``module`` with a JSON request and return its JSON payload plus artifact bytes."""
    timeout = settings.heavy_task_timeout_sec if timeout_sec is None else timeout_sec
    root = Path(tempfile.mkdtemp(prefix=prefix, dir=ensure_tmp_dir()))
    request_path = root / "request.json"
    result_path = root / "result.json"
    log_path = root / "worker.log"

    payload = dict(request)
    payload.setdefault("output_dir", str(root))
    request_path.write_text(json.dumps(payload), encoding="utf-8")

    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    backend = str(BACKEND_ROOT)
    env["PYTHONPATH"] = os.pathsep.join(
        part for part in (backend, env.get("PYTHONPATH", "")) if part
    )

    keep_root = False
    try:
        with open(log_path, "w", encoding="utf-8", errors="replace") as log:
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    module,
                    "--request",
                    str(request_path),
                    "--result",
                    str(result_path),
                ],
                cwd=backend,
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
                **popen_group_kwargs(),
            )
            try:
                process.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                kill_tree(process.pid, is_posix=posix())
                try:
                    process.communicate(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                raise WorkerTimeout(
                    "Processing timed out, the file may be too complex.",
                    code="PROCESSING_TIMEOUT",
                )

        if not result_path.is_file():
            raise RuntimeError(
                "The PDF processing worker exited without a result."
                + (f" Log: {_tail(log_path)}" if log_path.is_file() else "")
            )

        try:
            data = json.loads(result_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError("The PDF processing worker returned an unreadable result.") from exc

        if data.get("version") != 1:
            raise RuntimeError("The PDF processing worker returned an unsupported result version.")
        if not data.get("ok"):
            _raise_worker_error(data, log_path)

        file_paths: dict[str, Path] = {}
        for name, value in (data.get("artifacts") or {}).items():
            if not value:
                continue
            artifact = _artifact_path(root, str(value))
            if not artifact.is_file():
                raise FileNotFoundError(artifact)
            file_paths[str(name)] = artifact

        if file_paths:
            keep_root = True
            return WorkerRun(payload=data, file_paths=file_paths, work_dir=root)
        return WorkerRun(payload=data, file_paths={}, work_dir=None)
    finally:
        if not keep_root:
            shutil.rmtree(root, ignore_errors=True)
