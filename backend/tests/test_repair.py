"""Tests for staged PDF repair (/api/v1/repair) and CORRUPT_PDF error codes."""

from __future__ import annotations

import io
import os
import subprocess
from unittest.mock import patch

import pytest
from pypdf import PdfReader, PdfWriter

from app import notices
from app.errors import InvalidRequest
from app.limits import SourceBudgetExceeded
from app.storage import tmp_root
from app.tasks.pdf.repair.verify import ENCRYPTED_REPAIR_DETAIL, verify_repaired_pdf


def _make_pdf_bytes(pages: int = 1) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _corrupt_xref_pdf_bytes(pages: int = 2) -> bytes:
    """Create a PDF with a broken xref table and startxref offset (recoverable by pikepdf)."""
    raw = _make_pdf_bytes(pages=pages)
    xref_idx = raw.rfind(b"xref")
    assert xref_idx != -1
    # Truncate right after the objects, removing xref table and trailer completely.
    return raw[:xref_idx] + b"\n%%EOF\n"


def _encrypted_pdf_bytes(password: str = "s3cr3t") -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_repair_stage1_pikepdf_fixes_broken_xref(client):
    damaged = _corrupt_xref_pdf_bytes()
    response = client.post(
        "/api/v1/repair",
        files={"file": ("quarterly-report.pdf", damaged, "application/pdf")},
        data={"mode": "auto"},
    )

    assert response.status_code == 200
    assert "repaired_quarterly-report.pdf" in response.headers.get("content-disposition", "")
    assert notices.CODE_HEADER not in response.headers
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2


def test_repair_stage2_ghostscript_fallback_sets_deep_rebuild_notice(client):
    valid_pdf = _make_pdf_bytes(pages=1)
    with patch(
        "app.tasks.pdf.repair.task._run_repair_worker",
        side_effect=RuntimeError("simulated pikepdf structural failure"),
    ):
        response = client.post(
            "/api/v1/repair",
            files={"file": ("severe.pdf", valid_pdf, "application/pdf")},
            data={"mode": "auto"},
        )

    assert response.status_code == 200
    assert response.headers.get(notices.CODE_HEADER) == notices.REPAIR_DEEP_REBUILD
    assert response.headers.get(notices.NOTICE_HEADER)
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1


def test_repair_deep_mode_uses_ghostscript_and_sets_notice(client):
    from contextlib import contextmanager

    damaged = _corrupt_xref_pdf_bytes()
    worker_ops: list[str] = []

    @contextmanager
    def fake_worker_session(request):
        worker_ops.append(str(request.get("op")))
        yield object()

    with patch("app.tasks.pdf.repair.task._run_repair_worker", side_effect=fake_worker_session):
        response = client.post(
            "/api/v1/repair",
            files={"file": ("deep.pdf", damaged, "application/pdf")},
            data={"mode": "deep"},
        )

    # Deep mode only runs the encrypted pre-check in the worker, never stage-1 repair.
    assert worker_ops == ["check_encrypted"]
    assert response.status_code == 200
    assert response.headers.get(notices.CODE_HEADER) == notices.REPAIR_DEEP_REBUILD
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2


def test_repair_signed_pdf_emits_signature_invalidation_notice(client):
    valid_pdf = _make_pdf_bytes(pages=1)
    with patch("app.tasks.pdf.repair.task.has_digital_signature", return_value=True):
        stage1_res = client.post(
            "/api/v1/repair",
            files={"file": ("signed.pdf", valid_pdf, "application/pdf")},
            data={"mode": "auto"},
        )
        stage2_res = client.post(
            "/api/v1/repair",
            files={"file": ("signed.pdf", valid_pdf, "application/pdf")},
            data={"mode": "deep"},
        )

    assert stage1_res.status_code == 200
    assert stage1_res.headers.get(notices.CODE_HEADER) == notices.SIGNATURES_INVALIDATED
    assert stage2_res.status_code == 200
    assert (
        stage2_res.headers.get(notices.CODE_HEADER)
        == notices.REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED
    )


