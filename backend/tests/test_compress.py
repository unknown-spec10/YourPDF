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


def _image_pdf() -> bytes:
    """Small readable PDF containing one embedded JPEG image."""
    from PIL import Image
    from reportlab.lib.utils import ImageReader

    buffer = io.BytesIO()
    page = canvas.Canvas(buffer, pagesize=A4)
    img_buf = io.BytesIO()
    Image.new("RGB", (40, 40), color=(120, 180, 200)).save(img_buf, "JPEG", quality=90)
    img_buf.seek(0)
    page.drawImage(ImageReader(Image.open(img_buf)), 20, 20, width=100, height=100)
    page.save()
    return buffer.getvalue()


def test_already_optimized_result_returns_the_original(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "minimal.pdf"
    original = _image_pdf()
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
    original = _image_pdf()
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
        response.headers["x-job-notice"] == "This PDF is already optimized; original file returned."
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

    result = compress_pdf_task(str(source), "medium", original_filename="report.pdf", target_kb=30)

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

    result = compress_pdf_task(str(source), "medium", original_filename="report.pdf", target_kb=10)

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

    result = compress_pdf_task(str(source), "medium", original_filename="report.pdf", target_kb=10)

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

    def fake_attempt(
        file_path, output_dir, resolution, preset, timeout, outputs, force_reencode=False
    ):
        flags.append(force_reencode)
        output = tmp_path / f"attempt-{resolution}.pdf"
        size = sizes.get(resolution, 100_000)
        output.write_bytes(b"%PDF-1.4\n" + b"x" * size)
        return str(output), size

    monkeypatch.setattr(compress, "_target_attempt", fake_attempt)

    result = compress_pdf_task(str(source), "medium", original_filename="report.pdf", target_kb=60)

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


def _uncompressed_text_pdf(lines: int = 250) -> bytes:
    """Text-only PDF with an uncompressed content stream that pypdf lossless can shrink."""
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})}
    )
    body = "\n".join(
        f"BT /F1 10 Tf 36 {760 - (i % 60) * 12} Td (Repeated invoice row {i:04d} "
        f"for lossless stream compression verification) Tj ET"
        for i in range(lines)
    ).encode("ascii")
    stream = DecodedStreamObject()
    stream.set_data(body)
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _nested_form_image_pdf() -> bytes:
    """PDF whose only /Image XObject lives inside a nested /Form XObject."""
    from pypdf import PdfWriter
    from pypdf.generic import (
        ArrayObject,
        DecodedStreamObject,
        DictionaryObject,
        NameObject,
        NumberObject,
    )

    writer = PdfWriter()
    page = writer.add_blank_page(width=200, height=200)

    img = DecodedStreamObject()
    img.update(
        {
            NameObject("/Type"): NameObject("/XObject"),
            NameObject("/Subtype"): NameObject("/Image"),
            NameObject("/Width"): NumberObject(2),
            NameObject("/Height"): NumberObject(2),
            NameObject("/ColorSpace"): NameObject("/DeviceRGB"),
            NameObject("/BitsPerComponent"): NumberObject(8),
        }
    )
    img.set_data(b"\xff\x00\x00" * 4)
    img_ref = writer._add_object(img)

    form = DecodedStreamObject()
    form.update(
        {
            NameObject("/Type"): NameObject("/XObject"),
            NameObject("/Subtype"): NameObject("/Form"),
            NameObject("/BBox"): ArrayObject(
                [NumberObject(0), NumberObject(0), NumberObject(100), NumberObject(100)]
            ),
            NameObject("/Resources"): DictionaryObject(
                {NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): img_ref})}
            ),
        }
    )
    form.set_data(b"q 100 0 0 100 0 0 cm /Im1 Do Q")
    form_ref = writer._add_object(form)

    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/XObject"): DictionaryObject({NameObject("/Fm1"): form_ref})}
    )
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def test_zero_image_pdf_skips_ghostscript_in_preset_and_target_modes(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    gs_calls = 0

    def fail_if_called(cmd, timeout):
        nonlocal gs_calls
        gs_calls += 1
        raise AssertionError(f"Ghostscript should not be called for zero-image PDF: {cmd}")

    monkeypatch.setattr(compress, "run_tool", fail_if_called)

    # 1. Preset mode on an uncompressed text-only PDF shrinks losslessly without GS.
    compressible = _uncompressed_text_pdf(250)
    src1 = tmp_path / "compressible.pdf"
    src1.write_bytes(compressible)
    res1 = compress_pdf_task(str(src1), "medium", original_filename="report.pdf")
    assert gs_calls == 0
    assert res1.output_size < len(compressible)
    assert res1.already_optimized is False
    assert res1.returned_original is False
    assert res1.notice_code is None
    assert res1.strategy == "lossless_pypdf"
    assert not src1.exists()

    # From here on Ghostscript *should* run: when the lossless pass cannot shrink a
    # zero-image PDF, GS may still win (font subsetting/stream recompression), so the
    # task falls through instead of declaring the file already optimized. This fake
    # copies input to output, i.e. GS also makes no improvement.
    def fake_gs_copy(cmd, timeout):
        nonlocal gs_calls
        gs_calls += 1
        output = next(a.split("=", 1)[1] for a in cmd if a.startswith("-sOutputFile="))
        Path(output).write_bytes(Path(cmd[-1]).read_bytes())

    monkeypatch.setattr(compress, "run_tool", fake_gs_copy)

    # 2. Preset mode when lossless cannot shrink further falls through to GS, which
    #    also cannot shrink here, so the original returns + ALREADY_OPTIMIZED.
    already_small = res1.data
    src2 = tmp_path / "already_small.pdf"
    src2.write_bytes(already_small)
    res2 = compress_pdf_task(str(src2), "medium", original_filename="report.pdf")
    assert gs_calls >= 1
    assert res2.data == already_small
    assert res2.output_size == len(already_small)
    assert res2.already_optimized is True
    assert res2.returned_original is True
    assert res2.notice_code == "ALREADY_OPTIMIZED"

    # 3. Target-size mode on a >10 KB zero-image PDF reaches the target losslessly
    #    when it can (no GS), otherwise falls through to the ladder.
    dense = _uncompressed_text_pdf(400)
    assert len(dense) > 10 * 1024
    src3 = tmp_path / "dense_target.pdf"
    src3.write_bytes(dense)
    calls_before = gs_calls
    res3 = compress_pdf_task(str(src3), "medium", original_filename="report.pdf", target_kb=10)
    if res3.strategy == "lossless_pypdf":
        assert gs_calls == calls_before
    assert res3.output_size <= len(dense)
    assert res3.target_bytes == 10 * 1024
    assert res3.target_reached is True or res3.notice_code == "TARGET_NOT_REACHED"

    # 4. Target-size mode when lossless cannot beat original falls through to the
    #    ladder; ladder also cannot beat it here -> original + TARGET_NOT_REACHED.
    monkeypatch.setattr(compress, "_compress_lossless_pypdf", lambda _in, _out: len(dense) + 50)
    src4 = tmp_path / "dense_no_gain.pdf"
    src4.write_bytes(dense)
    calls_before = gs_calls
    res4 = compress_pdf_task(str(src4), "medium", original_filename="report.pdf", target_kb=10)
    assert gs_calls > calls_before
    assert res4.data == dense
    assert res4.returned_original is True
    assert res4.target_reached is False
    assert res4.notice_code == "TARGET_NOT_REACHED"
    assert res4.strategy == "no_improvement"

    # 5. Lossless shrinks but misses the target, and every GS rung is larger:
    #    the lossless bytes win (still honestly TARGET_NOT_REACHED).
    def fake_lossless_miss(_in, out):
        Path(out).write_bytes(b"x" * 15000)
        return 15000

    monkeypatch.setattr(compress, "_compress_lossless_pypdf", fake_lossless_miss)
    src5 = tmp_path / "dense_lossless_wins.pdf"
    src5.write_bytes(dense)
    res5 = compress_pdf_task(str(src5), "medium", original_filename="report.pdf", target_kb=10)
    assert res5.output_size == 15000
    assert len(res5.data) == 15000
    assert res5.strategy.startswith("lossless_pypdf")
    assert res5.target_reached is False
    assert res5.notice_code == "TARGET_NOT_REACHED"
    assert res5.returned_original is False


def test_nested_form_xobject_image_routes_to_ghostscript(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    pdf_bytes = _nested_form_image_pdf()
    source = tmp_path / "nested_form.pdf"
    source.write_bytes(pdf_bytes)

    profile = compress._require_readable_pdf(str(source))
    assert profile.has_images is True
    assert profile.total_image_bytes > 0

    calls: list[list[str]] = []

    def fake_run_tool(cmd, timeout):
        calls.append(cmd)
        output = next(part.split("=", 1)[1] for part in cmd if part.startswith("-sOutputFile="))
        Path(output).write_bytes(pdf_bytes)
        return None

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")
    monkeypatch.setattr(compress, "run_tool", fake_run_tool)

    compress_pdf_task(str(source), "medium", original_filename="nested.pdf")
    assert len(calls) == 1


def test_preflight_handles_cyclic_form_xobject_and_depth_limit(monkeypatch):
    import app.tasks.pdf.compress as compress

    # Self-referential /Form XObject cycle terminates cleanly without images.
    cyclic_form: dict[str, object] = {"/Subtype": "/Form"}
    cyclic_form["/Resources"] = {"/XObject": {"/Self": cyclic_form}}
    fake_reader_cycle = type(
        "FakeReader",
        (),
        {"pages": [{"/Resources": {"/XObject": {"/F0": cyclic_form}}}]},
    )()
    has_images, total_bytes = compress._inspect_pdf_images(fake_reader_cycle)
    assert has_images is False
    assert total_bytes == 0

    # Nesting deeper than _MAX_XOBJECT_DEPTH falls back safely to has_images=True.
    monkeypatch.setattr(compress, "_MAX_XOBJECT_DEPTH", 3)
    node: dict[str, object] = {"/Subtype": "/Form"}
    for _ in range(5):
        node = {"/Subtype": "/Form", "/Resources": {"/XObject": {"/Next": node}}}
    fake_reader_deep = type(
        "FakeReader",
        (),
        {"pages": [{"/Resources": {"/XObject": {"/Root": node}}}]},
    )()
    assert compress._inspect_pdf_images(fake_reader_deep) == (True, 0)

    # Unexpected traversal error falls back safely to has_images=True.
    class BrokenPage(dict):
        def get(self, key, default=None):
            raise RuntimeError("corrupt resource tree")

    broken_reader = type("BrokenReader", (), {"pages": [BrokenPage()]})()
    assert compress._inspect_pdf_images(broken_reader) == (True, 0)


def test_target_ladder_exits_early_on_post_reencode_plateau(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "plateau.pdf"
    original = _big_pdf(100_000)
    source.write_bytes(original)

    # Rung 1 (150) & Rung 2 (110) identical -> enables force_reencode.
    # Rung 3 (80, force_reencode=True) drops to 70_000.
    # Rung 4 (60, force_reencode=True) stays at 70_000 -> plateau detected, Rung 5 (45) skipped.
    sizes = {150: 90_000, 110: 90_000, 80: 70_000, 60: 70_000, 45: 70_000}
    seen: list[tuple[int, bool]] = []

    def fake_attempt(
        file_path, output_dir, resolution, preset, timeout, outputs, force_reencode=False
    ):
        seen.append((resolution, force_reencode))
        output = tmp_path / f"attempt-{resolution}.pdf"
        size = sizes[resolution]
        header = b"%PDF-1.4\n"
        output.write_bytes(header + b"x" * (size - len(header)))
        return str(output), size

    monkeypatch.setattr(compress, "_target_attempt", fake_attempt)

    result = compress_pdf_task(str(source), "medium", original_filename="report.pdf", target_kb=20)

    assert seen == [(150, False), (110, False), (80, True), (60, True)]
    assert result.target_reached is False
    assert result.notice_code == "TARGET_NOT_REACHED"
    assert result.output_size == 70_000


def test_zero_image_signed_pdf_preserves_signature_notice_precedence(
    client: TestClient, monkeypatch
):
    import app.tasks.pdf.compress as compress

    uncompressed = _uncompressed_text_pdf(200)
    monkeypatch.setattr(compress, "has_digital_signature_reader", lambda _r, _p=None: True)

    # When lossless shrinks the signed PDF, returned_original=False -> SIGNATURES_INVALIDATED wins.
    shrunk_resp = client.post(
        "/api/v1/compress",
        files={"file": ("signed.pdf", uncompressed, "application/pdf")},
        data={"quality": "medium"},
    )
    assert shrunk_resp.status_code == 200
    assert shrunk_resp.headers["x-job-code"] == "SIGNATURES_INVALIDATED"
    assert len(shrunk_resp.content) < len(uncompressed)

    # When lossless cannot shrink further, returned_original=True -> ALREADY_OPTIMIZED wins.
    already_resp = client.post(
        "/api/v1/compress",
        files={"file": ("signed.pdf", shrunk_resp.content, "application/pdf")},
        data={"quality": "medium"},
    )
    assert already_resp.status_code == 200
    assert already_resp.headers["x-job-code"] == "ALREADY_OPTIMIZED"
    assert already_resp.content == shrunk_resp.content
