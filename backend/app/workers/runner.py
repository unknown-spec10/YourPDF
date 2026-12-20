"""Run Python workers in isolated child processes via a bounded LRU pool.

Why subprocesses rather than threads: PyMuPDF is not thread-safe, and a Python thread cannot
be killed. A malformed document that hangs inside MuPDF would otherwise hold the request slot
until the platform timeout. Each child is started in its own process group so a timeout can
kill it and anything it spawned.

Warm workers stay alive in a bounded LRU pool (``WorkerPool``) so repeated requests reuse the
already-loaded Python interpreter and native libraries (PyMuPDF, WeasyPrint, OpenCV, NumPy).
Control messages travel over a dedicated control pipe/socket separate from stdout and stderr;
per-job stdout/stderr are redirected to a per-job log file so PyMuPDF stdout hints never
corrupt control messages and internal errors keep traceback details.
"""

from __future__ import annotations

import atexit
import contextlib
import json
import os
import secrets
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from collections import OrderedDict, deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import RenderBudgetExceeded
from app.process import kill_tree, popen_group_kwargs, posix, process_rss_mb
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


class _LoopUnsupportedError(Exception):
    """Raised when a worker module only implements the one-shot CLI contract."""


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
    raw_field = error.get("field")
    error_field = (
        str(raw_field).strip() if isinstance(raw_field, str) and raw_field.strip() else None
    )

    if kind == "encrypted":
        raise InvalidRequest(
            message or "Unlock this PDF before processing.",
            status_code=422,
            code="ENCRYPTED_PDF",
            field=error_field,
        )
    if kind == "render_budget":
        status = error.get("status")
        code = error.get("code")
        raise RenderBudgetExceeded(
            message or "The document exceeded the render budget.",
            status_code=int(status) if status else None,
            code=str(code) if code else None,
            field=error_field,
        )
    if kind == "invalid":
        status = error.get("status")
        code = error.get("code")
        raise InvalidRequest(
            message or "The document could not be processed.",
            status_code=int(status) if status else None,
            code=str(code) if code else None,
            field=error_field,
        )
    if kind == "internal" and log_path is not None:
        # The worker prints its traceback to this log. It stays in the server log: `main.py`
        # turns the RuntimeError into a generic 500, so no path or library banner reaches the
        # client, but an operator can see why the child failed.
        detail = _tail(log_path)
        if detail:
            raise RuntimeError(f"{message or 'The PDF processing worker failed.'}\n{detail}")
    raise RuntimeError(message or "The PDF processing worker failed.")


def _worker_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    backend = str(BACKEND_ROOT)
    env["PYTHONPATH"] = os.pathsep.join(
        part for part in (backend, env.get("PYTHONPATH", "")) if part
    )
    return env


def _recv_json_line(
    buf: bytearray,
    timeout: float,
    read_chunk: Callable[[float], bytes | None],
) -> dict | None:
    """Read one newline-delimited JSON object from ``buf`` using ``read_chunk``."""
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        newline = buf.find(b"\n")
        if newline != -1:
            line = bytes(buf[:newline]).decode("utf-8", errors="replace").strip()
            del buf[: newline + 1]
            if not line:
                continue
            return json.loads(line)

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Timed out waiting for worker control message.")

        try:
            chunk = read_chunk(remaining)
        except InterruptedError:
            continue
        if not chunk:
            return None
        buf.extend(chunk)


