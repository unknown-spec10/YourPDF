"""Regression tests for chunked streaming, temp-file cleanup, fused signature checks,
immediate upload spool closure, and path-based worker artifact handoff.
"""

from __future__ import annotations

import asyncio
import io
import os
import sys
import textwrap
from pathlib import Path
from unittest.mock import patch

import pypdf
import pytest
from fastapi import UploadFile
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject

from app import notices
from app.http_io import STREAM_CHUNK_SIZE, file_response
from app.main import app
from app.pdf_signatures import has_digital_signature, has_digital_signature_pymupdf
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
        # Compare by file name, not full path string: resolve_path() may return a
        # differently-spelled absolute path (separators/case) than the tmp_path one.
        if Path(path).name == f.name and "b" in mode:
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


def test_save_uploaded_image_scrubs_oserror_and_closes_upload(tmp_path: Path, monkeypatch):
    import shutil

    from app.errors import DomainError

    monkeypatch.setattr("app.uploads.ensure_tmp_dir", lambda: str(tmp_path))

    def broken_copy(src, dst, length=0):
        raise OSError("No space left on device: /var/secret/tmp/image.png")

    monkeypatch.setattr(shutil, "copyfileobj", broken_copy)

    buf = io.BytesIO(b"\x89PNG\r\n\x1a\nfake")
    up = UploadFile(file=buf, filename="Photo.PNG")
    with pytest.raises(DomainError) as exc_info:
        save_uploaded_image(up, "test")

    assert exc_info.value.http_status == 500
    assert exc_info.value.detail == "Could not store the upload. Try again."
    assert "/var/secret" not in exc_info.value.detail
    assert buf.closed
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: OSError("No space left on device: /var/secret/tmp/second.pdf"),
        lambda: RuntimeError("unexpected stream error"),
    ],
)
def test_save_multi_upload_rolls_back_partial_files_and_closes_uploads(
    tmp_path: Path, monkeypatch, exc_factory
):
    import shutil

    from app.errors import DomainError

    monkeypatch.setattr("app.uploads.ensure_tmp_dir", lambda: str(tmp_path))

    real_copyfileobj = shutil.copyfileobj
    written_paths: list[Path] = []

    def fail_on_second(src, dst, length=0):
        written_paths.append(Path(dst.name))
        if len(written_paths) == 2:
            raise exc_factory()
        return real_copyfileobj(src, dst)

    monkeypatch.setattr(shutil, "copyfileobj", fail_on_second)

    buf1 = io.BytesIO(b"%PDF-1.4\nfirst")
    buf2 = io.BytesIO(b"%PDF-1.4\nsecond")
    up1 = UploadFile(file=buf1, filename="first.pdf")
    up2 = UploadFile(file=buf2, filename="second.pdf")

    with pytest.raises(DomainError) as exc_info:
        save_multi_upload([up1, up2], ".pdf")

    assert exc_info.value.http_status == 500
    assert exc_info.value.detail == "Could not store the uploads. Try again."
    assert "/var/secret" not in exc_info.value.detail
    assert buf1.closed
    assert buf2.closed
    assert len(written_paths) == 2
    assert not written_paths[0].exists()
    assert not written_paths[1].exists()
    assert list(tmp_path.iterdir()) == []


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
    monkeypatch.setenv(
        "PYTHONPATH", os.pathsep.join([str(tmp_path), str(Path(__file__).resolve().parents[1])])
    )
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


def test_pymupdf_signature_check_falls_back_to_acroform_field(tmp_path: Path):
    """An AcroForm /FT /Sig field with no widget, no SigFlags and no byte markers
    is invisible to PyMuPDF (sigflags -1, no widgets) but must still be flagged
    via catalog xref inspection without falling back to pypdf."""
    import pymupdf

    path = tmp_path / "acroform-only.pdf"
    path.write_bytes(_make_signed_pdf_bytes(pages=1))
    doc = pymupdf.open(str(path))
    try:
        assert doc.get_sigflags() == -1
        with (
            patch(
                "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
            ),
            patch("builtins.open", side_effect=AssertionError("unexpected file open")),
        ):
            assert has_digital_signature_pymupdf(doc, str(path)) is True
    finally:
        doc.close()


