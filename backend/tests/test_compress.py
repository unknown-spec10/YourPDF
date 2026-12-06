from __future__ import annotations

import io
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from app import notices
from app.tasks.pdf.compress import CompressResult, compress_pdf_task


def _big_pdf(min_bytes: int = 100_000) -> bytes:
    """A readable PDF at least min_bytes long (noise images, so it is genuinely large)."""
    import os

    from PIL import Image
    from reportlab.lib.utils import ImageReader

    buffer = io.BytesIO()
    page = canvas.Canvas(buffer, pagesize=A4)
    for _ in range(max(1, min_bytes // 150_000 + 1)):
        img_buf = io.BytesIO()
        Image.frombytes("RGB", (300, 300), os.urandom(300 * 300 * 3)).save(
            img_buf, "JPEG", quality=95
        )
        img_buf.seek(0)
        page.drawImage(ImageReader(Image.open(img_buf)), 20, 20, width=400, height=400)
        page.showPage()
    page.save()
    return buffer.getvalue()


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

    def fake_task(path, quality, original_filename=None, target_kb=None):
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


def test_target_already_met_returns_original(tmp_path: Path):
    source = tmp_path / "small.pdf"
    original = _pdf()
    source.write_bytes(original)

    result = compress_pdf_task(
        str(source), "medium", original_filename="report.pdf", target_kb=10_000
    )

    assert result.data == original
    assert result.target_reached is True
    assert result.notice_code == "TARGET_ALREADY_MET"
    assert result.target_bytes == 10_000 * 1024


def test_target_ladder_returns_first_output_under_target(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "big.pdf"
    original = _big_pdf(100_000)
    source.write_bytes(original)
    sizes = {150: 90_000, 110: 45_000, 80: 20_000, 95: 25_000, 102: 35_000}
    seen: list[int] = []

    def fake_attempt(file_path, output_dir, resolution, preset, timeout, outputs, **kwargs):
        seen.append(resolution)
        output = tmp_path / f"attempt-{resolution}.pdf"
        output.write_bytes(b"%PDF-1.4\n" + b"x" * sizes[resolution])
        return str(output), sizes[resolution]

    monkeypatch.setattr(compress, "_target_attempt", fake_attempt)

    result = compress_pdf_task(
        str(source), "medium", original_filename="report.pdf", target_kb=30
    )

    assert result.target_reached is True
    assert result.output_size <= 30 * 1024
    assert "dpi=95" in (result.strategy or "")
    # Coarse ladder stops at the first hit, then two refinement attempts improve sharpness.
    assert seen == [150, 110, 80, 95, 102]
    assert not source.exists()


def test_target_unreachable_returns_smallest_effort(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "floor.pdf"
    original = _big_pdf(50_000)
    source.write_bytes(original)

    def fake_attempt(file_path, output_dir, resolution, preset, timeout, outputs, **kwargs):
        output = tmp_path / f"attempt-{resolution}.pdf"
        # Every attempt is smaller than the original but still above the 10 KB target.
        size = 40_000
        output.write_bytes(b"%PDF-1.4\n" + b"x" * size)
        return str(output), size

    monkeypatch.setattr(compress, "_target_attempt", fake_attempt)

    result = compress_pdf_task(
        str(source), "medium", original_filename="report.pdf", target_kb=10
    )

    assert result.target_reached is False
    assert result.notice_code == "TARGET_NOT_REACHED"
    assert result.output_size < len(original)


def test_target_never_returns_a_larger_file(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "grow.pdf"
    original = _big_pdf(50_000)
    source.write_bytes(original)

    def fake_attempt(file_path, output_dir, resolution, preset, timeout, outputs, **kwargs):
        output = tmp_path / f"attempt-{resolution}.pdf"
        size = len(original) + 10_000  # Ghostscript "grew" the file.
        output.write_bytes(b"%PDF-1.4\n" + b"x" * size)
        return str(output), size

    monkeypatch.setattr(compress, "_target_attempt", fake_attempt)

    result = compress_pdf_task(
        str(source), "medium", original_filename="report.pdf", target_kb=10
    )

    assert result.data == original
    assert result.output_size == len(original)
    assert result.target_reached is False
    assert result.notice_code == "TARGET_NOT_REACHED"


def test_identical_rungs_force_jpeg_reencode(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "identical.pdf"
    original = _big_pdf(100_000)
    source.write_bytes(original)
    sizes = {150: 90_000, 110: 90_000, 80: 50_000}
    flags: list[bool] = []

    def fake_attempt(file_path, output_dir, resolution, preset, timeout, outputs, force_reencode=False):
        flags.append(force_reencode)
        output = tmp_path / f"attempt-{resolution}.pdf"
        size = sizes.get(resolution, 100_000)
        output.write_bytes(b"%PDF-1.4\n" + b"x" * size)
        return str(output), size

    monkeypatch.setattr(compress, "_target_attempt", fake_attempt)

    result = compress_pdf_task(
        str(source), "medium", original_filename="report.pdf", target_kb=60
    )

    # First two rungs are identical, so every lower rung must force JPEG re-encoding.
    assert flags[:3] == [False, False, True]
    assert result.target_reached is True


def test_target_size_endpoint_validates_and_sets_headers(client: TestClient, monkeypatch):
    import app.routers.pdf as pdf_router

    original = _pdf()

    def fake_task(path, quality, original_filename=None, target_kb=None):
        return CompressResult(
            data=original,
            download_name="compressed_report.pdf",
            original_size=len(original),
            output_size=len(original) - 1,
            target_bytes=(target_kb or 0) * 1024,
            target_reached=True,
            strategy="target dpi=110, attempts=2",
        )

    monkeypatch.setattr(pdf_router, "compress_pdf_task", fake_task)

    bad = client.post(
        "/api/compress",
        files={"file": ("report.pdf", original, "application/pdf")},
        data={"target_kb": "5"},
    )
    assert bad.status_code == 400

    response = client.post(
        "/api/compress",
        files={"file": ("report.pdf", original, "application/pdf")},
        data={"target_kb": "200"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-target-bytes"] == str(200 * 1024)
    assert response.headers["x-target-reached"] == "true"
    assert response.headers["x-compressed-bytes"] == str(len(original) - 1)
    assert "dpi=110" in response.headers["x-compression-strategy"]
