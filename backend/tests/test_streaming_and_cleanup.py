"""Regression tests for chunked streaming, temp-file cleanup, fused signature checks,
immediate upload spool closure, and path-based worker artifact handoff.
"""

from __future__ import annotations

import asyncio
import io
import sys
import textwrap
from pathlib import Path
from unittest.mock import patch

import pypdf
from fastapi import UploadFile
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject

from app import notices
from app.http_io import STREAM_CHUNK_SIZE, file_response
from app.main import app
from app.pdf_signatures import has_digital_signature
from app.routers import pdf as pdf_router
from app.tasks.common import FileArtifact
from app.uploads import save_multi_upload, save_upload_file, save_uploaded_image
from app.workers.runner import run_json_worker


def _make_signed_pdf_bytes(pages: int = 2) -> bytes:
    """Create a minimal valid PDF carrying a /Sig signature annotation."""
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    sig_annot = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/FT"): NameObject("/Sig"),
        }
    )
    sig_ref = writer._add_object(sig_annot)
    writer._root_object[NameObject("/AcroForm")] = DictionaryObject(
        {NameObject("/Fields"): ArrayObject([sig_ref])}
    )
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_file_response_streams_fixed_chunks_without_content_length_and_cleans_up(tmp_path: Path):
    payload = b"A" * (STREAM_CHUNK_SIZE * 3 + 1234)
    work_dir = tmp_path / "worker_dir"
    work_dir.mkdir()
    out_file = work_dir / "output.pdf"
    out_file.write_bytes(payload)

    artifact = FileArtifact(
        path=str(out_file),
        download_name="streamed.pdf",
        cleanup_paths=(str(work_dir),),
    )
    response = file_response(artifact, headers={"X-Custom-Test": "ok"})

    # Guardrail: never emit Content-Length on streamed file responses.
    header_keys = {k.lower() for k in response.headers.keys()}
    assert "content-length" not in header_keys
    assert response.headers["x-custom-test"] == "ok"
    assert "streamed.pdf" in response.headers["content-disposition"]

    async def _drain() -> list[bytes]:
        collected: list[bytes] = []
        async for chunk in response.body_iterator:
            collected.append(chunk)
        return collected

    chunks = asyncio.run(_drain())

    assert len(chunks) == 4
    assert [len(c) for c in chunks] == [
        STREAM_CHUNK_SIZE,
        STREAM_CHUNK_SIZE,
        STREAM_CHUNK_SIZE,
        1234,
    ]
    assert b"".join(chunks) == payload
    # Generator finally block removes the file and worker dir immediately.
    assert not out_file.exists()
    assert not work_dir.exists()

    # BackgroundTask is also safe / idempotent if invoked afterward.
    if response.background is not None:
        asyncio.run(response.background())
    assert not work_dir.exists()


def test_file_response_cleans_up_on_mid_stream_abort(tmp_path: Path):
    payload = b"B" * (STREAM_CHUNK_SIZE * 4 + 500)
    work_dir = tmp_path / "abort_worker_dir"
    work_dir.mkdir()
    out_file = work_dir / "large.pdf"
    out_file.write_bytes(payload)

    artifact = FileArtifact(
        path=str(out_file),
        download_name="large.pdf",
        cleanup_paths=(str(work_dir),),
    )
    response = file_response(artifact)

    async def _read_one_then_abort() -> bytes:
        aiter = response.body_iterator
        first = await anext(aiter)
        assert out_file.exists()
        await aiter.aclose()
        return first

    first_chunk = asyncio.run(_read_one_then_abort())
    assert len(first_chunk) == STREAM_CHUNK_SIZE
    assert not out_file.exists()
    assert not work_dir.exists()


def test_signed_pdf_routes_read_once_without_pre_task_signature_scan(monkeypatch):
    """Routers must not call pre-task signature_headers; tasks fuse the check into their open handle."""
    assert not hasattr(pdf_router, "signature_headers")

    signed_pdf = _make_signed_pdf_bytes(pages=2)
    reader_calls = 0
    real_pdf_reader = pypdf.PdfReader

    def counting_reader(*args, **kwargs):
        nonlocal reader_calls
        reader_calls += 1
        return real_pdf_reader(*args, **kwargs)

    monkeypatch.setattr(pypdf, "PdfReader", counting_reader)
    monkeypatch.setattr("app.tasks.pdf.transform.PdfReader", counting_reader)
    monkeypatch.setattr("app.pdf_signatures.PdfReader", counting_reader)

    client = TestClient(app)
    resp = client.post(
        "/api/rotate",
        files={"file": ("signed.pdf", signed_pdf, "application/pdf")},
        data={"rotation": "90"},
    )
    assert resp.status_code == 200
    assert "content-length" not in {k.lower() for k in resp.headers.keys()}
    assert resp.headers.get(notices.CODE_HEADER.lower()) == notices.SIGNATURES_INVALIDATED
    assert resp.headers.get(notices.NOTICE_HEADER.lower())
    # Opened exactly once by require_pypdf_unlocked and reused for both signature inspection and rotation.
    assert reader_calls == 1