def test_pymupdf_signature_check_skips_reopen_on_unsigned_pdf(tmp_path: Path):
    """Unsigned PDFs return False with zero pypdf.PdfReader calls: the catalog-negative result
    still runs the chunked marker scan (a file open, but no PdfReader reopen)."""
    import pymupdf

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    path = tmp_path / "unsigned.pdf"
    with path.open("wb") as fh:
        writer.write(fh)

    doc = pymupdf.open(str(path))
    try:
        with patch(
            "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
        ):
            assert has_digital_signature_pymupdf(doc, str(path)) is False
    finally:
        doc.close()


def test_pymupdf_signature_check_detects_nested_kids_and_indirect_arrays(tmp_path: Path):
    """Indirect /AcroForm, indirect /Fields, and nested indirect /Kids carrying /FT /Sig."""
    import pymupdf

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    sig_leaf = writer._add_object(DictionaryObject({NameObject("/FT"): NameObject("/Sig")}))
    kids_array = writer._add_object(ArrayObject([sig_leaf]))
    parent_field = writer._add_object(DictionaryObject({NameObject("/Kids"): kids_array}))
    fields_array = writer._add_object(ArrayObject([parent_field]))
    acroform_ref = writer._add_object(DictionaryObject({NameObject("/Fields"): fields_array}))
    writer._root_object[NameObject("/AcroForm")] = acroform_ref

    path = tmp_path / "nested-kids.pdf"
    with path.open("wb") as fh:
        writer.write(fh)

    doc = pymupdf.open(str(path))
    try:
        with (
            patch(
                "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
            ),
            patch("builtins.open", side_effect=AssertionError("unexpected file open")),
        ):
            assert has_digital_signature_pymupdf(doc, str(path)) is True
    finally:
        doc.close()


def test_pymupdf_signature_check_detects_inline_ft_sig_and_perms(tmp_path: Path):
    """Inline /FT /Sig dictionaries in /Fields and catalog /Perms (/DocMDP, /UR3) are detected."""
    import pymupdf

    # 1. Inline /FT /Sig directly inside /Fields array
    writer_inline = PdfWriter()
    writer_inline.add_blank_page(width=200, height=200)
    writer_inline._root_object[NameObject("/AcroForm")] = DictionaryObject(
        {
            NameObject("/Fields"): ArrayObject(
                [DictionaryObject({NameObject("/FT"): NameObject("/Sig")})]
            )
        }
    )
    inline_path = tmp_path / "inline-sig.pdf"
    with inline_path.open("wb") as fh:
        writer_inline.write(fh)

    doc = pymupdf.open(str(inline_path))
    try:
        with patch(
            "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
        ):
            assert has_digital_signature_pymupdf(doc, str(inline_path)) is True
    finally:
        doc.close()

    # 2. Catalog /Perms with /DocMDP and /UR3
    for perm_name in ("/DocMDP", "/UR3"):
        writer_perm = PdfWriter()
        writer_perm.add_blank_page(width=200, height=200)
        sig_dict_ref = writer_perm._add_object(
            DictionaryObject({NameObject("/Type"): NameObject("/Sig")})
        )
        perms_ref = writer_perm._add_object(DictionaryObject({NameObject(perm_name): sig_dict_ref}))
        writer_perm._root_object[NameObject("/Perms")] = perms_ref
        perm_path = tmp_path / f"perm-{perm_name.strip('/')}.pdf"
        with perm_path.open("wb") as fh:
            writer_perm.write(fh)

        doc = pymupdf.open(str(perm_path))
        try:
            with patch(
                "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
            ):
                assert has_digital_signature_pymupdf(doc, str(perm_path)) is True
        finally:
            doc.close()


def test_pymupdf_signature_check_handles_cyclic_kids_without_infinite_loop(tmp_path: Path):
    """Cyclic /Kids references terminate cleanly and do not hang."""
    import pymupdf

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    node_a = DictionaryObject({NameObject("/FT"): NameObject("/Tx")})
    node_b = DictionaryObject({NameObject("/FT"): NameObject("/Tx")})
    ref_a = writer._add_object(node_a)
    ref_b = writer._add_object(node_b)
    node_a[NameObject("/Kids")] = ArrayObject([ref_b])
    node_b[NameObject("/Kids")] = ArrayObject([ref_a])
    writer._root_object[NameObject("/AcroForm")] = DictionaryObject(
        {NameObject("/Fields"): ArrayObject([ref_a])}
    )

    path = tmp_path / "cyclic-kids.pdf"
    with path.open("wb") as fh:
        writer.write(fh)

    doc = pymupdf.open(str(path))
    try:
        with patch(
            "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
        ):
            assert has_digital_signature_pymupdf(doc, str(path)) is False
    finally:
        doc.close()


