from __future__ import annotations

import os
import sys
import textwrap
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.errors import InvalidRequest
from app.main import app as fastapi_app
from app.workers import runner as runner_mod
from app.workers.runner import (
    WorkerPool,
    WorkerTimeout,
    get_worker_pool,
    run_json_worker,
    shutdown_worker_pool,
)


def _pid_alive(pid: int) -> bool:
    if sys.platform.startswith("win"):
        # os.kill(pid, 0) is unreliable on Windows: it does not raise for dead pids whose
        # Popen handle is still referenced (e.g. held by the long-lived reaper thread's
        # frame), which made inline-close tests pass by accident of handle closure timing.
        # Ask the kernel for the exit code instead: a dead pid either won't open or
        # reports a code other than STILL_ACTIVE (259).
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, SystemError):
        return False
    if sys.platform.startswith("linux"):
        try:
            state = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
            # Zombie processes ("Z") are already dead waiting to be reaped.
            if ") Z " in state:
                return False
        except OSError:
            return False
    return True


def _write_persistent_worker(directory: Path, name: str) -> str:
    """Create a tiny persistent worker module using ``app.workers.protocol.serve``."""
    source = textwrap.dedent(
        """
        from __future__ import annotations

        import os
        import sys
        import time
        from pathlib import Path

        from app.tasks.pdf.encrypted import EncryptedPdf
        from app.workers.protocol import serve


        def _handler(request: dict, output_dir: Path) -> dict:
            mode = request.get("mode", "ok")
            if mode == "sleep":
                time.sleep(30)
            if mode == "block":
                entered = Path(request["entered"])
                entered.write_text(str(os.getpid()), encoding="utf-8")
                gate = Path(request["gate"])
                for _ in range(1200):
                    if gate.exists():
                        break
                    time.sleep(0.05)
            if mode == "crash":
                os._exit(3)
            if mode == "encrypted":
                raise EncryptedPdf("Unlock this PDF first.")
            if mode == "boom":
                raise RuntimeError("boom detail from persistent worker")
            if mode == "print":
                print("PYMUPDF HINT: stdout noise on persistent worker", flush=True)
                print("stderr diagnostic line", file=sys.stderr, flush=True)
            (output_dir / "output.md").write_text(request.get("text", "hello"), encoding="utf-8")
            return {
                "artifacts": {"markdown": "output.md"},
                "pid": os.getpid(),
                "worker_name": __name__,
            }


        if __name__ == "__main__":
            raise SystemExit(serve(_handler))
        """
    ).lstrip()
    (directory / f"{name}.py").write_text(source, encoding="utf-8")
    return name


def test_worker_returns_artifacts():
    run = run_json_worker(
        "tests.worker_support",
        {"mode": "ok", "text": "hello markdown"},
        timeout_sec=10,
    )

    assert run.payload["ok"] is True
    assert run.files["markdown"] == b"hello markdown"


def test_worker_stdout_noise_does_not_corrupt_result():
    run = run_json_worker(
        "tests.worker_support",
        {"mode": "print", "text": "still readable"},
        timeout_sec=10,
    )

    assert run.files["markdown"] == b"still readable"


def test_worker_unreadable_result_is_internal():
    """A truncated/garbage envelope is our bug, not the user's: RuntimeError, no JSON leak."""
    with pytest.raises(RuntimeError, match="unreadable result"):
        run_json_worker("tests.worker_support", {"mode": "garbage"}, timeout_sec=10)


def test_worker_unknown_version_is_internal():
    with pytest.raises(RuntimeError, match="unsupported result version"):
        run_json_worker("tests.worker_support", {"mode": "version"}, timeout_sec=10)


def test_worker_timeout_kills_the_child():
    with pytest.raises(WorkerTimeout) as excinfo:
        run_json_worker(
            "tests.worker_support",
            {"mode": "sleep"},
            timeout_sec=0.5,
        )

    assert excinfo.value.http_status == 504


def test_worker_path_traversal_is_rejected():
    with pytest.raises(RuntimeError):
        run_json_worker(
            "tests.worker_support",
            {"mode": "escape"},
            timeout_sec=10,
        )


