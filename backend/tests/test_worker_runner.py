from __future__ import annotations

import os
import sys
import textwrap
import time
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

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
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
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
        r2 = pool.run(mod, {"mode": "ok", "text": "two"}, timeout_sec=10)
        pid1 = r1.payload["pid"]
        assert r2.payload["pid"] == pid1
        assert r1.files["markdown"] == b"one"
        assert r2.files["markdown"] == b"two"
        # After 2 jobs with max_jobs=2, the first worker must be retired.
        assert pool.idle_workers() == []
        assert not _pid_alive(pid1)

        r3 = pool.run(mod, {"mode": "ok", "text": "three"}, timeout_sec=10)
        pid2 = r3.payload["pid"]
        assert pid2 != pid1
        assert pool.idle_workers() == [(mod, pid2)]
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
        pid_b = pool.run(mod_b, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        assert pool.idle_workers() == [(mod_a, pid_a), (mod_b, pid_b)]

        # Touch mod_a so mod_b becomes least recently used.
        assert pool.run(mod_a, {"mode": "ok"}, timeout_sec=10).payload["pid"] == pid_a
        assert pool.idle_workers() == [(mod_b, pid_b), (mod_a, pid_a)]

        # Starting mod_c must evict mod_b and keep mod_a warm.
        pid_c = pool.run(mod_c, {"mode": "ok"}, timeout_sec=10).payload["pid"]
        assert pool.idle_workers() == [(mod_a, pid_a), (mod_c, pid_c)]
        assert not _pid_alive(pid_b)
        assert _pid_alive(pid_a)
        assert _pid_alive(pid_c)

        # mod_a is still warm with the original PID.
        assert pool.run(mod_a, {"mode": "ok"}, timeout_sec=10).payload["pid"] == pid_a
    finally:
        pool.shutdown()

    assert pool.idle_workers() == []
    assert not _pid_alive(pid_a)
    assert not _pid_alive(pid_c)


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
        assert (mod, pid) in get_worker_pool().idle_workers()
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