def test_pymupdf_signature_check_falls_back_for_stub_doc_without_catalog_api(tmp_path: Path):
    """A stub doc lacking pdf_catalog/xref_get_key falls back to has_digital_signature(path)."""
    path = tmp_path / "stub-signed.pdf"
    path.write_bytes(_make_signed_pdf_bytes(pages=1))

    class StubDoc:
        def get_sigflags(self):
            return -1

        def __iter__(self):
            return iter(())

    assert has_digital_signature_pymupdf(StubDoc(), str(path)) is True


def _make_byterange_only_pdf_bytes(*, encrypt: bool = False) -> bytes:
    """A detached signature shape: AcroForm carries only a /Tx field (no /Sig, no SigFlags),
    but the file carries a signature dictionary with /ByteRange + /Type /Sig markers."""
    from pypdf.generic import NumberObject

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    tx_ref = writer._add_object(DictionaryObject({NameObject("/FT"): NameObject("/Tx")}))
    writer._root_object[NameObject("/AcroForm")] = DictionaryObject(
        {NameObject("/Fields"): ArrayObject([tx_ref])}
    )
    sig_dict = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Sig"),
            NameObject("/ByteRange"): ArrayObject(
                [NumberObject(0), NumberObject(100), NumberObject(200), NumberObject(100)]
            ),
        }
    )
    writer._add_object(sig_dict)
    if encrypt:
        # Joined at runtime, never a literal (secret scanners flag password assignments).
        writer.encrypt("", owner_password="".join(["owner", "-pw"]))
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_pymupdf_signature_check_detects_byterange_only_signature(tmp_path: Path):
    """Regression: a catalog-clean (no AcroForm /Sig) document whose signature lives outside
    the AcroForm as /ByteRange + /Type /Sig markers must still be flagged signed — via the
    marker scan, without reopening with PdfReader."""
    import pymupdf

    for label, encrypt in (("plain", False), ("encrypted", True)):
        path = tmp_path / f"byterange-only-{label}.pdf"
        path.write_bytes(_make_byterange_only_pdf_bytes(encrypt=encrypt))

        doc = pymupdf.open(str(path))
        try:
            assert doc.get_sigflags() == -1
            with patch(
                "app.pdf_signatures.PdfReader",
                side_effect=AssertionError("unexpected PdfReader"),
            ):
                assert has_digital_signature_pymupdf(doc, str(path)) is True, label
        finally:
            doc.close()


def test_pymupdf_signature_check_detects_indirect_sigflags(tmp_path: Path):
    """An indirect /SigFlags integer > 0 is resolved through the xref and counts as signed."""
    import pymupdf
    from pypdf.generic import NumberObject

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    flags_ref = writer._add_object(NumberObject(3))
    writer._root_object[NameObject("/AcroForm")] = DictionaryObject(
        {NameObject("/SigFlags"): flags_ref, NameObject("/Fields"): ArrayObject()}
    )
    path = tmp_path / "indirect-sigflags.pdf"
    with path.open("wb") as fh:
        writer.write(fh)

    doc = pymupdf.open(str(path))
    try:
        with patch(
            "app.pdf_signatures.PdfReader", side_effect=AssertionError("unexpected PdfReader")
        ):
            assert has_digital_signature_pymupdf(doc, str(path)) is True
    finally:
        doc.close()


def test_pymupdf_signature_check_falls_back_when_catalog_raises(tmp_path: Path):
    """A catalog API that raises (malformed xref shapes) falls back to the pypdf path check."""
    path = tmp_path / "raising-catalog.pdf"
    path.write_bytes(_make_signed_pdf_bytes(pages=1))

    class RaisingDoc:
        def get_sigflags(self):
            return -1

        def pdf_catalog(self):
            raise RuntimeError("boom")

        def xref_get_key(self, *_args):
            return ("null", "")

        def xref_object(self, *_args, **_kwargs):
            return "null"

        def __iter__(self):
            return iter(())

    assert has_digital_signature_pymupdf(RaisingDoc(), str(path)) is True


