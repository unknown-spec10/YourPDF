"""Shared result-wrapper abstractions and worker artifact-handoff lifecycle.

Dedicated leaf submodule under ``app.tasks`` so task modules reuse one implementation of
``FileArtifact`` result wrappers and ``run_json_worker`` cleanup/ownership transfer without
growing ``app.tasks.common`` or introducing circular imports with ``app.workers.runner``.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, ClassVar

from app.tasks.common import FileArtifact
from app.workers.runner import run_json_worker


class ArtifactResultMixin:
    """Shared ``output``, ``data``, and ``cleanup()`` behavior for artifact-backed results.

    Compatible with both plain classes (via :class:`ArtifactResultBase`) and
    ``@dataclass(frozen=True)`` result types. Subclasses that guarantee a payload is
    always present can set ``_require_payload = True``.
    """

    artifact: FileArtifact | None
    _data: bytes | str | None
    _require_payload: ClassVar[bool] = False

    @property
    def output(self) -> FileArtifact | bytes | str:
        if self.artifact is not None:
            return self.artifact
        if self._data is not None:
            return self._data
        if self._require_payload:
            raise AssertionError("Result has neither artifact nor in-memory data.")
        return b""

    @property
    def data(self) -> bytes | str:
        if self._data is not None:
            return self._data
        if self.artifact is not None:
            return self.artifact.read_bytes()
        if self._require_payload:
            raise AssertionError("Result has neither artifact nor in-memory data.")
        return b""

    def cleanup(self) -> None:
        if self.artifact is not None:
            self.artifact.cleanup()


class ArtifactResultBase(ArtifactResultMixin):
    """Base class for plain-class task results backed by a ``FileArtifact`` or in-memory payload."""

    def __init__(
        self,
        data: bytes | str | FileArtifact | None = None,
        download_name: str = "",
        *,
        artifact: FileArtifact | None = None,
    ) -> None:
        if isinstance(data, FileArtifact) and artifact is None:
            artifact = data
            data = None
        self._data: bytes | str | None = data
        self.artifact: FileArtifact | None = artifact
        self.download_name: str = download_name or (artifact.download_name if artifact else "")


class WorkerRunSession:
    """Manages a single ``WorkerRun`` and optional ownership transfer to a ``FileArtifact``."""

    def __init__(self, run: Any) -> None:
        self.run = run
        self._transferred = False

    @property
    def payload(self) -> dict[str, Any]:
        return self.run.payload

    def take_artifact(
        self,
        key: str,
        *,
        download_name: str,
        missing_error: str | None = None,
    ) -> FileArtifact | bytes | None:
        """Extract artifact ``key`` from the worker run.

        Checks ``run.file_paths`` first; if present, transfers ``work_dir`` cleanup
        ownership to a :class:`FileArtifact` and marks the session as transferred so
        ``run.cleanup()`` is skipped on normal exit.

        Otherwise falls back to ``run.files.get(key)`` even when ``file_paths`` is an
        empty dict. Raises ``RuntimeError(missing_error)`` when missing and
        ``missing_error`` is set, or returns ``None``.
        """
        file_paths = getattr(self.run, "file_paths", None)
        artifact_path = file_paths.get(key) if file_paths else None
        if artifact_path is not None:
            work_dir = getattr(self.run, "work_dir", None)
            cleanup = (str(work_dir),) if work_dir is not None else ()
            self._transferred = True
            return FileArtifact(
                path=str(artifact_path),
                download_name=download_name,
                cleanup_paths=cleanup,
            )

        files = getattr(self.run, "files", None)
        data = files.get(key) if files else None
        if data:
            return data
        if missing_error is not None:
            raise RuntimeError(missing_error)
        return None

    def read_text(
        self,
        key: str,
        *,
        encoding: str = "utf-8",
        errors: str = "replace",
    ) -> str:
        """Read a text artifact from ``file_paths`` or fallback ``files`` without transferring."""
        file_paths = getattr(self.run, "file_paths", None)
        artifact_path = file_paths.get(key) if file_paths else None
        if artifact_path is not None:
            return Path(artifact_path).read_text(encoding=encoding, errors=errors)
        files = getattr(self.run, "files", None)
        raw = files.get(key, b"") if files else b""
        if isinstance(raw, str):
            return raw
        return raw.decode(encoding, errors=errors)

    def cleanup(self) -> None:
        if not self._transferred and hasattr(self.run, "cleanup"):
            self.run.cleanup()

    def force_cleanup(self) -> None:
        if hasattr(self.run, "cleanup"):
            self.run.cleanup()


@contextmanager
def run_worker_session(
    module: str,
    request: dict[str, Any],
    *,
    timeout_sec: float | None = None,
    prefix: str = "worker_",
    worker: Callable[..., Any] | None = None,
) -> Iterator[WorkerRunSession]:
    """Run a JSON worker and guarantee ``run.cleanup()`` unless artifact ownership transfers."""
    runner = run_json_worker if worker is None else worker
    kwargs: dict[str, Any] = {"timeout_sec": timeout_sec}
    if prefix != "worker_":
        kwargs["prefix"] = prefix
    run = runner(module, request, **kwargs)
    session = WorkerRunSession(run)
    try:
        yield session
    except BaseException:
        session.force_cleanup()
        raise
    else:
        session.cleanup()


__all__ = [
    "ArtifactResultBase",
    "ArtifactResultMixin",
    "WorkerRunSession",
    "run_worker_session",
]