class _PipeControlChannel:
    """POSIX dedicated bidirectional OS pipe pair separate from child stdout/stderr."""

    def __init__(self) -> None:
        req_r, req_w = os.pipe()
        try:
            ack_r, ack_w = os.pipe()
        except Exception:
            os.close(req_r)
            os.close(req_w)
            raise
        self._req_r: int | None = req_r
        self._req_w: int | None = req_w
        self._ack_r: int | None = ack_r
        self._ack_w: int | None = ack_w
        self._buf = bytearray()

    def child_args(self) -> list[str]:
        return [
            "--loop",
            "--control-in-fd",
            str(self._req_r),
            "--control-out-fd",
            str(self._ack_w),
        ]

    def popen_kwargs(self) -> dict[str, object]:
        return {"pass_fds": (self._req_r, self._ack_w)}

    def after_spawn(self) -> None:
        for attr in ("_req_r", "_ack_w"):
            fd = getattr(self, attr)
            if fd is not None:
                setattr(self, attr, None)
                with contextlib.suppress(OSError):
                    os.close(fd)

    def accept(self, timeout: float) -> None:
        return None

    def verify_ready(self, message: dict) -> bool:
        return bool(message.get("ready"))

    def send_json(self, payload: dict) -> None:
        if self._req_w is None:
            raise BrokenPipeError("Control channel is closed.")
        data = (json.dumps(payload) + "\n").encode("utf-8")
        view = memoryview(data)
        sent = 0
        while sent < len(data):
            written = os.write(self._req_w, view[sent:])
            if written <= 0:
                raise BrokenPipeError("Control pipe write returned 0 bytes.")
            sent += written

    def recv_json(self, timeout: float) -> dict | None:
        ack_r = self._ack_r
        if ack_r is None:
            return None

        def _read_pipe(remaining: float) -> bytes | None:
            ready, _, _ = select.select([ack_r], [], [], remaining)
            if not ready:
                raise TimeoutError("Timed out waiting for worker control message.")
            try:
                return os.read(ack_r, 4096)
            except InterruptedError:
                raise
            except OSError:
                return None

        return _recv_json_line(self._buf, timeout, _read_pipe)

    def close(self) -> None:
        for attr in ("_req_r", "_req_w", "_ack_r", "_ack_w"):
            fd = getattr(self, attr)
            if fd is not None:
                setattr(self, attr, None)
                with contextlib.suppress(OSError):
                    os.close(fd)


class _SocketControlChannel:
    """Windows dedicated loopback TCP control channel separate from child stdout/stderr."""

    def __init__(self) -> None:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        self._listener: socket.socket | None = listener
        self._port = int(listener.getsockname()[1])
        self._token = secrets.token_hex(16)
        self._conn: socket.socket | None = None
        self._buf = bytearray()

    def child_args(self) -> list[str]:
        return [
            "--loop",
            "--control-port",
            str(self._port),
            "--control-token",
            self._token,
        ]

    def popen_kwargs(self) -> dict[str, object]:
        return {}

    def after_spawn(self) -> None:
        return None

    def accept(self, timeout: float, process: subprocess.Popen | None = None) -> None:
        if self._listener is None:
            return
        deadline = time.monotonic() + max(0.0, timeout)
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Timed out waiting for worker control connection.")
                self._listener.settimeout(min(0.1, remaining))
                try:
                    conn, _ = self._listener.accept()
                    self._conn = conn
                    return
                except TimeoutError:
                    if process is not None and process.poll() is not None:
                        return
        finally:
            with contextlib.suppress(OSError):
                self._listener.close()
            self._listener = None

    def verify_ready(self, message: dict) -> bool:
        return bool(message.get("ready")) and message.get("token") == self._token

    def send_json(self, payload: dict) -> None:
        if self._conn is None:
            raise BrokenPipeError("Control socket is not connected.")
        data = (json.dumps(payload) + "\n").encode("utf-8")
        self._conn.settimeout(5.0)
        self._conn.sendall(data)

    def recv_json(self, timeout: float) -> dict | None:
        conn = self._conn
        if conn is None:
            return None

        def _read_socket(remaining: float) -> bytes | None:
            conn.settimeout(remaining)
            try:
                return conn.recv(4096)
            except TimeoutError as exc:
                raise TimeoutError("Timed out waiting for worker control message.") from exc
            except OSError:
                return None

        return _recv_json_line(self._buf, timeout, _read_socket)

    def close(self) -> None:
        for attr in ("_conn", "_listener"):
            sock = getattr(self, attr)
            if sock is not None:
                setattr(self, attr, None)
                with contextlib.suppress(OSError):
                    sock.close()


