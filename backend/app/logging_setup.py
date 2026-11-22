"""One logging setup for the API process.

The container's stdout is collected by Cloud Run, but a local pytest/uvicorn run has nowhere
persistent to look up the traceback behind an ``X-Request-ID``. Keep both: a stream handler for
the platform and a 5 MiB rotating file (``LOG_FILE`` or ``<tmp>/yourpdf.log``).
"""

from __future__ import annotations

import logging
import os
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

from app.config import settings
from app.storage import ensure_tmp_dir

_FORMAT = "%(asctime)s %(levelname)s %(name)s %(message)s"
_MAX_BYTES = 5 * 1024 * 1024
_BACKUPS = 3
_HANDLER_MARKER = "_yourpdf_handler"


def _has_handler(kind: str, *, path: str | None = None) -> bool:
    for handler in logging.getLogger().handlers:
        if getattr(handler, _HANDLER_MARKER, None) != kind:
            continue
        if path is None:
            return True
        existing = getattr(handler, "baseFilename", None)
        # Windows returns a different case from `abspath` depending on how the path was built;
        # a case-sensitive compare would install a second handler and every line would double.
        if existing and os.path.normcase(os.path.abspath(existing)) == os.path.normcase(
            os.path.abspath(path)
        ):
            return True
    return False


def configure_logging(force: bool = False) -> str | None:
    """Install stream + rotating-file handlers once; return the log path (if any).

    Tests import ``app.main`` during collection. Adding an INFO stream handler there drowns the
    test output without helping anyone, so pytest runs keep their own logging and skip this.
    ``force=True`` bypasses that guard so the handler can be tested directly.
    """
    if not force and "pytest" in sys.modules:
        return None

    root = logging.getLogger()
    root.setLevel(os.environ.get("WEB_LOG_LEVEL", "INFO").upper())
    formatter = logging.Formatter(_FORMAT)

    if not _has_handler("stream"):
        stream = logging.StreamHandler()
        stream.setFormatter(formatter)
        setattr(stream, _HANDLER_MARKER, "stream")
        root.addHandler(stream)

    raw_path = (settings.log_file or "").strip()
    path = os.path.abspath(raw_path) if raw_path else os.path.join(ensure_tmp_dir(), "yourpdf.log")

    if _has_handler("file", path=path):
        return path

    try:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        file_handler = RotatingFileHandler(
            path,
            maxBytes=_MAX_BYTES,
            backupCount=_BACKUPS,
            encoding="utf-8",
        )
        file_handler.setFormatter(formatter)
        setattr(file_handler, _HANDLER_MARKER, "file")
        root.addHandler(file_handler)
    except OSError as exc:
        logging.getLogger(__name__).warning("Could not open log file %s: %s", path, exc)
        return None
    return path