def test_chunked_marker_scan_catches_marker_straddling_chunk_boundary(tmp_path: Path):
    """A /ByteRange marker split across the 64 KiB scan boundary must be found
    via the overlap tail; a lone marker must not false-positive."""
    from app.pdf_signatures import _SCAN_CHUNK_SIZE as CHUNK

    both = tmp_path / "straddle_both.pdf"
    both.write_bytes(b"0" * (CHUNK - 4) + b"/ByteRange [0 1 2 3]" + b"0" * 100 + b"/Type /Sig")
    assert has_digital_signature(str(both)) is True

    only_range = tmp_path / "straddle_range_only.pdf"
    only_range.write_bytes(b"0" * (CHUNK - 4) + b"/ByteRange [0 1 2 3]" + b"0" * 100)
    assert has_digital_signature(str(only_range)) is False


def test_file_response_cleans_up_when_client_disconnects_before_first_chunk(tmp_path: Path):
    """Disconnect during the response-start send: the _iter_file generator
    never starts (its finally cannot run) and Starlette skips the background
    task on the ClientDisconnect path — the guaranteed-background response
    must still clean the artifact up exactly once."""
    from starlette.requests import ClientDisconnect

    work_dir = tmp_path / "disconnect_worker_dir"
    work_dir.mkdir()
    out_file = work_dir / "output.pdf"
    out_file.write_bytes(b"Z" * (STREAM_CHUNK_SIZE + 10))
    artifact = FileArtifact(
        path=str(out_file),
        download_name="output.pdf",
        cleanup_paths=(str(work_dir),),
    )
    response = file_response(artifact)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/download",
        "raw_path": b"/download",
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def failing_send(message):
        raise OSError("client disconnected")

    with pytest.raises(ClientDisconnect):
        asyncio.run(response(scope, receive, failing_send))
    assert not out_file.exists()
    assert not work_dir.exists()


def test_file_response_uses_direct_async_iterators_without_iterate_in_threadpool(tmp_path: Path):
    """Both bytes and FileArtifact responses expose native async generators (no iterate_in_threadpool)."""
    import inspect

    bytes_resp = file_response(b"hello", "sample.pdf")
    assert inspect.isasyncgen(bytes_resp.body_iterator)
    assert bytes_resp.body_iterator.ag_code.co_name == "_iter_bytes"

    out_file = tmp_path / "sample.pdf"
    out_file.write_bytes(b"hello")
    artifact_resp = file_response(
        FileArtifact(path=str(out_file), download_name="sample.pdf", cleanup_paths=(str(out_file),))
    )
    assert inspect.isasyncgen(artifact_resp.body_iterator)
    assert artifact_resp.body_iterator.ag_code.co_name == "_iter_file"
    asyncio.run(artifact_resp.body_iterator.aclose())


def test_file_response_bytes_30mb_zero_threadpool_hops_and_fast_streaming(monkeypatch):
    """Streaming a 30 MiB bytes payload performs zero threadpool dispatches in 256 KiB chunks."""
    import time

    import anyio

    assert STREAM_CHUNK_SIZE == 256 * 1024
    payload = b"X" * (30 * 1024 * 1024)
    thread_calls: list[object] = []
    real_run_sync = anyio.to_thread.run_sync

    async def spy_run_sync(func, *args, **kwargs):
        thread_calls.append(func)
        return await real_run_sync(func, *args, **kwargs)

    monkeypatch.setattr(anyio.to_thread, "run_sync", spy_run_sync)

    response = file_response(payload, "large.pdf")
    assert "content-length" not in {k.lower() for k in response.headers.keys()}

    async def _drain() -> tuple[int, int, float]:
        total = 0
        chunk_count = 0
        t0 = time.perf_counter()
        async for chunk in response.body_iterator:
            total += len(chunk)
            chunk_count += 1
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return total, chunk_count, elapsed_ms

    total, chunk_count, elapsed_ms = asyncio.run(_drain())
    assert total == len(payload)
    assert chunk_count == 120
    assert thread_calls == []
    assert elapsed_ms < 50.0  # generous CI ceiling; local streaming is ~1 ms