def _looks_like_oneshot_cli(returncode: int | None, boot_log: str) -> bool:
    if returncode != 2:
        return False
    lower = boot_log.lower()
    return "unrecognized arguments" in lower or "--request" in lower or "usage:" in lower


def _create_control_channel() -> _PipeControlChannel | _SocketControlChannel:
    return _PipeControlChannel() if posix() else _SocketControlChannel()


class _PooledWorker:
    """One persistent child process bound to a single worker module."""

    def __init__(
        self,
        module: str,
        process: subprocess.Popen,
        channel: _PipeControlChannel | _SocketControlChannel,
        boot_log_path: Path,
    ) -> None:
        self.module = module
        self.process = process
        self.pid = int(process.pid)
        self._channel = channel
        self._boot_log_path = boot_log_path
        self.jobs_completed = 0
        self._closed = False
        self._close_lock = threading.Lock()

    @classmethod
    def start(cls, module: str, timeout: float) -> _PooledWorker:
        deadline = time.monotonic() + max(0.05, timeout)
        channel = _create_control_channel()
        boot_fd, boot_name = tempfile.mkstemp(
            prefix="worker_boot_", suffix=".log", dir=ensure_tmp_dir()
        )
        boot_log_path = Path(boot_name)
        process: subprocess.Popen | None = None
        try:
            with os.fdopen(boot_fd, "wb") as boot_log:
                process = subprocess.Popen(
                    [sys.executable, "-m", module, *channel.child_args()],
                    cwd=str(BACKEND_ROOT),
                    env=_worker_env(),
                    stdin=subprocess.DEVNULL,
                    stdout=boot_log,
                    stderr=subprocess.STDOUT,
                    **channel.popen_kwargs(),
                    **popen_group_kwargs(),
                )
            channel.after_spawn()
        except Exception:
            channel.close()
            with contextlib.suppress(OSError):
                boot_log_path.unlink(missing_ok=True)
            raise

        worker = cls(module, process, channel, boot_log_path)
        try:
            remaining = deadline - time.monotonic()
            if isinstance(channel, _SocketControlChannel):
                channel.accept(remaining, process=process)
                remaining = deadline - time.monotonic()
            ready = channel.recv_json(remaining)
        except TimeoutError:
            worker.kill()
            raise WorkerTimeout(
                "Processing timed out, the file may be too complex.",
                code="PROCESSING_TIMEOUT",
            )
        except Exception:
            worker.kill()
            raise

        if not ready or not channel.verify_ready(ready):
            try:
                returncode = process.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                returncode = None
            detail = _tail(boot_log_path)
            worker.kill()
            if _looks_like_oneshot_cli(returncode, detail):
                raise _LoopUnsupportedError(module)
            raise RuntimeError(
                "The PDF processing worker exited during startup."
                + (f" Log: {detail}" if detail else "")
            )

        return worker

    def is_alive(self) -> bool:
        return not self._closed and self.process.poll() is None

    def run_job(
        self,
        request_path: Path,
        result_path: Path,
        log_path: Path,
        timeout: float,
    ) -> bool:
        """Dispatch one job and wait for completion. Returns False if the child died."""
        try:
            self._channel.send_json(
                {
                    "request": str(request_path),
                    "result": str(result_path),
                    "log": str(log_path),
                }
            )
            ack = self._channel.recv_json(timeout)
        except TimeoutError:
            self.kill()
            raise WorkerTimeout(
                "Processing timed out, the file may be too complex.",
                code="PROCESSING_TIMEOUT",
            )
        except (BrokenPipeError, OSError, json.JSONDecodeError):
            self.kill()
            return False

        if not ack or not ack.get("done"):
            self.kill()
            return False

        self.jobs_completed += 1
        return True

    def close(self, *, graceful: bool = True) -> None:
        # Lock-guarded check-and-set: shutdown() can race a run() thread's
        # release-close on the same worker; exactly one closer must act.
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
            try:
                if graceful and self.process.poll() is None:
                    with contextlib.suppress(OSError):
                        self._channel.send_json({"shutdown": True})
                self._channel.close()
                if graceful and self.process.poll() is None:
                    with contextlib.suppress(subprocess.TimeoutExpired):
                        self.process.wait(timeout=1.5)
                if self.process.poll() is None:
                    kill_tree(self.process.pid, is_posix=posix())
                    try:
                        self.process.wait(timeout=5.0)
                    except subprocess.TimeoutExpired:
                        try:
                            self.process.kill()
                            self.process.wait(timeout=2.0)
                        except OSError:
                            pass
            finally:
                self._channel.close()
                with contextlib.suppress(OSError):
                    self._boot_log_path.unlink(missing_ok=True)

    def kill(self) -> None:
        self.close(graceful=False)


