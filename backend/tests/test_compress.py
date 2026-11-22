from __future__ import annotations

import io
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from app import notices
from app.tasks.pdf.compress import CompressResult, compress_pdf_task


def _pdf(text: str = "compress me") -> bytes:
    buffer = io.BytesIO()
    page = canvas.Canvas(buffer, pagesize=A4)
    page.drawString(72, 720, text)
    page.save()
    return buffer.getvalue()


def test_already_optimized_result_returns_the_original(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "minimal.pdf"
    original = _pdf()
    source.write_bytes(original)
    seen: dict[str, str] = {}

    def fake_run_tool(cmd, timeout):
        output = next(part.split("=", 1)[1] for part in cmd if part.startswith("-sOutputFile="))
        seen["output"] = output
        # Pretend Ghostscript made the file larger.
        Path(output).write_bytes(b"%PDF-1.4\n" + b"x" * (len(original) + 100))
        return None

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")
    monkeypatch.setattr(compress, "run_tool", fake_run_tool)

    result = compress_pdf_task(str(source), "medium", original_filename="report.pdf")

    assert isinstance(result, CompressResult)
    assert result.data == original
    assert len(result.data) <= len(original)
    assert result.already_optimized is True
    assert result.original_size == len(original)
    assert result.output_size == len(original)
    assert result.notice_code == "ALREADY_OPTIMIZED"
    assert notices.message_for(result.notice_code) == (
        "This PDF is already optimized; original file returned."
    )
    assert result.download_name == "compressed_report.pdf"
    assert seen["output"]
    assert not source.exists()


@pytest.mark.parametrize(("quality", "dpi"), [("low", "240"), ("medium", "100")])
def test_compress_uses_requested_image_dpi(tmp_path: Path, monkeypatch, quality, dpi):
    import app.tasks.pdf.compress as compress

    source = tmp_path / f"{quality}.pdf"
    original = _pdf()
    source.write_bytes(original)
    seen: list[str] = []

    def fake_run_tool(cmd, timeout):
        seen.extend(cmd)
        output = next(part.split("=", 1)[1] for part in cmd if part.startswith("-sOutputFile="))
        Path(output).write_bytes(original)
        return None

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")
    monkeypatch.setattr(compress, "run_tool", fake_run_tool)

    compress_pdf_task(str(source), quality, original_filename="report.pdf")

    assert f"-dColorImageResolution={dpi}" in seen
    assert f"-dGrayImageResolution={dpi}" in seen
    assert f"-dMonoImageResolution={dpi}" in seen


def test_compress_endpoint_sets_the_notice_header(client: TestClient, monkeypatch):
    import app.routers.pdf as pdf_router

    original = _pdf()

    def fake_task(path, quality, original_filename=None):
        return CompressResult(
            data=original,
            download_name="compressed_report.pdf",
            original_size=len(original),
            output_size=len(original),
            already_optimized=True,
            notice_code="ALREADY_OPTIMIZED",
        )

    monkeypatch.setattr(pdf_router, "compress_pdf_task", fake_task)

    response = client.post(
        "/api/compress",
        files={"file": ("report.pdf", original, "application/pdf")},
        data={"quality": "medium"},
    )

    assert response.status_code == 200, response.text
    assert response.content == original
    assert (
        response.headers["x-job-notice"]
        == "This PDF is already optimized; original file returned."
    )
    assert response.headers["x-job-code"] == "ALREADY_OPTIMIZED"