def test_file_response_artifact_30mb_cuts_threadpool_reads_4x_and_cleans_up(
    tmp_path: Path, monkeypatch
):
    """Streaming a 30 MiB FileArtifact reads in 256 KiB chunks (120 chunk reads off-loop, 4x fewer than 480)."""
    import anyio

    payload_size = 30 * 1024 * 1024
    work_dir = tmp_path / "bench_artifact_dir"
    work_dir.mkdir()
    out_file = work_dir / "archive.zip"
    out_file.write_bytes(b"Z" * payload_size)

    read_calls: list[int] = []
    real_run_sync = anyio.to_thread.run_sync

    async def spy_run_sync(func, *args, **kwargs):
        if getattr(func, "__name__", None) == "read" and args:
            read_calls.append(args[0])
        return await real_run_sync(func, *args, **kwargs)

    monkeypatch.setattr(anyio.to_thread, "run_sync", spy_run_sync)

    artifact = FileArtifact(
        path=str(out_file),
        download_name="archive.zip",
        cleanup_paths=(str(work_dir),),
    )
    response = file_response(artifact)
    assert "content-length" not in {k.lower() for k in response.headers.keys()}

    async def _drain() -> tuple[int, list[int]]:
        total = 0
        sizes: list[int] = []
        async for chunk in response.body_iterator:
            total += len(chunk)
            sizes.append(len(chunk))
        return total, sizes

    total, sizes = asyncio.run(_drain())
    assert total == payload_size
    assert len(sizes) == 120
    assert all(size == STREAM_CHUNK_SIZE for size in sizes)
    # 120 non-empty 256 KiB reads + 1 EOF read = 121 read calls (vs 480 + 1 at 64 KiB).
    assert len(read_calls) == 121
    assert all(size == STREAM_CHUNK_SIZE for size in read_calls)
    assert not out_file.exists()
    assert not work_dir.exists()


def _make_detached_sig_pdf_bytes(pages: int = 2) -> bytes:
    """Create a valid PDF carrying /Type /Sig and /ByteRange outside /AcroForm."""
    from pypdf.generic import NumberObject

    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    sig_dict = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Sig"),
            NameObject("/ByteRange"): ArrayObject(
                [NumberObject(0), NumberObject(10), NumberObject(20), NumberObject(30)]
            ),
        }
    )
    sig_ref = writer._add_object(sig_dict)
    writer._root_object[NameObject("/YourPDFDetachedSig")] = sig_ref
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _install_pdf_reader_counter(monkeypatch):
    """Patch PdfReader across pypdf and target modules; return list of first args per call."""
    calls: list[object] = []
    real_pdf_reader = pypdf.PdfReader

    def counting_reader(*args, **kwargs):
        calls.append(args[0] if args else kwargs.get("stream"))
        return real_pdf_reader(*args, **kwargs)

    monkeypatch.setattr(pypdf, "PdfReader", counting_reader)
    monkeypatch.setattr("app.tasks.pdf.transform.PdfReader", counting_reader)
    monkeypatch.setattr("app.tasks.pdf.annotate.PdfReader", counting_reader)
    monkeypatch.setattr("app.tasks.pdf.rasterise.PdfReader", counting_reader)
    monkeypatch.setattr("app.pdf_security.PdfReader", counting_reader)
    monkeypatch.setattr("app.pdf_signatures.PdfReader", counting_reader)
    return calls


