"""Unit tests for ``app.tasks.artifacts`` result wrappers and worker handoff lifecycle."""

from __future__ import annotations

from dataclasses import FrozenInstanceError
from pathlib import Path

import pytest

from app.tasks.artifacts import (
    ArtifactResultBase,
    ArtifactResultMixin,
    run_worker_session,
)
from app.tasks.common import FileArtifact
from app.tasks.image_tasks import ImageCompressResult
from app.tasks.pdf.compare.task import CompareVisualResult, compare_text_task
from app.tasks.pdf.compress import CompressResult
from app.tasks.pdf.enhance_scan.task import EnhanceScanResult
from app.tasks.pdf.markdown.task import PdfToMarkdownResult, pdf_to_markdown_task
from app.tasks.pdf.ocr import PreprocessedOcrResult
from app.tasks.pdf.redact.task import RedactionResult, detect_pii_task
from app.tasks.pdf.text import PdfToDocxResult
from app.tasks.pdf.web_to_pdf.task import WebToPdfResult
from app.tasks.pdf.workflow import WorkflowResult


class _TrackingRun:
    def __init__(
        self,
        *,
        payload: dict | None = None,
        file_paths: dict[str, Path] | None = None,
        files: dict[str, bytes] | None = None,
        work_dir: Path | None = None,
    ) -> None:
        self.payload = payload if payload is not None else {}
        self.file_paths = file_paths
        self.files = files if files is not None else {}
        self.work_dir = work_dir
        self.cleanup_calls = 0

    def cleanup(self) -> None:
        self.cleanup_calls += 1


# --- ArtifactResultBase & ArtifactResultMixin ------------------------------------------


def test_artifact_result_base_coerces_positional_artifact_and_cleans_up_idempotently(
    tmp_path: Path,
):
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    pdf_path = work_dir / "out.pdf"
    pdf_path.write_bytes(b"%PDF-1.4 payload")

    artifact = FileArtifact(
        path=str(pdf_path),
        download_name="doc.pdf",
        cleanup_paths=(str(work_dir),),
    )
    result = ArtifactResultBase(artifact)

    assert result.artifact is artifact
    assert result.output is artifact
    assert result.download_name == "doc.pdf"
    assert result.data == b"%PDF-1.4 payload"

    result.cleanup()
    assert not pdf_path.exists()
    assert not work_dir.exists()

    # Second cleanup call is a safe no-op.
    result.cleanup()
    assert not work_dir.exists()


def test_artifact_result_base_supports_bytes_str_and_empty_payloads():
    bytes_res = ArtifactResultBase(b"hello", "a.bin")
    assert bytes_res.artifact is None
    assert bytes_res.output == b"hello"
    assert bytes_res.data == b"hello"
    assert bytes_res.download_name == "a.bin"
    bytes_res.cleanup()  # no-op when artifact is None

    str_res = ArtifactResultBase("# Title\n", "a.md")
    assert str_res.output == "# Title\n"
    assert str_res.data == "# Title\n"

    empty_str_res = ArtifactResultBase("", "empty.md")
    assert empty_str_res.output == ""
    assert empty_str_res.data == ""

    empty_res = ArtifactResultBase()
    assert empty_res.output == b""
    assert empty_res.data == b""
    assert empty_res.download_name == ""


def test_pdf_to_markdown_result_preserves_str_payload_and_cleanup(tmp_path: Path):
    text_res = PdfToMarkdownResult(
        data="# Heading",
        download_name="markdown_doc.md",
        content_type="application/json",
        markdown="# Heading",
        page_count=1,
        word_count=1,
    )
    assert text_res.output == "# Heading"
    assert text_res.data == "# Heading"
    text_res.cleanup()

    zip_path = tmp_path / "bundle.zip"
    zip_path.write_bytes(b"PK\x03\x04")
    zip_res = PdfToMarkdownResult(
        artifact=FileArtifact(path=str(zip_path), download_name="markdown_doc.zip"),
        content_type="application/zip",
    )
    assert isinstance(zip_res.output, FileArtifact)
    assert zip_res.download_name == "markdown_doc.zip"
    assert zip_res.data == b"PK\x03\x04"
    zip_res.cleanup()
    assert not zip_path.exists()