def test_worker_encrypted_error_maps_to_422_code():
    with pytest.raises(InvalidRequest) as excinfo:
        run_json_worker(
            "tests.worker_support",
            {"mode": "encrypted"},
            timeout_sec=10,
        )

    assert excinfo.value.http_status == 422
    assert excinfo.value.code == "ENCRYPTED_PDF"


def test_worker_missing_result_is_internal():
    with pytest.raises(RuntimeError):
        run_json_worker(
            "tests.worker_support",
            {"mode": "exit"},
            timeout_sec=10,
        )


def test_pool_reuses_same_pid_until_max_jobs(tmp_path, monkeypatch):
    mod = _write_persistent_worker(tmp_path, "pool_reuse_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    pool = WorkerPool(max_procs=2, max_jobs=2, max_rss_mb=0)
    try:
        r1 = pool.run(mod, {"mode": "ok", "text": "one"}, timeout_sec=10)
        # NOTE: idle_workers() reports the tracked Popen pid; the handler payload
        # reports its own os.getpid(). They are equal on Linux but differ on
        # Windows (venv python.exe launcher spawns the interpreter as a child),
        # so idle-list assertions compare tracked-to-tracked and reuse
        # assertions compare payload-to-payload.
        tracked1 = pool.idle_workers()[0][1]
        r2 = pool.run(mod, {"mode": "ok", "text": "two"}, timeout_sec=10)
        pid1 = r1.payload["pid"]
        assert r2.payload["pid"] == pid1
        assert r1.files["markdown"] == b"one"
        assert r2.files["markdown"] == b"two"
        # After 2 jobs with max_jobs=2, the first worker must be retired.
        assert pool.idle_workers() == []
        assert pool.drain_closing(timeout=5.0)
        assert not _pid_alive(pid1)
        assert not _pid_alive(tracked1)

        r3 = pool.run(mod, {"mode": "ok", "text": "three"}, timeout_sec=10)
        pid2 = r3.payload["pid"]
        assert pid2 != pid1
        idle = pool.idle_workers()
        assert [m for m, _p in idle] == [mod]
        assert idle[0][1] != tracked1
    finally:
        pool.shutdown()


def test_pool_recycles_worker_when_rss_exceeds_limit(tmp_path, monkeypatch):
    mod = _write_persistent_worker(tmp_path, "pool_rss_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    rss_values = iter([128.0, 900.0, 128.0])
    monkeypatch.setattr(runner_mod, "process_rss_mb", lambda _pid: next(rss_values, 128.0))

    pool = WorkerPool(max_procs=2, max_jobs=50, max_rss_mb=768)
    try:
        r1 = pool.run(mod, {"mode": "ok"}, timeout_sec=10)
        r2 = pool.run(mod, {"mode": "ok"}, timeout_sec=10)
        pid1 = r1.payload["pid"]
        assert r2.payload["pid"] == pid1
        # Second call reported 900 MiB > 768 MiB -> retired.
        assert pool.idle_workers() == []
        assert pool.drain_closing(timeout=5.0)
        assert not _pid_alive(pid1)

        r3 = pool.run(mod, {"mode": "ok"}, timeout_sec=10)
        assert r3.payload["pid"] != pid1
    finally:
        pool.shutdown()


def test_pool_evicts_lru_idle_worker_across_three_modules(tmp_path, monkeypatch):
    mod_a = _write_persistent_worker(tmp_path, "pool_mod_a")
    mod_b = _write_persistent_worker(tmp_path, "pool_mod_b")
    mod_c = _write_persistent_worker(tmp_path, "pool_mod_c")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    pool = WorkerPool(max_procs=2, max_jobs=50, max_rss_mb=0)
    try:
        pid_a = pool.run(mod_a, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        tracked_a = dict(pool.idle_workers())[mod_a]
        pid_b = pool.run(mod_b, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        tracked_b = dict(pool.idle_workers())[mod_b]
        # Idle lists carry tracked Popen pids (== payload pids only on Linux;
        # see test_pool_reuses_same_pid_until_max_jobs).
        assert pool.idle_workers() == [(mod_a, tracked_a), (mod_b, tracked_b)]

        # Touch mod_a so mod_b becomes least recently used.
        assert pool.run(mod_a, {"mode": "ok"}, timeout_sec=10).payload["pid"] == pid_a
        assert pool.idle_workers() == [(mod_b, tracked_b), (mod_a, tracked_a)]

        # Starting mod_c must evict mod_b and keep mod_a warm.
        pid_c = pool.run(mod_c, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        idle_after_c = pool.idle_workers()
        assert [m for m, _p in idle_after_c] == [mod_a, mod_c]
        assert idle_after_c[0][1] == tracked_a
        tracked_c = idle_after_c[1][1]
        assert tracked_c not in (tracked_a, tracked_b)
        assert pool.drain_closing(timeout=5.0)
        assert not _pid_alive(pid_b)
        assert not _pid_alive(tracked_b)
        assert _pid_alive(pid_a)
        assert _pid_alive(pid_c)

        # mod_a is still warm with the original PID.
        assert pool.run(mod_a, {"mode": "ok"}, timeout_sec=10).payload["pid"] == pid_a
    finally:
        pool.shutdown()

    assert pool.idle_workers() == []
    assert not _pid_alive(pid_a)
    assert not _pid_alive(pid_c)


def test_pool_never_exceeds_max_procs_under_concurrency(tmp_path, monkeypatch):
    """With max_procs=1 and the only pooled worker busy, a concurrent job must run
    one-shot instead of spawning a second pooled worker past the bound.

    On the unfixed code _acquire evicts only *idle* workers and then spawns
    unconditionally, so the second job becomes a second pooled worker that
    returns to idle afterwards — asserting it does NOT appear in idle pids
    (and that total live pooled workers never exceeds 1) fails there.
    """
    import threading

    mod = _write_persistent_worker(tmp_path, "pool_bound_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    pool = WorkerPool(max_procs=1, max_jobs=50, max_rss_mb=0)
    entered = tmp_path / "entered.txt"
    gate = tmp_path / "gate.txt"
    outcome: dict[str, object] = {}

    def blocked_job():
        try:
            outcome["run"] = pool.run(
                mod,
                {"mode": "block", "entered": str(entered), "gate": str(gate), "text": "blocked"},
                timeout_sec=30,
            )
        except BaseException as exc:  # surfaced in the main thread below
            outcome["error"] = exc

    thread = threading.Thread(target=blocked_job)
    thread.start()
    try:
        # Wait until the single pooled worker is inside the blocking handler.
        for _ in range(200):
            if entered.exists():
                break
            time.sleep(0.05)
        assert entered.exists(), "blocked job never entered its handler"
        pid_blocked = int(entered.read_text(encoding="utf-8"))

        overflow = pool.run(mod, {"mode": "ok", "text": "overflow"}, timeout_sec=15)
        pid_overflow = overflow.payload["pid"]
        assert overflow.files["markdown"] == b"overflow"
        assert pid_overflow != pid_blocked
        # The overflow job ran one-shot: it must not join (or even enter) the pool.
        assert pool.idle_workers() == []
        assert pid_overflow not in [pid for _mod, pid in pool.idle_workers()]
        assert all(pid == pid_blocked for _mod, pid in [(m, p) for m, p in pool.idle_workers()])
    finally:
        gate.touch()
        thread.join(timeout=20)
        pool.shutdown()

    assert not thread.is_alive()
    assert "error" not in outcome, outcome.get("error")
    assert outcome["run"].files["markdown"] == b"blocked"  # type: ignore[attr-defined]


def test_pool_timeout_kills_tree_and_recovers_on_next_request(tmp_path, monkeypatch):
    mod = _write_persistent_worker(tmp_path, "pool_timeout_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    pool = WorkerPool(max_procs=2, max_jobs=50, max_rss_mb=0)
    try:
        pid1 = pool.run(mod, {"mode": "ok"}, timeout_sec=10).payload["pid"]

        with pytest.raises(WorkerTimeout) as excinfo:
            pool.run(mod, {"mode": "sleep"}, timeout_sec=0.4)

        assert excinfo.value.http_status == 504
        assert excinfo.value.code == "PROCESSING_TIMEOUT"
        assert pool.idle_workers() == []
        assert not _pid_alive(pid1)

        # Next request starts a fresh child cleanly.
        r2 = pool.run(mod, {"mode": "ok", "text": "recovered"}, timeout_sec=10)
        assert r2.payload["pid"] != pid1
        assert r2.files["markdown"] == b"recovered"
    finally:
        pool.shutdown()


def test_pool_stdout_noise_errors_and_crash_isolation(tmp_path, monkeypatch):
    mod = _write_persistent_worker(tmp_path, "pool_noise_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    pool = WorkerPool(max_procs=2, max_jobs=50, max_rss_mb=0)
    try:
        # Stdout/stderr noise must not corrupt the control channel.
        r1 = pool.run(mod, {"mode": "print", "text": "clean"}, timeout_sec=10)
        pid1 = r1.payload["pid"]
        assert r1.files["markdown"] == b"clean"

        # Domain errors (encrypted PDF) map to 422 ENCRYPTED_PDF and keep the warm worker alive.
        with pytest.raises(InvalidRequest) as enc_exc:
            pool.run(mod, {"mode": "encrypted"}, timeout_sec=10)
        assert enc_exc.value.http_status == 422
        assert enc_exc.value.code == "ENCRYPTED_PDF"
        assert pool.run(mod, {"mode": "ok"}, timeout_sec=10).payload["pid"] == pid1

        # Internal errors include traceback from the per-job log and retire the worker.
        with pytest.raises(RuntimeError) as err_exc:
            pool.run(mod, {"mode": "boom"}, timeout_sec=10)
        assert "boom detail from persistent worker" in str(err_exc.value)
        assert "Traceback" in str(err_exc.value)
        assert pool.idle_workers() == []

        # Sudden native crash mid-job raises RuntimeError and next request succeeds on a fresh child.
        pid2 = pool.run(mod, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        assert pid2 != pid1
        with pytest.raises(RuntimeError, match="exited without a result"):
            pool.run(mod, {"mode": "crash"}, timeout_sec=10)
        assert pool.idle_workers() == []
        assert not _pid_alive(pid2)

        r_after = pool.run(mod, {"mode": "ok", "text": "after crash"}, timeout_sec=10)
        assert r_after.payload["pid"] != pid2
        assert r_after.files["markdown"] == b"after crash"
    finally:
        pool.shutdown()


def test_fastapi_lifespan_shuts_down_default_worker_pool(tmp_path, monkeypatch):
    mod = _write_persistent_worker(tmp_path, "pool_lifespan_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    shutdown_worker_pool()
    with TestClient(fastapi_app):
        r1 = run_json_worker(mod, {"mode": "ok"}, timeout_sec=10)
        pid = r1.payload["pid"]
        # idle_workers carries tracked Popen pids (== payload pid only on Linux).
        assert [m for m, _p in get_worker_pool().idle_workers()] == [mod]
        assert _pid_alive(pid)

    assert get_worker_pool().idle_workers() == []
    assert not _pid_alive(pid)


def test_pool_socket_control_channel_reuses_and_times_out(tmp_path, monkeypatch):
    """Exercise the Windows loopback-socket control channel even when running on Linux."""
    mod = _write_persistent_worker(tmp_path, "pool_socket_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    monkeypatch.setattr(runner_mod, "_create_control_channel", runner_mod._SocketControlChannel)

    pool = WorkerPool(max_procs=2, max_jobs=50, max_rss_mb=0)
    try:
        r1 = pool.run(mod, {"mode": "print", "text": "sock-1"}, timeout_sec=10)
        r2 = pool.run(mod, {"mode": "ok", "text": "sock-2"}, timeout_sec=10)
        assert r1.payload["pid"] == r2.payload["pid"]
        assert r1.files["markdown"] == b"sock-1"
        assert r2.files["markdown"] == b"sock-2"

        with pytest.raises(WorkerTimeout) as excinfo:
            pool.run(mod, {"mode": "sleep"}, timeout_sec=0.4)
        assert excinfo.value.http_status == 504
        assert not _pid_alive(r1.payload["pid"])
    finally:
        pool.shutdown()


def test_pipe_control_channel_recv_json_retries_eintr_skips_blank_lines_and_handles_eof(
    monkeypatch,
):
    if sys.platform == "win32":
        pytest.skip("_PipeControlChannel uses POSIX select.select on pipe fds")

    channel = runner_mod._PipeControlChannel()
    try:
        assert channel._ack_w is not None
        os.write(channel._ack_w, b'\n   \n{"step": 1}\n\n{"step": 2}\n')

        real_select = runner_mod.select.select
        real_read = runner_mod.os.read
        select_calls = 0
        read_calls = 0

        def flaky_select(rlist, wlist, xlist, timeout):
            nonlocal select_calls
            select_calls += 1
            if select_calls == 1:
                raise InterruptedError("interrupted select")
            return real_select(rlist, wlist, xlist, timeout)

        def flaky_read(fd, n):
            nonlocal read_calls
            read_calls += 1
            if read_calls == 1:
                raise InterruptedError("interrupted read")
            return real_read(fd, n)

        monkeypatch.setattr(runner_mod.select, "select", flaky_select)
        monkeypatch.setattr(runner_mod.os, "read", flaky_read)

        assert channel.recv_json(1.0) == {"step": 1}
        assert select_calls >= 2
        assert read_calls >= 2
        # Second line is already buffered; blank line between messages is skipped.
        assert channel.recv_json(1.0) == {"step": 2}

        # Non-EINTR OSError on read returns None instead of propagating.
        monkeypatch.setattr(
            runner_mod.select, "select", lambda rlist, wlist, xlist, _t: (rlist, [], [])
        )
        monkeypatch.setattr(
            runner_mod.os, "read", lambda _fd, _n: (_ for _ in ()).throw(OSError("broken pipe"))
        )
        assert channel.recv_json(1.0) is None

        # EOF returns None.
        monkeypatch.setattr(runner_mod.select, "select", real_select)
        monkeypatch.setattr(runner_mod.os, "read", real_read)
        os.close(channel._ack_w)
        channel._ack_w = None
        assert channel.recv_json(1.0) is None
    finally:
        channel.close()

    # Closed channel returns None immediately.
    assert channel.recv_json(1.0) is None


def test_socket_control_channel_recv_json_skips_blank_lines_handles_eof_and_timeout():
    import socket

    class _FailingSocket:
        def settimeout(self, _timeout: float) -> None:
            return None

        def recv(self, _size: int) -> bytes:
            raise OSError("connection reset")

    channel = runner_mod._SocketControlChannel()
    client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        # Unconnected channel returns None immediately.
        assert channel.recv_json(0.1) is None

        client.connect(("127.0.0.1", channel._port))
        channel.accept(1.0)

        client.sendall(b'\n  \n{"part": ')
        client.sendall(b'"ok"}\n\n{"second": true}\n')

        assert channel.recv_json(1.0) == {"part": "ok"}
        assert channel.recv_json(1.0) == {"second": True}

        with pytest.raises(TimeoutError, match="Timed out waiting for worker control message"):
            channel.recv_json(0.05)

        # Non-timeout OSError returns None.
        real_conn = channel._conn
        assert real_conn is not None
        channel._conn = _FailingSocket()  # type: ignore[assignment]
        try:
            assert channel.recv_json(1.0) is None
        finally:
            channel._conn = real_conn

        # Peer EOF returns None.
        client.close()
        assert channel.recv_json(1.0) is None
    finally:
        client.close()
        channel.close()


def _write_slow_shutdown_worker(directory: Path, name: str, delay_sec: float = 0.6) -> str:
    """Create a persistent worker that delays exit after receiving ``{"shutdown": True}``."""
    source = textwrap.dedent(
        f"""
        from __future__ import annotations

        import os
        import time
        from pathlib import Path

        from app.workers.protocol import serve


        def _handler(request: dict, output_dir: Path) -> dict:
            (output_dir / "output.md").write_text(request.get("text", "ok"), encoding="utf-8")
            return {{
                "artifacts": {{"markdown": "output.md"}},
                "pid": os.getpid(),
                "worker_name": __name__,
            }}


        if __name__ == "__main__":
            code = serve(_handler)
            time.sleep({delay_sec!r})
            raise SystemExit(code)
        """
    ).lstrip()
    (directory / f"{name}.py").write_text(source, encoding="utf-8")
    return name


def test_pool_eviction_and_retirement_do_not_block_on_close(tmp_path, monkeypatch):
    """Regression test: neither _acquire eviction nor _release retirement may block on close()."""
    mod_a = _write_persistent_worker(tmp_path, "reap_nonblock_a")
    mod_b = _write_persistent_worker(tmp_path, "reap_nonblock_b")
    mod_c = _write_persistent_worker(tmp_path, "reap_nonblock_c")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    real_close = runner_mod._PooledWorker.close
    close_started = threading.Event()
    allow_close = threading.Event()
    closed_boot_logs: list[Path] = []

    def gated_close(self, *, graceful: bool = True) -> None:
        if graceful:
            close_started.set()
            allow_close.wait(timeout=3.0)
        closed_boot_logs.append(self._boot_log_path)
        real_close(self, graceful=graceful)

    monkeypatch.setattr(runner_mod._PooledWorker, "close", gated_close)

    # 1. Retirement (_release) must return immediately without waiting for close().
    retire_pool = WorkerPool(max_procs=2, max_jobs=1, max_rss_mb=0)
    try:
        t0 = time.monotonic()
        r1 = retire_pool.run(mod_a, {"mode": "ok", "text": "retire"}, timeout_sec=10)
        elapsed = time.monotonic() - t0
        pid_retired = r1.payload["pid"]

        assert elapsed < 1.5, f"_release blocked on close() for {elapsed:.2f}s"
        assert close_started.wait(timeout=2.0), "background reaper did not start closing worker"
        assert retire_pool.closing_workers(), "retiring worker should be tracked while in-flight"
        assert not retire_pool.drain_closing(timeout=0.05)

        allow_close.set()
        assert retire_pool.drain_closing(timeout=5.0)
        assert retire_pool.closing_workers() == []
        assert not _pid_alive(pid_retired)
        assert all(not path.exists() for path in closed_boot_logs)
    finally:
        allow_close.set()
        retire_pool.shutdown()

    # 2. Eviction (_acquire) must return immediately without waiting for close().
    close_started.clear()
    allow_close.clear()
    closed_boot_logs.clear()

    evict_pool = WorkerPool(max_procs=2, max_jobs=50, max_rss_mb=0)
    try:
        evict_pool.run(mod_a, {"mode": "ok"}, timeout_sec=10)
        pid_b = evict_pool.run(mod_b, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        # Touch mod_a so mod_b is evicted when mod_c starts.
        evict_pool.run(mod_a, {"mode": "ok"}, timeout_sec=10)

        t0 = time.monotonic()
        evict_pool.run(mod_c, {"mode": "ok", "text": "evict"}, timeout_sec=10)
        elapsed = time.monotonic() - t0

        assert elapsed < 1.5, f"_acquire blocked on close() for {elapsed:.2f}s"
        assert close_started.wait(timeout=2.0), "background reaper did not start closing evicted"
        assert [m for m, _p in evict_pool.closing_workers()] == [mod_b]

        allow_close.set()
        assert evict_pool.drain_closing(timeout=5.0)
        assert evict_pool.closing_workers() == []
        assert not _pid_alive(pid_b)
        assert all(not path.exists() for path in closed_boot_logs)
    finally:
        allow_close.set()
        evict_pool.shutdown()


def test_pool_pending_close_cap_escalates_excess_closures(tmp_path, monkeypatch):
    """When pending background closures exceed the safety cap, excess queued workers are killed."""
    mod = _write_persistent_worker(tmp_path, "reap_cap_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    real_close = runner_mod._PooledWorker.close
    first_close_started = threading.Event()
    allow_graceful = threading.Event()
    graceful_flags: list[bool] = []
    flags_lock = threading.Lock()

    def tracking_close(self, *, graceful: bool = True) -> None:
        with flags_lock:
            graceful_flags.append(graceful)
        if graceful:
            first_close_started.set()
            allow_graceful.wait(timeout=5.0)
        real_close(self, graceful=graceful)

    monkeypatch.setattr(runner_mod._PooledWorker, "close", tracking_close)

    # max_pending_closes=1: 1 in-flight graceful close is allowed; when a 2nd retires and a 3rd
    # job needs to spawn, the queued 2nd worker must be escalated with kill() (graceful=False).
    pool = WorkerPool(max_procs=1, max_jobs=1, max_rss_mb=0, max_pending_closes=1)
    try:
        pid1 = pool.run(mod, {"mode": "ok", "text": "1"}, timeout_sec=10).payload["pid"]
        assert first_close_started.wait(timeout=2.0)

        # 2nd job spawns while pid1 is in-flight (len(_closing) == 1 <= cap), then retires -> queued.
        pid2 = pool.run(mod, {"mode": "ok", "text": "2"}, timeout_sec=10).payload["pid"]
        assert len(pool.closing_workers()) == 2

        # 3rd job sees len(_closing) == 2 > cap (1): must escalate queued pid2 with kill() before
        # spawning the replacement worker.
        pid3 = pool.run(mod, {"mode": "ok", "text": "3"}, timeout_sec=10).payload["pid"]
        assert pid2 not in (pid1, pid3)
        assert not _pid_alive(pid2)
        with flags_lock:
            assert False in graceful_flags, "expected excess pending closure to escalate via kill()"

        allow_graceful.set()
        assert pool.drain_closing(timeout=5.0)
        assert not _pid_alive(pid1)
        assert not _pid_alive(pid3)
    finally:
        allow_graceful.set()
        pool.shutdown()


def test_pool_shutdown_waits_for_inflight_background_closures(tmp_path, monkeypatch):
    """shutdown() must drain queued and in-flight background closures before returning."""
    mod = _write_slow_shutdown_worker(tmp_path, "reap_shutdown_slow", delay_sec=0.4)
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    pool = WorkerPool(max_procs=2, max_jobs=1, max_rss_mb=0)
    pid1 = pool.run(mod, {"text": "slow-1"}, timeout_sec=10).payload["pid"]
    # Worker retired asynchronously and is still sleeping in its shutdown delay.
    assert _pid_alive(pid1)

    pool.shutdown()
    assert pool.idle_workers() == []
    assert pool.closing_workers() == []
    assert not _pid_alive(pid1)


def test_fastapi_lifespan_waits_for_inflight_background_closures(tmp_path, monkeypatch):
    """FastAPI lifespan exit leaves zero live worker PIDs even with in-flight background closes."""
    mod_a = _write_slow_shutdown_worker(tmp_path, "reap_lifespan_a", delay_sec=0.4)
    mod_b = _write_slow_shutdown_worker(tmp_path, "reap_lifespan_b", delay_sec=0.4)
    mod_c = _write_slow_shutdown_worker(tmp_path, "reap_lifespan_c", delay_sec=0.4)
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    shutdown_worker_pool()
    with TestClient(fastapi_app):
        pid_a = run_json_worker(mod_a, {"text": "a"}, timeout_sec=10).payload["pid"]
        pid_b = run_json_worker(mod_b, {"text": "b"}, timeout_sec=10).payload["pid"]
        # Evict mod_a to the background reaper right before lifespan shutdown.
        pid_c = run_json_worker(mod_c, {"text": "c"}, timeout_sec=10).payload["pid"]

    pool = get_worker_pool()
    assert pool.idle_workers() == []
    assert pool.closing_workers() == []
    assert not _pid_alive(pid_a)
    assert not _pid_alive(pid_b)
    assert not _pid_alive(pid_c)


def test_pool_socket_control_channel_background_reaping(tmp_path, monkeypatch):
    """Background reaping cleanly closes loopback socket channels and reaps child PIDs."""
    mod = _write_slow_shutdown_worker(tmp_path, "reap_socket_slow", delay_sec=0.2)
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    monkeypatch.setattr(runner_mod, "_create_control_channel", runner_mod._SocketControlChannel)

    pool = WorkerPool(max_procs=2, max_jobs=1, max_rss_mb=0)
    try:
        pid1 = pool.run(mod, {"text": "sock-retire"}, timeout_sec=10).payload["pid"]
        assert pool.drain_closing(timeout=5.0)
        assert pool.closing_workers() == []
        assert not _pid_alive(pid1)
    finally:
        pool.shutdown()


def test_pool_is_reusable_after_shutdown(tmp_path, monkeypatch):
    """shutdown() resets reaper state so the same pool instance can serve new jobs.

    The module singleton relies on this: lifespan exit calls shutdown_worker_pool(),
    and a later TestClient context reuses _DEFAULT_POOL.
    """
    mod = _write_persistent_worker(tmp_path, "reap_reuse_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    pool = WorkerPool(max_procs=1, max_jobs=50, max_rss_mb=0)
    try:
        first = pool.run(mod, {"mode": "ok", "text": "before"}, timeout_sec=10)
        assert first.files["markdown"] == b"before"

        pool.shutdown()
        assert pool.closing_workers() == []

        second = pool.run(mod, {"mode": "ok", "text": "after"}, timeout_sec=10)
        assert second.files["markdown"] == b"after"
        assert second.payload["pid"] != first.payload["pid"]
    finally:
        pool.shutdown()


def test_reaper_survives_close_exception(tmp_path, monkeypatch):
    """A close() that raises must not kill the reaper thread: the worker is still
    untracked (finally pop) and the pool keeps serving jobs afterwards."""
    mod = _write_persistent_worker(tmp_path, "reap_flaky_close_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    real_close = runner_mod._PooledWorker.close
    state = {"raised": False}

    def flaky_close(self, *, graceful: bool = True) -> None:
        real_close(self, graceful=graceful)
        if graceful and not state["raised"]:
            state["raised"] = True
            raise RuntimeError("close exploded after terminating the worker")

    monkeypatch.setattr(runner_mod._PooledWorker, "close", flaky_close)

    pool = WorkerPool(max_procs=1, max_jobs=1, max_rss_mb=0)
    try:
        pool.run(mod, {"mode": "ok", "text": "1"}, timeout_sec=10)
        assert pool.drain_closing(timeout=5.0)
        assert pool.closing_workers() == []

        # Reaper thread survived: retirement of the next worker is still reaped in background.
        pool.run(mod, {"mode": "ok", "text": "2"}, timeout_sec=10)
        assert pool.drain_closing(timeout=5.0)
        assert pool.closing_workers() == []
    finally:
        pool.shutdown()


def test_oneshot_path_enforces_pending_close_cap(tmp_path, monkeypatch):
    """At capacity, _acquire falls back to oneshot — the pending-close cap must be
    enforced there too, or alive processes drift past max_procs + cap."""
    mod = _write_persistent_worker(tmp_path, "reap_oneshot_cap_worker")
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    real_close = runner_mod._PooledWorker.close
    first_close_started = threading.Event()
    allow_graceful = threading.Event()
    graceful_flags: list[bool] = []
    flags_lock = threading.Lock()

    def tracking_close(self, *, graceful: bool = True) -> None:
        with flags_lock:
            graceful_flags.append(graceful)
        if graceful:
            first_close_started.set()
            allow_graceful.wait(timeout=5.0)
        real_close(self, graceful=graceful)

    monkeypatch.setattr(runner_mod._PooledWorker, "close", tracking_close)

    pool = WorkerPool(max_procs=1, max_jobs=1, max_rss_mb=0, max_pending_closes=1)
    entered = tmp_path / "entered.txt"
    gate = tmp_path / "gate.txt"
    holder: dict[str, object] = {}
    try:
        pid1 = pool.run(mod, {"mode": "ok", "text": "1"}, timeout_sec=10).payload["pid"]
        assert first_close_started.wait(timeout=2.0)

        # pid2 spawns (closing == cap), runs, retires -> queued behind gated pid1.
        pid2 = pool.run(mod, {"mode": "ok", "text": "2"}, timeout_sec=10).payload["pid"]
        assert len(pool.closing_workers()) == 2

        def hold_job() -> None:
            try:
                holder["result"] = pool.run(
                    mod,
                    {"mode": "block", "entered": str(entered), "gate": str(gate)},
                    timeout_sec=15,
                )
            except BaseException as exc:  # surfaced by the join assertions below
                holder["error"] = exc

        holder_thread = threading.Thread(target=hold_job)
        holder_thread.start()
        # Wait until the holder's pooled worker (pid3) is active and occupying the only slot.
        deadline = time.monotonic() + 5.0
        while not entered.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert entered.exists(), "holder job never started"

        # Pool at capacity -> oneshot path: must escalate queued pid2 (kill) before spawning.
        result = pool.run(mod, {"mode": "ok", "text": "oneshot"}, timeout_sec=10)
        assert result.files["markdown"] == b"oneshot"
        assert not _pid_alive(pid2)

        gate.write_text("go", encoding="utf-8")
        holder_thread.join(timeout=10)
        assert not holder_thread.is_alive()
        assert "error" not in holder, holder.get("error")

        allow_graceful.set()
        assert pool.drain_closing(timeout=5.0)
        assert not _pid_alive(pid1)
        with flags_lock:
            assert False in graceful_flags, "expected oneshot path to escalate via kill()"
    finally:
        allow_graceful.set()
        gate.write_text("go", encoding="utf-8")
        pool.shutdown()