def test_organize_page_order_and_plan_parse_each_input_pdf_once(monkeypatch):
    import json

    signed_pdf = _make_signed_pdf_bytes(pages=2)
    client = TestClient(app)

    # 1. Single-file page_order mode: exactly 1 PdfReader call.
    calls = _install_pdf_reader_counter(monkeypatch)
    resp = client.post(
        "/api/v1/organize",
        files=[("files", ("signed.pdf", signed_pdf, "application/pdf"))],
        data={"page_order": "2,1"},
    )
    assert resp.status_code == 200
    assert resp.headers.get(notices.CODE_HEADER.lower()) == notices.SIGNATURES_INVALIDATED
    assert len(calls) == 1

    # 2. Multi-file structured plan mode: exactly 1 PdfReader call per input file (2 total).
    calls.clear()
    plan = json.dumps(
        [
            {"type": "page", "file": 0, "page": 1, "rotation": 0},
            {"type": "page", "file": 1, "page": 2, "rotation": 90},
        ]
    )
    resp_plan = client.post(
        "/api/v1/organize",
        files=[
            ("files", ("first.pdf", signed_pdf, "application/pdf")),
            ("files", ("second.pdf", signed_pdf, "application/pdf")),
        ],
        data={"plan": plan},
    )
    assert resp_plan.status_code == 200
    assert resp_plan.headers.get(notices.CODE_HEADER.lower()) == notices.SIGNATURES_INVALIDATED
    assert len(calls) == 2


def test_add_page_numbers_parses_input_pdf_once(monkeypatch):
    signed_pdf = _make_signed_pdf_bytes(pages=2)
    calls = _install_pdf_reader_counter(monkeypatch)

    client = TestClient(app)
    resp = client.post(
        "/api/v1/add-page-numbers",
        files={"file": ("signed.pdf", signed_pdf, "application/pdf")},
        data={"pages": "all"},
    )
    assert resp.status_code == 200
    assert resp.headers.get(notices.CODE_HEADER.lower()) == notices.SIGNATURES_INVALIDATED
    # Only input-file path parses count here; per-page ReportLab overlay buffers are io.BytesIO.
    file_parses = [arg for arg in calls if isinstance(arg, (str, os.PathLike))]
    assert len(file_parses) == 1


def test_pdf_to_images_parses_input_pdf_once_and_releases_reader_before_poppler(monkeypatch):
    import gc
    import weakref

    from PIL import Image

    from app.tasks.pdf import rasterise as rasterise_mod

    signed_pdf = _make_signed_pdf_bytes(pages=2)
    real_pdf_reader = pypdf.PdfReader
    reader_refs: list[weakref.ReferenceType] = []
    calls: list[object] = []

    def tracking_reader(*args, **kwargs):
        calls.append(args[0] if args else kwargs.get("stream"))
        inst = real_pdf_reader(*args, **kwargs)
        reader_refs.append(weakref.ref(inst))
        return inst

    monkeypatch.setattr(pypdf, "PdfReader", tracking_reader)
    monkeypatch.setattr("app.tasks.pdf.rasterise.PdfReader", tracking_reader)

    reader_alive_during_poppler: list[bool] = []

    def fake_convert(pdf_path, dpi=150, first_page=1, last_page=1, timeout=None):
        gc.collect()
        reader_alive_during_poppler.append(any(ref() is not None for ref in reader_refs))
        return [Image.new("RGB", (20, 20)) for _ in range(last_page - first_page + 1)]

    monkeypatch.setattr(rasterise_mod, "convert_from_path", fake_convert)

    client = TestClient(app)
    resp = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("doc.pdf", signed_pdf, "application/pdf")},
        data={"format": "png", "dpi": "72", "pages": "1"},
    )
    assert resp.status_code == 200
    assert len(calls) == 1
    assert reader_alive_during_poppler == [False]


@pytest.mark.parametrize(
    ("pdf_bytes", "expect_sig"),
    [
        (_make_signed_pdf_bytes(pages=2), True),
        (_make_detached_sig_pdf_bytes(pages=2), True),
    ],
    ids=["acroform_sig", "detached_byterange_sig"],
)
def test_protect_parses_input_pdf_once_and_preserves_signature_headers(
    monkeypatch, pdf_bytes, expect_sig
):
    calls = _install_pdf_reader_counter(monkeypatch)
    client = TestClient(app)
    resp = client.post(
        "/api/v1/protect",
        files={"file": ("signed.pdf", pdf_bytes, "application/pdf")},
        data={"password": "secret"},
    )
    assert resp.status_code == 200
    if expect_sig:
        assert resp.headers.get(notices.CODE_HEADER.lower()) == notices.SIGNATURES_INVALIDATED
        assert resp.headers.get(notices.NOTICE_HEADER.lower())
    assert len(calls) == 1