def _run_oneshot_process(
    module: str,
    request_path: Path,
    result_path: Path,
    log_path: Path,
    timeout: float,
) -> None:
    """Fallback one-shot CLI execution for external/test modules without ``--loop``."""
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
            cwd=str(BACKEND_ROOT),
            env=_worker_env(),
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


def _read_worker_result(
    root: Path,
    result_path: Path,
    log_path: Path,
) -> tuple[WorkerRun | None, bool]:
    """Read and validate ``result.json`` and artifacts.

    Returns ``(WorkerRun, retire_worker)`` or raises the mapped domain/internal error.
    """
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

    # File-backed artifacts (#34 contract): paths point into ``root`` and the
    # caller owns cleanup via ``work_dir``; the pool must not delete ``root``
    # while the returned WorkerRun still references those paths.
    file_paths: dict[str, Path] = {}
    for name, value in (data.get("artifacts") or {}).items():
        if not value:
            continue
        artifact = _artifact_path(root, str(value))
        if not artifact.is_file():
            raise FileNotFoundError(artifact)
        file_paths[str(name)] = artifact

    if file_paths:
        return WorkerRun(payload=data, file_paths=file_paths, work_dir=root), False
    return WorkerRun(payload=data, file_paths={}, work_dir=None), False


class WorkerPool:
    """Bounded LRU pool of persistent per-module Python worker processes."""

    def __init__(
        self,
        *,
        max_procs: int | None = None,
        max_jobs: int | None = None,
        max_rss_mb: int | None = None,
        max_pending_closes: int = 1,
    ) -> None:
        self._max_procs_override = max_procs
        self._max_jobs_override = max_jobs
        self._max_rss_mb_override = max_rss_mb
        self._max_pending_closes = max(0, int(max_pending_closes))
        self._lock = threading.Lock()
        self._idle: OrderedDict[int, _PooledWorker] = OrderedDict()
        self._active: set[_PooledWorker] = set()
        self._starting = 0
        self._generation = 0
        self._oneshot_modules: set[str] = set()
        # Background reaper state: offloads graceful worker teardown from _acquire/_release.
        self._reaper_cond = threading.Condition()
        self._reap_queue: deque[_PooledWorker] = deque()
        self._closing: OrderedDict[int, _PooledWorker] = OrderedDict()
        self._reaper_thread: threading.Thread | None = None
        self._reaper_stop = False

    @property
    def max_procs(self) -> int:
        if self._max_procs_override is not None:
            return self._max_procs_override
        return int(settings.worker_pool_max_procs)

    @property
    def max_jobs(self) -> int:
        if self._max_jobs_override is not None:
            return self._max_jobs_override
        return int(settings.worker_max_jobs)

    @property
    def max_rss_mb(self) -> int:
        if self._max_rss_mb_override is not None:
            return self._max_rss_mb_override
        return int(settings.worker_max_rss_mb)

    def idle_workers(self) -> list[tuple[str, int]]:
        """Snapshot of ``(module, pid)`` in LRU→MRU order (for diagnostics and tests)."""
        with self._lock:
            return [(w.module, w.pid) for w in self._idle.values()]

    def closing_workers(self) -> list[tuple[str, int]]:
        """Snapshot of ``(module, pid)`` currently queued or in-flight for background closure."""
        with self._reaper_cond:
            return [(w.module, w.pid) for w in self._closing.values()]

    def drain_closing(self, timeout: float = 10.0) -> bool:
        """Wait up to ``timeout`` seconds for queued and in-flight worker closures to finish."""
        deadline = time.monotonic() + max(0.0, timeout)
        with self._reaper_cond:
            while self._closing:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._reaper_cond.wait(timeout=remaining)
            return True

    def _ensure_reaper_started_locked(self) -> None:
        if self._reaper_stop:
            return
        if self._reaper_thread is not None and self._reaper_thread.is_alive():
            return
        thread = threading.Thread(
            target=self._reaper_loop,
            name="worker-pool-reaper",
            daemon=True,
        )
        self._reaper_thread = thread
        thread.start()

    def _enqueue_close(self, workers: Iterable[_PooledWorker]) -> None:
        batch = [w for w in workers if w is not None]
        if not batch:
            return
        with self._reaper_cond:
            for worker in batch:
                key = id(worker)
                if key not in self._closing:
                    self._closing[key] = worker
                    self._reap_queue.append(worker)
            self._ensure_reaper_started_locked()
            self._reaper_cond.notify_all()

    def _reaper_loop(self) -> None:
        while True:
            with self._reaper_cond:
                while not self._reap_queue and not self._reaper_stop:
                    self._reaper_cond.wait()
                if not self._reap_queue and self._reaper_stop:
                    return
                worker = self._reap_queue.popleft()
            try:
                worker.close(graceful=True)
            except Exception:
                # Defensive: never let an unexpected error terminate the background reaper.
                pass
            finally:
                with self._reaper_cond:
                    self._closing.pop(id(worker), None)
                    self._reaper_cond.notify_all()

    def _enforce_pending_close_cap(self, timeout: float) -> None:
        """Bound pending background closures before spawning a replacement worker.

        Preserves the container memory envelope when rapid evictions/retirements outpace
        graceful teardown: escalates the oldest queued closure with ``kill()`` (no 1.5s wait),
        or waits briefly if all pending closures are already in-flight.
        """
        cap = self._max_pending_closes
        deadline = time.monotonic() + min(max(0.05, timeout), 2.0)
        while True:
            escalate: _PooledWorker | None = None
            with self._reaper_cond:
                if len(self._closing) <= cap:
                    return
                if self._reap_queue:
                    escalate = self._reap_queue.popleft()
                else:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return
                    self._reaper_cond.wait(timeout=remaining)
                    continue
            try:
                escalate.kill()
            finally:
                with self._reaper_cond:
                    self._closing.pop(id(escalate), None)
                    self._reaper_cond.notify_all()

    def _evict_idle_locked(self, limit: int) -> list[_PooledWorker]:
        """Pop oldest idle workers while total occupancy meets or exceeds ``limit``."""
        evicted: list[_PooledWorker] = []
        while self._idle and (len(self._idle) + len(self._active) + self._starting) >= limit:
            _, oldest = self._idle.popitem(last=False)
            evicted.append(oldest)
        return evicted

    def _acquire(self, module: str, timeout: float) -> tuple[_PooledWorker | None, int]:
        """Return a pooled worker, or ``(None, generation)`` when the pool is at capacity.

        At capacity the caller runs one-shot instead of spawning past the bound:
        evicting idle workers can only free slots when an idle worker exists, so
        with every slot active/starting the bound must refuse to grow the pool.
        """
        evicted: list[_PooledWorker] = []
        worker: _PooledWorker | None = None
        generation = 0
        at_capacity = False

        with self._lock:
            generation = self._generation
            # Pop MRU alive idle worker for this module, pruning any dead entries encountered.
            for key in list(reversed(self._idle.keys())):
                candidate = self._idle[key]
                if not candidate.is_alive():
                    evicted.append(self._idle.pop(key))
                    continue
                if candidate.module == module:
                    worker = self._idle.pop(key)
                    self._active.add(worker)
                    break

            if worker is None:
                limit = max(0, self.max_procs)
                evicted.extend(self._evict_idle_locked(limit))
                if (len(self._idle) + len(self._active) + self._starting) >= limit:
                    at_capacity = True
                else:
                    self._starting += 1

        if evicted:
            self._enqueue_close(evicted)

        if worker is not None:
            return worker, generation
        if at_capacity:
            # The oneshot fallback spawns a replacement process too, so bound pending
            # closures here as well (not only on the pooled-spawn path below): closing
            # workers are outside occupancy accounting, and alive = max_procs + _closing.
            self._enforce_pending_close_cap(timeout)
            return None, generation

        try:
            self._enforce_pending_close_cap(timeout)
            started = _PooledWorker.start(module, timeout)
        except Exception:
            with self._lock:
                self._starting -= 1
            raise

        with self._lock:
            self._starting -= 1
            if self._generation != generation:
                # Pool was shut down while this worker was starting.
                to_kill = started
            else:
                self._active.add(started)
                to_kill = None

        if to_kill is not None:
            to_kill.kill()
            raise RuntimeError("The PDF processing worker pool was shut down.")

        return started, generation

    def _should_retire(self, worker: _PooledWorker, *, retire_hint: bool) -> bool:
        if retire_hint or not worker.is_alive():
            return True
        if self.max_procs <= 0:
            return True
        max_jobs = self.max_jobs
        if max_jobs > 0 and worker.jobs_completed >= max_jobs:
            return True
        max_rss = self.max_rss_mb
        if max_rss > 0:
            rss = process_rss_mb(worker.pid)
            if rss is not None and rss > max_rss:
                return True
        return False

    def _release(self, worker: _PooledWorker, generation: int, *, retire: bool) -> None:
        to_close: list[_PooledWorker] = []
        should_close = self._should_retire(worker, retire_hint=retire)

        with self._lock:
            self._active.discard(worker)
            if should_close or self._generation != generation:
                to_close.append(worker)
            else:
                limit = max(0, self.max_procs)
                to_close.extend(self._evict_idle_locked(limit))
                if limit > 0:
                    self._idle[id(worker)] = worker
                else:
                    to_close.append(worker)

        if to_close:
            self._enqueue_close(to_close)

    def _run_oneshot(
        self,
        module: str,
        root: Path,
        request_path: Path,
        result_path: Path,
        log_path: Path,
        timeout: float,
    ) -> WorkerRun:
        _run_oneshot_process(module, request_path, result_path, log_path, timeout)
        result, _ = _read_worker_result(root, result_path, log_path)
        assert result is not None
        return result

    def run(
        self,
        module: str,
        request: dict,
        *,
        timeout_sec: float | None = None,
        prefix: str = "worker_",
    ) -> WorkerRun:
        timeout = settings.heavy_task_timeout_sec if timeout_sec is None else timeout_sec
        deadline = time.monotonic() + float(timeout)
        root = Path(tempfile.mkdtemp(prefix=prefix, dir=ensure_tmp_dir()))
        request_path = root / "request.json"
        result_path = root / "result.json"
        log_path = root / "worker.log"

        payload = dict(request)
        payload.setdefault("output_dir", str(root))
        request_path.write_text(json.dumps(payload), encoding="utf-8")
        keep_root = False

        try:
            use_oneshot = self.max_procs <= 0
            if not use_oneshot:
                with self._lock:
                    use_oneshot = module in self._oneshot_modules

            if use_oneshot:
                result = self._run_oneshot(
                    module, root, request_path, result_path, log_path, timeout
                )
                keep_root = bool(result.file_paths)
                return result

            try:
                worker, generation = self._acquire(module, max(0.05, deadline - time.monotonic()))
            except _LoopUnsupportedError:
                with self._lock:
                    self._oneshot_modules.add(module)
                result = self._run_oneshot(
                    module,
                    root,
                    request_path,
                    result_path,
                    log_path,
                    max(0.05, deadline - time.monotonic()),
                )
                keep_root = bool(result.file_paths)
                return result

            if worker is None:
                # Pool at capacity: run one-shot rather than exceed max_procs.
                # The one-shot process is bounded by the same shared deadline and
                # dies with the request, so the pool bound holds under concurrency
                # (at the cost of a cold start for this job only).
                result = self._run_oneshot(
                    module,
                    root,
                    request_path,
                    result_path,
                    log_path,
                    max(0.05, deadline - time.monotonic()),
                )
                keep_root = bool(result.file_paths)
                return result

            retire = False
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    worker.kill()
                    raise WorkerTimeout(
                        "Processing timed out, the file may be too complex.",
                        code="PROCESSING_TIMEOUT",
                    )
                completed = worker.run_job(request_path, result_path, log_path, remaining)
                if not completed:
                    retire = True
                try:
                    result, _ = _read_worker_result(root, result_path, log_path)
                    assert result is not None
                    keep_root = bool(result.file_paths)
                    return result
                except DomainError:
                    # Domain refusals (encrypted PDF, invalid input, limits) leave the worker healthy.
                    raise
                except Exception:
                    # Internal errors, unreadable/bad envelopes, or path escapes retire the child.
                    retire = True
                    raise
            except WorkerTimeout:
                retire = True
                raise
            finally:
                self._release(worker, generation, retire=retire)
        finally:
            if not keep_root:
                shutil.rmtree(root, ignore_errors=True)

    def shutdown(self) -> None:
        """Terminate all pooled worker process groups cleanly and drain background closures."""
        with self._lock:
            self._generation += 1
            idle = list(self._idle.values())
            self._idle.clear()
            active = list(self._active)
            self._active.clear()

        for worker in idle:
            worker.close(graceful=True)
        for worker in active:
            worker.kill()

        with self._reaper_cond:
            queued = list(self._reap_queue)
            self._reap_queue.clear()
            self._reaper_stop = True
            self._reaper_cond.notify_all()
            reaper = self._reaper_thread

        for worker in queued:
            try:
                worker.kill()
            finally:
                with self._reaper_cond:
                    self._closing.pop(id(worker), None)
                    self._reaper_cond.notify_all()

        if reaper is not None and reaper is not threading.current_thread():
            reaper.join()

        with self._reaper_cond:
            late_queued = list(self._reap_queue)
            self._reap_queue.clear()
            remaining_closing = list(self._closing.values())
            self._closing.clear()
            if self._reaper_thread is reaper:
                self._reaper_thread = None
                self._reaper_stop = False
            self._reaper_cond.notify_all()

        seen: set[int] = set()
        for worker in (*late_queued, *remaining_closing):
            key = id(worker)
            if key in seen:
                continue
            seen.add(key)
            worker.kill()


_DEFAULT_POOL = WorkerPool()
atexit.register(_DEFAULT_POOL.shutdown)


def get_worker_pool() -> WorkerPool:
    """Return the process-wide default ``WorkerPool``."""
    return _DEFAULT_POOL


def shutdown_worker_pool() -> None:
    """Terminate all workers in the default ``WorkerPool``."""
    _DEFAULT_POOL.shutdown()


def run_json_worker(
    module: str,
    request: dict,
    *,
    timeout_sec: float | None = None,
    prefix: str = "worker_",
) -> WorkerRun:
    """Run ``module`` with a JSON request and return its JSON payload plus artifact bytes."""
    return _DEFAULT_POOL.run(
        module,
        request,
        timeout_sec=timeout_sec,
        prefix=prefix,
    )