def test_frozen_dataclass_results_preserve_immutability_equality_and_payload_assertions(
    tmp_path: Path,
):
    pdf_path = tmp_path / "compressed.pdf"
    pdf_path.write_bytes(b"%PDF-1.4 small")
    artifact = FileArtifact(path=str(pdf_path), download_name="compressed_a.pdf")

    c1 = CompressResult(
        download_name="compressed_a.pdf",
        original_size=100,
        output_size=14,
        artifact=artifact,
    )
    c2 = CompressResult(
        download_name="compressed_a.pdf",
        original_size=100,
        output_size=14,
        artifact=artifact,
    )
    assert c1 == c2
    assert c1.output is artifact
    assert c1.data == b"%PDF-1.4 small"

    with pytest.raises(FrozenInstanceError):
        c1.output_size = 999  # type: ignore[misc]

    with pytest.raises(TypeError):
        CompressResult("compressed_a.pdf", 100, 14)  # type: ignore[misc]

    c1.cleanup()
    assert not pdf_path.exists()
    c1.cleanup()  # idempotent

    empty_compress = CompressResult(
        download_name="empty.pdf",
        original_size=10,
        output_size=10,
    )
    with pytest.raises(AssertionError):
        _ = empty_compress.output
    with pytest.raises(AssertionError):
        _ = empty_compress.data

    img_path = tmp_path / "compressed.jpg"
    img_path.write_bytes(b"\xff\xd8\xff")
    img_artifact = FileArtifact(path=str(img_path), download_name="compressed_pic.jpg")
    i1 = ImageCompressResult(
        download_name="compressed_pic.jpg",
        original_size=50,
        output_size=3,
        artifact=img_artifact,
    )
    i2 = ImageCompressResult(
        download_name="compressed_pic.jpg",
        original_size=50,
        output_size=3,
        artifact=img_artifact,
    )
    assert i1 == i2
    assert i1.output is img_artifact
    assert i1.data == b"\xff\xd8\xff"

    with pytest.raises(FrozenInstanceError):
        i1.output_size = 1  # type: ignore[misc]

    i1.cleanup()
    assert not img_path.exists()
    i1.cleanup()

    empty_image = ImageCompressResult(
        download_name="empty.jpg",
        original_size=10,
        output_size=10,
    )
    with pytest.raises(AssertionError):
        _ = empty_image.output
    with pytest.raises(AssertionError):
        _ = empty_image.data


def test_all_ten_task_result_classes_inherit_shared_mixin_and_expose_cleanup():
    plain_classes = [
        WebToPdfResult,
        WorkflowResult,
        CompareVisualResult,
        RedactionResult,
        PdfToMarkdownResult,
        EnhanceScanResult,
        PreprocessedOcrResult,
        PdfToDocxResult,
    ]
    frozen_classes = [CompressResult, ImageCompressResult]

    for cls in plain_classes:
        assert issubclass(cls, ArtifactResultBase)
        assert issubclass(cls, ArtifactResultMixin)
        assert callable(getattr(cls, "cleanup"))

    for cls in frozen_classes:
        assert issubclass(cls, ArtifactResultMixin)
        assert callable(getattr(cls, "cleanup"))


# --- run_worker_session ----------------------------------------------------------------


def test_worker_session_transfers_work_dir_ownership_for_file_path_artifact(tmp_path: Path):
    work_dir = tmp_path / "worker_dir"
    work_dir.mkdir()
    out_file = work_dir / "out.pdf"
    out_file.write_bytes(b"%PDF-1.4")

    run = _TrackingRun(
        payload={"ok": True},
        file_paths={"pdf": out_file},
        work_dir=work_dir,
    )

    with run_worker_session(
        "app.workers.dummy",
        {"version": 1},
        timeout_sec=30,
        worker=lambda module, request, *, timeout_sec: run,
    ) as session:
        artifact = session.take_artifact("pdf", download_name="result.pdf")

    assert isinstance(artifact, FileArtifact)
    assert artifact.path == str(out_file)
    assert artifact.cleanup_paths == (str(work_dir),)
    assert run.cleanup_calls == 0
    assert work_dir.exists()

    artifact.cleanup()
    assert not work_dir.exists()


def test_worker_session_falls_back_to_files_when_file_paths_is_empty_dict():
    run = _TrackingRun(
        payload={"ok": True},
        file_paths={},
        files={"pdf": b"%PDF-fallback"},
    )

    with run_worker_session(
        "app.workers.dummy",
        {"version": 1},
        timeout_sec=30,
        worker=lambda module, request, *, timeout_sec: run,
    ) as session:
        output = session.take_artifact("pdf", download_name="result.pdf")

    assert output == b"%PDF-fallback"
    assert run.cleanup_calls == 1


