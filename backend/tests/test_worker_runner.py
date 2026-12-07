from __future__ import annotations

import pytest

from app.errors import InvalidRequest
from app.workers.runner import WorkerTimeout, run_json_worker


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