@pytest.mark.parametrize("mode", ["auto", "deep"])
def test_repair_encrypted_pdf_returns_422_encrypted_code(client, mode):
    response = client.post(
        "/api/v1/repair",
        files={"file": ("locked.pdf", _encrypted_pdf_bytes(), "application/pdf")},
        data={"mode": mode},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "ENCRYPTED_PDF"
    assert "password-protected" in body["detail"].lower()


def test_repair_unrecoverable_pdf_returns_422_without_leaking_stderr(client):
    unrecoverable = b"%PDF-1.7\n" + b"\xff\x00not a recoverable pdf body" * 20
    response = client.post(
        "/api/v1/repair",
        files={"file": ("broken.pdf", unrecoverable, "application/pdf")},
        data={"mode": "auto"},
    )

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "too damaged to repair" in detail.lower()
    assert "ghostscript" not in detail.lower()
    assert "pikepdf" not in detail.lower()
    assert "qpdf" not in detail.lower()
    assert "/tmp" not in detail


def test_repair_rejects_non_pdf_magic_with_400(client):
    response = client.post(
        "/api/v1/repair",
        files={"file": ("fake.pdf", b"not a pdf at all", "application/pdf")},
        data={"mode": "auto"},
    )

    assert response.status_code == 400


def test_repair_rejects_invalid_mode_with_400(client):
    response = client.post(
        "/api/v1/repair",
        files={"file": ("ok.pdf", _make_pdf_bytes(), "application/pdf")},
        data={"mode": "turbo"},
    )

    assert response.status_code == 400


@pytest.mark.parametrize("mode", ["auto", "deep"])
def test_repair_enforces_max_source_pages(client, mode):
    pdf_bytes = _make_pdf_bytes(pages=3)
    with (
        patch("app.limits.settings.max_source_pages", 2),
        patch("app.tasks.pdf.repair.task._repair_stage2_ghostscript") as mock_gs,
    ):
        response = client.post(
            "/api/v1/repair",
            files={"file": ("too-many.pdf", pdf_bytes, "application/pdf")},
            data={"mode": mode},
        )

    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "SOURCE_BUDGET_EXCEEDED"
    assert "page" in body["detail"].lower()
    mock_gs.assert_not_called()


@pytest.mark.parametrize("mode", ["auto", "deep"])
def test_repair_enforces_max_source_pages_on_damaged_xref_without_ghostscript(client, mode):
    damaged_oversized = _corrupt_xref_pdf_bytes(pages=3)
    with (
        patch("app.limits.settings.max_source_pages", 2),
        patch("app.tasks.pdf.repair.task._input_page_count", return_value=None),
        patch("app.tasks.pdf.repair.task._repair_stage2_ghostscript") as mock_gs,
    ):
        response = client.post(
            "/api/v1/repair",
            files={"file": ("damaged-too-many.pdf", damaged_oversized, "application/pdf")},
            data={"mode": mode},
        )

    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "SOURCE_BUDGET_EXCEEDED"
    assert "page" in body["detail"].lower()
    mock_gs.assert_not_called()


def test_repair_stage2_ghostscript_bounds_last_page_when_limit_enabled(tmp_path):
    from app.tasks.pdf.repair.task import _repair_stage2_ghostscript

    src = tmp_path / "in.pdf"
    out = tmp_path / "out.pdf"
    src.write_bytes(_make_pdf_bytes(pages=1))
    captured_cmds: list[list[str]] = []

    def fake_run_tool(cmd, *, timeout, check):
        captured_cmds.append(list(cmd))
        out.write_bytes(_make_pdf_bytes(pages=1))
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    with (
        patch("app.limits.settings.max_source_pages", 5),
        patch("app.tasks.pdf.repair.task._resolve_ghostscript_binary", return_value="gs"),
        patch("app.tasks.pdf.repair.task.run_tool", side_effect=fake_run_tool),
    ):
        assert _repair_stage2_ghostscript(str(src), str(out)) == 1
    assert "-dLastPage=6" in captured_cmds[-1]

    with (
        patch("app.limits.settings.max_source_pages", 0),
        patch("app.tasks.pdf.repair.task._resolve_ghostscript_binary", return_value="gs"),
        patch("app.tasks.pdf.repair.task.run_tool", side_effect=fake_run_tool),
    ):
        assert _repair_stage2_ghostscript(str(src), str(out)) == 1
    assert not any(arg.startswith("-dLastPage=") for arg in captured_cmds[-1])


def test_repair_cleans_up_temp_files_on_timeout(client):
    valid_pdf = _make_pdf_bytes(pages=1)
    before = set(os.listdir(tmp_root())) if os.path.exists(tmp_root()) else set()
    with patch(
        "app.tasks.pdf.repair.task.run_tool",
        side_effect=subprocess.TimeoutExpired(cmd=["gs"], timeout=1),
    ):
        response = client.post(
            "/api/v1/repair",
            files={"file": ("slow.pdf", valid_pdf, "application/pdf")},
            data={"mode": "deep"},
        )

    # Ghostscript timeouts map to 504, matching the LibreOffice timeout precedent.
    assert response.status_code == 504
    assert "timed out" in response.json()["detail"].lower()
    after = set(os.listdir(tmp_root())) if os.path.exists(tmp_root()) else set()
    leaked = [name for name in (after - before) if name.endswith(".pdf")]
    assert leaked == []


@pytest.mark.parametrize(
    ("endpoint", "extra_data"),
    [
        ("/api/v1/compress", {"quality": "medium"}),
        ("/api/v1/ocr", {"language": "eng"}),
        ("/api/v1/extract-text", {"export_txt": "false"}),
        ("/api/v1/pdf-info", {}),
    ],
)
def test_core_pdf_endpoints_return_422_corrupt_pdf_code(client, endpoint, extra_data):
    corrupt = b"%PDF-1.7\nnot really a pdf"
    response = client.post(
        endpoint,
        files={"file": ("corrupt.pdf", corrupt, "application/pdf")},
        data=extra_data,
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "CORRUPT_PDF"


def test_verify_repaired_pdf_rejects_missing_file(tmp_path):
    missing = tmp_path / "does-not-exist.pdf"
    with pytest.raises(ValueError, match="missing or empty"):
        verify_repaired_pdf(str(missing))


def test_verify_repaired_pdf_rejects_empty_file(tmp_path):
    empty = tmp_path / "empty.pdf"
    empty.write_bytes(b"")
    with pytest.raises(ValueError, match="missing or empty"):
        verify_repaired_pdf(str(empty))


def test_verify_repaired_pdf_rejects_encrypted_pdf(tmp_path):
    encrypted = tmp_path / "encrypted.pdf"
    encrypted.write_bytes(_encrypted_pdf_bytes())
    with pytest.raises(InvalidRequest) as exc_info:
        verify_repaired_pdf(str(encrypted))

    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "ENCRYPTED_PDF"
    assert exc_info.value.detail == ENCRYPTED_REPAIR_DETAIL


def test_verify_repaired_pdf_rejects_zero_page_pdf(tmp_path):
    zero_pages = tmp_path / "zero.pdf"
    zero_pages.write_bytes(_make_pdf_bytes(pages=0))
    with pytest.raises(ValueError, match="no readable pages"):
        verify_repaired_pdf(str(zero_pages))


def test_verify_repaired_pdf_enforces_max_pages(tmp_path):
    three_pages = tmp_path / "three.pdf"
    three_pages.write_bytes(_make_pdf_bytes(pages=3))

    with pytest.raises(SourceBudgetExceeded):
        verify_repaired_pdf(str(three_pages), max_pages=2)

    with (
        patch("app.limits.settings.max_source_pages", 2),
        pytest.raises(SourceBudgetExceeded),
    ):
        verify_repaired_pdf(str(three_pages))


def test_verify_repaired_pdf_accepts_valid_pdf(tmp_path):
    valid = tmp_path / "valid.pdf"
    valid.write_bytes(_make_pdf_bytes(pages=2))

    assert verify_repaired_pdf(str(valid)) == 2
    assert verify_repaired_pdf(str(valid), max_pages=2) == 2