def test_worker_session_cleans_up_on_missing_artifact_and_post_transfer_error(tmp_path: Path):
    empty_run = _TrackingRun(payload={}, file_paths={}, files={})
    with pytest.raises(RuntimeError, match="missing pdf"):
        with run_worker_session(
            "app.workers.dummy",
            {"version": 1},
            timeout_sec=10,
            worker=lambda module, request, *, timeout_sec: empty_run,
        ) as session:
            session.take_artifact("pdf", download_name="r.pdf", missing_error="missing pdf")
    assert empty_run.cleanup_calls == 1

    # Even if an error happens *after* take_artifact() transferred ownership, run.cleanup()
    # must still execute so work_dir is not leaked.
    work_dir = tmp_path / "post_err"
    work_dir.mkdir()
    out_file = work_dir / "out.pdf"
    out_file.write_bytes(b"%PDF")
    transfer_run = _TrackingRun(file_paths={"pdf": out_file}, work_dir=work_dir)

    with pytest.raises(ValueError, match="boom"):
        with run_worker_session(
            "app.workers.dummy",
            {"version": 1},
            timeout_sec=10,
            worker=lambda module, request, *, timeout_sec: transfer_run,
        ) as session:
            session.take_artifact("pdf", download_name="r.pdf")
            raise ValueError("boom")
    assert transfer_run.cleanup_calls == 1


def test_worker_session_forwards_non_default_prefix():
    seen: dict = {}
    run = _TrackingRun(payload={"x": 1})

    def fake_worker(module, request, *, timeout_sec, prefix="worker_"):
        seen["module"] = module
        seen["timeout_sec"] = timeout_sec
        seen["prefix"] = prefix
        return run

    with run_worker_session(
        "app.workers.enhance",
        {"version": 1},
        timeout_sec=45,
        prefix="enhance_",
        worker=fake_worker,
    ) as session:
        assert session.payload == {"x": 1}

    assert seen == {"module": "app.workers.enhance", "timeout_sec": 45, "prefix": "enhance_"}
    assert run.cleanup_calls == 1


# --- Migrated task regressions ---------------------------------------------------------


def test_pdf_to_markdown_falls_back_to_files_zip_when_file_paths_is_empty_dict(
    tmp_path: Path, monkeypatch
):
    import app.tasks.pdf.markdown.task as markdown_module

    pdf_file = tmp_path / "sample.pdf"
    pdf_file.write_bytes(b"%PDF-1.4")
    run = _TrackingRun(
        payload={"page_count": 2, "word_count": 10},
        file_paths={},
        files={"zip": b"PK\x03\x04zipbytes"},
    )
    monkeypatch.setattr(markdown_module, "run_json_worker", lambda *args, **kwargs: run)

    result = pdf_to_markdown_task(
        str(pdf_file), include_images=True, original_filename="sample.pdf"
    )

    assert result.content_type == "application/zip"
    assert result.data == b"PK\x03\x04zipbytes"
    assert result.download_name == "markdown_sample.zip"
    assert result.page_count == 2
    assert run.cleanup_calls == 1


def test_compare_text_and_detect_pii_always_call_run_cleanup(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compare.task as compare_module
    import app.tasks.pdf.redact.task as redact_module

    a = tmp_path / "a.pdf"
    b = tmp_path / "b.pdf"
    a.write_bytes(b"%PDF-1.4")
    b.write_bytes(b"%PDF-1.4")
    compare_run = _TrackingRun(payload={"version": 1, "ok": True, "pages": [], "timed_out": False})
    monkeypatch.setattr(compare_module, "run_json_worker", lambda *args, **kwargs: compare_run)

    compare_res = compare_text_task(str(a), str(b))
    assert compare_res.timed_out is False
    assert compare_run.cleanup_calls == 1

    c = tmp_path / "c.pdf"
    c.write_bytes(b"%PDF-1.4")
    pii_run = _TrackingRun(
        payload={
            "page_count": 1,
            "scanned_pages": [],
            "matches": [],
            "truncated": False,
            "timed_out": False,
        }
    )
    monkeypatch.setattr(redact_module, "run_json_worker", lambda *args, **kwargs: pii_run)

    pii_res = detect_pii_task(str(c), categories=["email"], custom_terms=[])
    assert pii_res.page_count == 1
    assert pii_run.cleanup_calls == 1
