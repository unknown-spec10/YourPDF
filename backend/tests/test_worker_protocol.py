"""The shared child-process protocol: the parts that used to be copy-pasted five times."""

from __future__ import annotations

import pytest

from app.workers.protocol import describe_error, memory_limit_mb
from app.workers.runner import _raise_worker_error


def test_memory_limit_is_off_by_default():
    # A 1 GiB address-space cap killed the WeasyPrint, NumPy-diff and workflow workers in the
    # container while every test passed on Windows (which skips RLIMIT_AS entirely).
    assert memory_limit_mb(None) is None
    assert memory_limit_mb("") is None
    assert memory_limit_mb("0") is None
    assert memory_limit_mb("-5") is None
    assert memory_limit_mb("nonsense") is None


def test_memory_limit_parses_an_explicit_value():
    assert memory_limit_mb("2048") == 2048


def test_describe_error_names_the_type_when_the_message_is_empty():
    assert describe_error(MemoryError()) == "MemoryError"
    assert describe_error(RuntimeError("boom")) == "boom"


def test_domain_error_keeps_status_and_code():
    from app.errors import InvalidRequest

    with pytest.raises(InvalidRequest) as raised:
        _raise_worker_error(
            {
                "error": {
                    "kind": "invalid",
                    "message": "too many scanned pages",
                    "status": 413,
                    "code": "SCAN_TOO_LARGE",
                }
            }
        )

    assert raised.value.http_status == 413
    assert raised.value.code == "SCAN_TOO_LARGE"
    assert raised.value.field is None


def test_worker_error_preserves_optional_field():
    from app.errors import InvalidRequest
    from app.workers.protocol import _error

    corrupt_envelope = _error(
        "invalid",
        "Modified PDF could not be read as a PDF. It may be corrupt or truncated.",
        status=422,
        code="CORRUPT_PDF",
        field="file_b",
    )
    assert corrupt_envelope["error"]["field"] == "file_b"

    with pytest.raises(InvalidRequest) as corrupt_raised:
        _raise_worker_error(corrupt_envelope)
    assert corrupt_raised.value.http_status == 422
    assert corrupt_raised.value.code == "CORRUPT_PDF"
    assert corrupt_raised.value.field == "file_b"

    encrypted_envelope = _error(
        "encrypted",
        "Unlock Original PDF before comparing it.",
        field="file_a",
    )
    assert encrypted_envelope["error"]["field"] == "file_a"

    with pytest.raises(InvalidRequest) as encrypted_raised:
        _raise_worker_error(encrypted_envelope)
    assert encrypted_raised.value.http_status == 422
    assert encrypted_raised.value.code == "ENCRYPTED_PDF"
    assert encrypted_raised.value.field == "file_a"

    plain_envelope = _error("invalid", "Bad input", status=400)
    assert "field" not in plain_envelope["error"]


def test_internal_worker_error_appends_the_worker_log(tmp_path):
    log = tmp_path / "worker.log"
    log.write_text("Traceback (most recent call last):\n  ...\nMemoryError\n", encoding="utf-8")

    with pytest.raises(RuntimeError) as raised:
        _raise_worker_error({"error": {"kind": "internal", "message": "MemoryError"}}, log)

    assert "MemoryError" in str(raised.value)
    assert "Traceback" in str(raised.value)


def test_process_rss_mb_reads_current_process():
    import os
    import sys

    from app.process import process_rss_mb

    assert process_rss_mb(-1) is None
    rss = process_rss_mb(os.getpid())
    if sys.platform.startswith("linux") or sys.platform == "win32":
        assert rss is not None and rss > 0


def test_serve_requires_request_and_result_outside_loop_mode(monkeypatch):
    import sys

    from app.workers.protocol import serve

    monkeypatch.setattr(sys, "argv", ["worker"])
    with pytest.raises(SystemExit) as excinfo:
        serve(lambda _req, _out: {})
    assert excinfo.value.code == 2