def test_pdf_signatures_chunked_scan_never_calls_unbounded_read(tmp_path: Path):
    """The fallback byte scan in pdf_signatures.py must read in bounded chunks, never handle.read()."""
    f = tmp_path / "fake.pdf"
    f.write_bytes(b"%PDF-1.4\n" + (b"0" * 100_000) + b"/ByteRange [0 1 2 3] /Type /Sig\n%%EOF")

    read_sizes: list[int | None] = []
    real_open = open

    class TrackingReader:
        def __init__(self, fh):
            self._fh = fh

        def read(self, size=-1):
            read_sizes.append(size)
            return self._fh.read(size)

        def seek(self, *args, **kwargs):
            return self._fh.seek(*args, **kwargs)

        def tell(self):
            return self._fh.tell()

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return self._fh.__exit__(*exc)

    def tracking_open(path, mode="r", *args, **kwargs):
        fh = real_open(path, mode, *args, **kwargs)
        if str(path) == str(f) and "b" in mode:
            return TrackingReader(fh)
        return fh

    with patch("builtins.open", side_effect=tracking_open):
        assert has_digital_signature(str(f)) is True

    # Every read on the file handle had an explicit bounded chunk size (> 0).
    assert read_sizes
    assert all(size is not None and size > 0 for size in read_sizes)


def test_uploads_close_spooled_file_immediately(tmp_path: Path, monkeypatch):
    monkeypatch.setattr("app.uploads.ensure_tmp_dir", lambda: str(tmp_path))

    # 1. save_upload_file
    buf1 = io.BytesIO(b"%PDF-1.4\nhello")
    up1 = UploadFile(file=buf1, filename="doc.pdf")
    p1 = save_upload_file(up1, ".pdf")
    assert buf1.closed
    Path(p1).unlink(missing_ok=True)

    # 2. save_multi_upload
    buf2 = io.BytesIO(b"%PDF-1.4\na")
    buf3 = io.BytesIO(b"%PDF-1.4\nb")
    up2 = UploadFile(file=buf2, filename="a.pdf")
    up3 = UploadFile(file=buf3, filename="b.pdf")
    paths = save_multi_upload([up2, up3], ".pdf")
    assert buf2.closed
    assert buf3.closed
    for p in paths:
        Path(p).unlink(missing_ok=True)

    # 3. save_uploaded_image
    buf4 = io.BytesIO(b"\x89PNG\r\n\x1a\nfake")
    up4 = UploadFile(file=buf4, filename="pic.png")
    _, p4 = save_uploaded_image(up4, "test")
    assert buf4.closed
    Path(p4).unlink(missing_ok=True)


def test_worker_runner_hands_off_artifact_paths_without_read_bytes(tmp_path: Path, monkeypatch):
    """run_json_worker returns file_paths and transfers work_dir ownership without calling read_bytes."""
    worker_file = tmp_path / "dummy_stream_worker.py"
    worker_file.write_text(
        textwrap.dedent(
            """
            from pathlib import Path
            from app.workers.protocol import serve

            def handle(request, output_dir: Path):
                (output_dir / "out.bin").write_bytes(b"streaming-artifact-data")
                return {"artifacts": {"blob": "out.bin"}, "count": 1}

            raise SystemExit(serve(handle))
            """
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("PYTHONPATH", f"{tmp_path}:{Path(__file__).resolve().parents[1]}")
    sys.path.insert(0, str(tmp_path))
    try:
        with patch.object(
            Path, "read_bytes", side_effect=AssertionError("read_bytes must not be called")
        ):
            run = run_json_worker("dummy_stream_worker", {"version": 1}, timeout_sec=10)
        assert run.work_dir is not None
        assert run.work_dir.exists()
        assert "blob" in run.file_paths
        assert run.file_paths["blob"].exists()
        assert run.file_paths["blob"].read_bytes() == b"streaming-artifact-data"
        work_dir = run.work_dir
        run.cleanup()
        assert not work_dir.exists()
    finally:
        if str(tmp_path) in sys.path:
            sys.path.remove(str(tmp_path))
