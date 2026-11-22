"""The rotating file handler is the only way to find a 500's traceback by `X-Request-ID`.

The suite never exercised it, because `configure_logging()` skips pytest. These tests call it
with `force=True` and a temp path, then assert both handlers exist and that a second call is
idempotent (a duplicate handler would double every log line).
"""

from __future__ import annotations

import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path

import pytest

from app import logging_setup
from app.config import settings


@pytest.fixture
def clean_root():
    """Restore the root logger even when an assertion fails."""
    root = logging.getLogger()
    before = list(root.handlers)
    try:
        yield root
    finally:
        for handler in list(root.handlers):
            if handler not in before:
                root.removeHandler(handler)
                handler.close()


def test_configure_logging_installs_stream_and_rotating_file(clean_root, tmp_path, monkeypatch):
    log_path = tmp_path / "yourpdf.log"
    monkeypatch.setattr(settings, "log_file", str(log_path), raising=False)

    installed = logging_setup.configure_logging(force=True)

    assert installed == str(log_path)
    markers = {getattr(handler, "_yourpdf_handler", None) for handler in clean_root.handlers}
    assert {"stream", "file"} <= markers

    files = [h for h in clean_root.handlers if isinstance(h, RotatingFileHandler)]
    assert len(files) == 1
    assert files[0].maxBytes == 5 * 1024 * 1024
    assert files[0].backupCount == 3

    logging.getLogger("yourpdf.test").error("lookup me by request id")
    assert "lookup me by request id" in Path(installed).read_text(encoding="utf-8")


def test_second_call_does_not_add_a_second_file_handler(clean_root, tmp_path, monkeypatch):
    log_path = tmp_path / "yourpdf.log"
    monkeypatch.setattr(settings, "log_file", str(log_path), raising=False)

    logging_setup.configure_logging(force=True)
    logging_setup.configure_logging(force=True)

    files = [h for h in clean_root.handlers if isinstance(h, RotatingFileHandler)]
    assert len(files) == 1


def test_unwritable_log_path_degrades_to_stream_only(clean_root, tmp_path, monkeypatch):
    # A directory where a file is expected: opening it raises OSError, which must not be fatal.
    blocked = tmp_path / "not-a-file"
    blocked.mkdir()
    monkeypatch.setattr(settings, "log_file", str(blocked), raising=False)

    installed = logging_setup.configure_logging(force=True)

    assert installed is None
    assert not [h for h in clean_root.handlers if isinstance(h, RotatingFileHandler)]
