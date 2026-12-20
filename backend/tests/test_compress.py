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

    def fake_task(path, quality, original_filename=None, target_kb=None, **kwargs):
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
        file_path, output_dir, resolution, preset, timeout, outputs, force_reencode=False, **kwargs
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

    def fake_task(path, quality, original_filename=None, target_kb=None, **kwargs):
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

    # 2. Preset mode on a compact zero-image PDF without un-subsetted fonts skips GS
    #    and returns the original + ALREADY_OPTIMIZED.
    already_small = res1.data
    src2 = tmp_path / "already_small.pdf"
    src2.write_bytes(already_small)
    res2 = compress_pdf_task(str(src2), "medium", original_filename="report.pdf")
    assert gs_calls == 0
    assert res2.data == already_small
    assert res2.output_size == len(already_small)
    assert res2.already_optimized is True
    assert res2.returned_original is True
    assert res2.notice_code == "ALREADY_OPTIMIZED"
    assert res2.strategy is None
    assert not src2.exists()

    # 3. Target-size mode on a >10 KB zero-image PDF reaches the target losslessly
    #    without calling GS.
    dense = _uncompressed_text_pdf(400)
    assert len(dense) > 10 * 1024
    src3 = tmp_path / "dense_target.pdf"
    src3.write_bytes(dense)
    res3 = compress_pdf_task(str(src3), "medium", original_filename="report.pdf", target_kb=10)
    assert gs_calls == 0
    assert res3.output_size <= len(dense)
    assert res3.target_bytes == 10 * 1024
    assert res3.target_reached is True or res3.notice_code == "TARGET_NOT_REACHED"
    assert not src3.exists()

    # 4. Target-size mode when lossless cannot beat original skips GS and returns
    #    the original + TARGET_NOT_REACHED.
    def fake_lossless_no_gain(_in, out):
        Path(out).write_bytes(b"x" * (len(dense) + 50))
        return len(dense) + 50

    monkeypatch.setattr(compress, "_compress_lossless_pypdf", fake_lossless_no_gain)
    src4 = tmp_path / "dense_no_gain.pdf"
    src4.write_bytes(dense)
    res4 = compress_pdf_task(str(src4), "medium", original_filename="report.pdf", target_kb=10)
    assert gs_calls == 0
    assert res4.data == dense
    assert res4.returned_original is True
    assert res4.already_optimized is True
    assert res4.target_reached is False
    assert res4.notice_code == "TARGET_NOT_REACHED"
    assert res4.strategy == "no_improvement"
    assert not src4.exists()

    # 5. Lossless shrinks but misses the target: skips GS and returns the lossless bytes
    #    with TARGET_NOT_REACHED.
    def fake_lossless_miss(_in, out):
        Path(out).write_bytes(b"x" * 15000)
        return 15000

    monkeypatch.setattr(compress, "_compress_lossless_pypdf", fake_lossless_miss)
    src5 = tmp_path / "dense_lossless_wins.pdf"
    src5.write_bytes(dense)
    res5 = compress_pdf_task(str(src5), "medium", original_filename="report.pdf", target_kb=10)
    assert gs_calls == 0
    assert res5.output_size == 15000
    assert len(res5.data) == 15000
    assert res5.strategy == "lossless_pypdf bytes=15000"
    assert res5.target_reached is False
    assert res5.notice_code == "TARGET_NOT_REACHED"
    assert res5.returned_original is False
    assert not src5.exists()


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

    # Self-referential /Form XObject cycle terminates cleanly without images or fonts.
    cyclic_form: dict[str, object] = {"/Subtype": "/Form"}
    cyclic_form["/Resources"] = {"/XObject": {"/Self": cyclic_form}}
    fake_reader_cycle = type(
        "FakeReader",
        (),
        {"pages": [{"/Resources": {"/XObject": {"/F0": cyclic_form}}}]},
    )()
    has_images, total_bytes, has_unsubsetted_fonts = compress._inspect_pdf_resources(
        fake_reader_cycle
    )
    assert has_images is False
    assert total_bytes == 0
    assert has_unsubsetted_fonts is False

    # Nesting deeper than _MAX_XOBJECT_DEPTH falls back safely to (True, 0, True).
    monkeypatch.setattr(compress, "_MAX_XOBJECT_DEPTH", 3)
    node: dict[str, object] = {"/Subtype": "/Form"}
    for _ in range(5):
        node = {"/Subtype": "/Form", "/Resources": {"/XObject": {"/Next": node}}}
    fake_reader_deep = type(
        "FakeReader",
        (),
        {"pages": [{"/Resources": {"/XObject": {"/Root": node}}}]},
    )()
    assert compress._inspect_pdf_resources(fake_reader_deep) == (True, 0, True)

    # Unexpected traversal error falls back safely to (True, 0, True).
    class BrokenPage(dict):
        def get(self, key, default=None):
            raise RuntimeError("corrupt resource tree")

    broken_reader = type("BrokenReader", (), {"pages": [BrokenPage()]})()
    assert compress._inspect_pdf_resources(broken_reader) == (True, 0, True)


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
        file_path, output_dir, resolution, preset, timeout, outputs, force_reencode=False, **kwargs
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


def _embedded_font_pdf(
    base_font: str,
    *,
    stream_key: str = "/FontFile2",
    type0: bool = False,
    in_form_xobject: bool = False,
    payload_bytes: int = 12_000,
) -> bytes:
    """Zero-image PDF with an embedded font stream for font-subsetting preflight tests."""
    from pypdf import PdfWriter
    from pypdf.generic import (
        ArrayObject,
        DecodedStreamObject,
        DictionaryObject,
        NameObject,
        NumberObject,
    )

    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)

    font_stream = DecodedStreamObject()
    font_stream.set_data(b"\x00\x01\x02\x03" * (payload_bytes // 4))
    font_stream_ref = writer._add_object(font_stream)

    descriptor = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/FontDescriptor"),
            NameObject("/FontName"): NameObject(base_font),
            NameObject(stream_key): font_stream_ref,
        }
    )
    descriptor_ref = writer._add_object(descriptor)

    if type0:
        cid_font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/CIDFontType2"),
                NameObject("/BaseFont"): NameObject(base_font),
                NameObject("/FontDescriptor"): descriptor_ref,
            }
        )
        cid_font_ref = writer._add_object(cid_font)
        font_dict = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type0"),
                NameObject("/BaseFont"): NameObject(base_font),
                NameObject("/DescendantFonts"): ArrayObject([cid_font_ref]),
            }
        )
    else:
        font_dict = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/TrueType"),
                NameObject("/BaseFont"): NameObject(base_font),
                NameObject("/FontDescriptor"): descriptor_ref,
            }
        )
    font_ref = writer._add_object(font_dict)

    if in_form_xobject:
        form = DecodedStreamObject()
        form.update(
            {
                NameObject("/Type"): NameObject("/XObject"),
                NameObject("/Subtype"): NameObject("/Form"),
                NameObject("/BBox"): ArrayObject(
                    [NumberObject(0), NumberObject(0), NumberObject(100), NumberObject(100)]
                ),
                NameObject("/Resources"): DictionaryObject(
                    {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
                ),
            }
        )
        form.set_data(b"BT /F1 12 Tf (Hello) Tj ET")
        form_ref = writer._add_object(form)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/XObject"): DictionaryObject({NameObject("/Fm1"): form_ref})}
        )
    else:
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
        )

    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def test_font_inspection_detects_unsubsetted_embedded_fonts(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    # Standard non-embedded font -> False
    std_path = tmp_path / "std.pdf"
    std_path.write_bytes(_uncompressed_text_pdf(10))
    assert compress._require_readable_pdf(str(std_path)).has_unsubsetted_fonts is False

    # Subsetted embedded font (6 uppercase letters + '+') -> False
    subset_path = tmp_path / "subset.pdf"
    subset_path.write_bytes(_embedded_font_pdf("/ABCDEF+DejaVuSans"))
    assert compress._require_readable_pdf(str(subset_path)).has_unsubsetted_fonts is False

    # Un-subsetted embedded font across /FontFile, /FontFile2, /FontFile3 -> True
    for idx, key in enumerate(("/FontFile", "/FontFile2", "/FontFile3")):
        unsub_path = tmp_path / f"unsub_{idx}.pdf"
        unsub_path.write_bytes(_embedded_font_pdf("/DejaVuSans", stream_key=key))
        assert compress._require_readable_pdf(str(unsub_path)).has_unsubsetted_fonts is True

    # Type0 /DescendantFonts: subsetted -> False, un-subsetted -> True
    t0_sub = tmp_path / "t0_sub.pdf"
    t0_sub.write_bytes(_embedded_font_pdf("/XYZABC+NotoSans", type0=True))
    assert compress._require_readable_pdf(str(t0_sub)).has_unsubsetted_fonts is False

    t0_unsub = tmp_path / "t0_unsub.pdf"
    t0_unsub.write_bytes(_embedded_font_pdf("/NotoSans", type0=True))
    assert compress._require_readable_pdf(str(t0_unsub)).has_unsubsetted_fonts is True

    # Nested /Form XObject with un-subsetted embedded font -> True
    form_unsub = tmp_path / "form_unsub.pdf"
    form_unsub.write_bytes(_embedded_font_pdf("/LiberationSans", in_form_xobject=True))
    assert compress._require_readable_pdf(str(form_unsub)).has_unsubsetted_fonts is True

    # Cyclic /Form XObject terminates cleanly -> (False, 0, False)
    cyclic_form: dict[str, object] = {"/Subtype": "/Form"}
    cyclic_form["/Resources"] = {"/XObject": {"/Self": cyclic_form}}
    fake_reader_cycle = type(
        "FakeReader", (), {"pages": [{"/Resources": {"/XObject": {"/F0": cyclic_form}}}]}
    )()
    assert compress._inspect_pdf_resources(fake_reader_cycle) == (False, 0, False)

    # Exceeding _MAX_XOBJECT_DEPTH falls back safely to (True, 0, True)
    monkeypatch.setattr(compress, "_MAX_XOBJECT_DEPTH", 3)
    node: dict[str, object] = {"/Subtype": "/Form"}
    for _ in range(5):
        node = {"/Subtype": "/Form", "/Resources": {"/XObject": {"/Next": node}}}
    fake_reader_deep = type(
        "FakeReader", (), {"pages": [{"/Resources": {"/XObject": {"/Root": node}}}]}
    )()
    assert compress._inspect_pdf_resources(fake_reader_deep) == (True, 0, True)

    # Unexpected traversal error falls back safely to (True, 0, True)
    class BrokenPage(dict):
        def get(self, key, default=None):
            raise RuntimeError("corrupt font tree")

    broken_reader = type("BrokenReader", (), {"pages": [BrokenPage()]})()
    assert compress._inspect_pdf_resources(broken_reader) == (True, 0, True)


def test_inspect_pdf_resources_single_pass_images_fonts_and_form_inheritance(monkeypatch):
    import app.tasks.pdf.compress as compress

    unsubsetted_font = {
        "/BaseFont": "/DejaVuSans",
        "/FontDescriptor": {"/FontName": "/DejaVuSans", "/FontFile2": b"font-bytes"},
    }
    second_font = {
        "/BaseFont": "/LiberationSans",
        "/FontDescriptor": {"/FontName": "/LiberationSans", "/FontFile2": b"more-font-bytes"},
    }
    img1 = {"/Subtype": "/Image", "/Length": 1200}
    img2 = {"/Subtype": "/Image", "/Length": 800}

    # Form without /Resources inherits the enclosing page /Resources at depth + 1;
    # visited_xobjects prevents re-entering the form or double-counting img1.
    inheriting_form: dict[str, object] = {"/Subtype": "/Form"}
    nested_form = {
        "/Subtype": "/Form",
        "/Resources": {
            "/Font": {"/F2": second_font},
            "/XObject": {"/Im2": img2},
        },
    }
    page1 = {
        "/Resources": {
            "/Font": {"/F1": unsubsetted_font},
            "/XObject": {
                "/FormInherit": inheriting_form,
                "/Im1": img1,
                "/FormNested": nested_form,
            },
        }
    }
    page2 = {
        "/Resources": {
            "/Font": {"/F3": second_font},
            "/XObject": {"/Im3": {"/Subtype": "/Image", "/Length": 500}},
        }
    }

    font_calls = 0
    real_inspect_font = compress._inspect_font_for_unsubsetted

    def counting_inspect_font(font_ref, visited_fonts, parent_base_font=None):
        nonlocal font_calls
        font_calls += 1
        return real_inspect_font(font_ref, visited_fonts, parent_base_font=parent_base_font)

    monkeypatch.setattr(compress, "_inspect_font_for_unsubsetted", counting_inspect_font)

    reader = type("FakeReader", (), {"pages": [page1, page2]})()
    assert compress._inspect_pdf_resources(reader) == (True, 2500, True)
    # Once page1's /F1 is detected as un-subsetted, subsequent font checks are skipped
    # while image byte counting still finishes across nested forms and page 2.
    assert font_calls == 1

    # Malformed /Font entry falls back to has_unsubsetted_fonts=True without forcing
    # has_images=True, and still accurately counts images when present.
    class BrokenFontMap(dict):
        def values(self):
            raise RuntimeError("corrupt font dict")

    reader_broken_font_no_img = type(
        "FakeReader",
        (),
        {"pages": [{"/Resources": {"/Font": BrokenFontMap()}}]},
    )()
    assert compress._inspect_pdf_resources(reader_broken_font_no_img) == (False, 0, True)

    reader_broken_font_with_img = type(
        "FakeReader",
        (),
        {
            "pages": [
                {
                    "/Resources": {
                        "/Font": BrokenFontMap(),
                        "/XObject": {"/Im1": {"/Subtype": "/Image", "/Length": 420}},
                    }
                }
            ]
        },
    )()
    assert compress._inspect_pdf_resources(reader_broken_font_with_img) == (True, 420, True)


def test_unsubsetted_font_and_lossless_failure_fall_back_to_gs(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    gs_cmds: list[list[str]] = []

    def fake_gs_copy(cmd, timeout):
        gs_cmds.append(cmd)
        output = next(a.split("=", 1)[1] for a in cmd if a.startswith("-sOutputFile="))
        Path(output).write_bytes(Path(cmd[-1]).read_bytes())

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")
    monkeypatch.setattr(compress, "run_tool", fake_gs_copy)

    # 1. Zero-image PDF with un-subsetted embedded font: preset mode falls back to the single
    #    preset GS pass when lossless cannot shrink; target-size mode runs the full GS ladder
    #    starting at 150 DPI (no single-pass restriction: a misclassified "zero-image" PDF with
    #    an inline image must still be able to reach the target on lower rungs).
    unsub_bytes = _embedded_font_pdf("/DejaVuSans", payload_bytes=16_000)
    monkeypatch.setattr(
        compress,
        "_compress_lossless_pypdf",
        lambda _in, out: Path(out).write_bytes(unsub_bytes) or len(unsub_bytes),
    )

    src_preset = tmp_path / "unsub_preset.pdf"
    src_preset.write_bytes(unsub_bytes)
    gs_cmds.clear()
    res_preset = compress_pdf_task(str(src_preset), "medium", original_filename="font.pdf")
    assert len(gs_cmds) == 1
    assert res_preset.already_optimized is True
    assert res_preset.returned_original is True
    assert res_preset.notice_code == "ALREADY_OPTIMIZED"
    assert not src_preset.exists()

    src_target = tmp_path / "unsub_target.pdf"
    src_target.write_bytes(unsub_bytes)
    gs_cmds.clear()
    res_target = compress_pdf_task(
        str(src_target), "medium", original_filename="font.pdf", target_kb=10
    )
    assert len(gs_cmds) > 1
    assert "-dColorImageResolution=150" in gs_cmds[0]
    assert res_target.target_reached is False
    assert res_target.notice_code == "TARGET_NOT_REACHED"
    assert res_target.returned_original is True
    assert not src_target.exists()

    # 2. Zero-image PDF when _compress_lossless_pypdf returns None: preset falls back to its
    #    single GS pass; target-size mode runs the full ladder.
    dense_bytes = _uncompressed_text_pdf(400)
    monkeypatch.setattr(compress, "_compress_lossless_pypdf", lambda _in, _out: None)

    src_fail_preset = tmp_path / "fail_preset.pdf"
    src_fail_preset.write_bytes(dense_bytes)
    gs_cmds.clear()
    res_fail_preset = compress_pdf_task(
        str(src_fail_preset), "medium", original_filename="dense.pdf"
    )
    assert len(gs_cmds) == 1
    assert res_fail_preset.already_optimized is True
    assert res_fail_preset.notice_code == "ALREADY_OPTIMIZED"
    assert not src_fail_preset.exists()

    src_fail_target = tmp_path / "fail_target.pdf"
    src_fail_target.write_bytes(dense_bytes)
    gs_cmds.clear()
    res_fail_target = compress_pdf_task(
        str(src_fail_target), "medium", original_filename="dense.pdf", target_kb=10
    )
    assert len(gs_cmds) > 1
    assert "-dColorImageResolution=150" in gs_cmds[0]
    assert res_fail_target.target_reached is False
    assert res_fail_target.notice_code == "TARGET_NOT_REACHED"
    assert not src_fail_target.exists()


def test_grayscale_passes_gs_flags_and_produces_devicegray_pdf(client: TestClient, monkeypatch):
    from pypdf import PdfReader

    import app.tasks.pdf.compress as compress

    original = _image_pdf()
    seen_cmds: list[list[str]] = []
    real_run_tool = compress.run_tool

    def spy_run_tool(cmd, *, timeout):
        seen_cmds.append(list(cmd))
        return real_run_tool(cmd, timeout=timeout)

    monkeypatch.setattr(compress, "run_tool", spy_run_tool)

    response = client.post(
        "/api/v1/compress",
        files={"file": ("scan.pdf", original, "application/pdf")},
        data={"quality": "medium", "grayscale": "true"},
    )

    assert response.status_code == 200, response.text
    assert len(seen_cmds) == 1
    cmd = seen_cmds[0]
    assert "-sColorConversionStrategy=Gray" in cmd
    assert "-dProcessColorModel=/DeviceGray" in cmd
    assert "-dPassThroughJPEGImages=false" in cmd
    assert "-dFastWebView=true" not in cmd

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    xobjects = reader.pages[0]["/Resources"]["/XObject"].get_object()
    color_spaces = [
        str(xobj.get_object().get("/ColorSpace"))
        for xobj in xobjects.values()
        if str(xobj.get_object().get("/Subtype")) == "/Image"
    ]
    assert color_spaces
    assert all(cs == "/DeviceGray" for cs in color_spaces)


def test_linearize_passes_fast_web_view_flag_and_produces_linearized_pdf(
    client: TestClient, monkeypatch
):
    import app.tasks.pdf.compress as compress

    original = _pdf("Linearize this document for Fast Web View")
    seen_cmds: list[list[str]] = []
    real_run_tool = compress.run_tool

    def spy_run_tool(cmd, *, timeout):
        seen_cmds.append(list(cmd))
        return real_run_tool(cmd, timeout=timeout)

    monkeypatch.setattr(compress, "run_tool", spy_run_tool)

    response = client.post(
        "/api/v1/compress",
        files={"file": ("report.pdf", original, "application/pdf")},
        data={"quality": "medium", "linearize": "true"},
    )

    assert response.status_code == 200, response.text
    assert len(seen_cmds) == 1
    cmd = seen_cmds[0]
    assert "-dFastWebView=true" in cmd
    assert "-sColorConversionStrategy=Gray" not in cmd
    assert b"/Linearized" in response.content[:1024]


@pytest.mark.parametrize(
    ("grayscale", "linearize"),
    [(True, False), (False, True), (True, True)],
)
def test_transform_flags_bypass_short_circuits_in_preset_and_target_modes(
    tmp_path: Path, monkeypatch, grayscale: bool, linearize: bool
):
    import app.tasks.pdf.compress as compress

    def fail_lossless(_in, _out):
        raise AssertionError("_compress_lossless_pypdf must be bypassed when transforms are set")

    monkeypatch.setattr(compress, "_compress_lossless_pypdf", fail_lossless)
    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")

    seen_cmds: list[list[str]] = []
    transformed_marker = b"%PDF-1.4\n%transformed\n"

    def fake_gs_larger(cmd, timeout):
        seen_cmds.append(list(cmd))
        output = next(a.split("=", 1)[1] for a in cmd if a.startswith("-sOutputFile="))
        # Deliberately larger than the input to prove already_optimized fallback is bypassed.
        Path(output).write_bytes(transformed_marker + b"0" * (len(text_pdf) + 256))

    monkeypatch.setattr(compress, "run_tool", fake_gs_larger)

    text_pdf = _pdf("compact text-only pdf")

    # 1. Preset mode on a text-only PDF: skips lossless and keeps larger transformed output.
    src_preset = tmp_path / "preset_text.pdf"
    src_preset.write_bytes(text_pdf)
    seen_cmds.clear()
    res_preset = compress_pdf_task(
        str(src_preset),
        "medium",
        original_filename="text.pdf",
        grayscale=grayscale,
        linearize=linearize,
    )
    assert len(seen_cmds) == 1
    assert res_preset.data.startswith(transformed_marker)
    assert res_preset.data != text_pdf
    assert res_preset.returned_original is False
    assert res_preset.already_optimized is False
    assert res_preset.notice_code is None
    if grayscale:
        assert "-sColorConversionStrategy=Gray" in seen_cmds[0]
        assert "-dProcessColorModel=/DeviceGray" in seen_cmds[0]
        assert "-dPassThroughJPEGImages=false" in seen_cmds[0]
    if linearize:
        assert "-dFastWebView=true" in seen_cmds[0]

    # 2. Target-size mode when already below target: skips original_size <= target_bytes early
    #    return and returns transformed bytes.
    src_target_small = tmp_path / "target_small.pdf"
    src_target_small.write_bytes(text_pdf)
    seen_cmds.clear()
    res_target_small = compress_pdf_task(
        str(src_target_small),
        "medium",
        original_filename="text.pdf",
        target_kb=10_000,
        grayscale=grayscale,
        linearize=linearize,
    )
    assert len(seen_cmds) == 1
    assert res_target_small.data.startswith(transformed_marker)
    assert res_target_small.data != text_pdf
    assert res_target_small.returned_original is False
    assert res_target_small.already_optimized is False
    assert res_target_small.target_reached is True
    assert res_target_small.notice_code is None

    # 3. Target-size mode when transformed output misses target AND is larger than original:
    #    still keeps the transformed output instead of reverting to original bytes.
    def fake_gs_miss(cmd, timeout):
        seen_cmds.append(list(cmd))
        output = next(a.split("=", 1)[1] for a in cmd if a.startswith("-sOutputFile="))
        Path(output).write_bytes(transformed_marker + b"1" * (20 * 1024))

    monkeypatch.setattr(compress, "run_tool", fake_gs_miss)
    src_target_miss = tmp_path / "target_miss.pdf"
    src_target_miss.write_bytes(text_pdf)
    seen_cmds.clear()
    res_target_miss = compress_pdf_task(
        str(src_target_miss),
        "medium",
        original_filename="text.pdf",
        target_kb=10,
        grayscale=grayscale,
        linearize=linearize,
    )
    assert len(seen_cmds) >= 1
    assert res_target_miss.data.startswith(transformed_marker)
    assert res_target_miss.data != text_pdf
    assert res_target_miss.returned_original is False
    assert res_target_miss.already_optimized is False
    assert res_target_miss.target_reached is False
    assert res_target_miss.notice_code == "TARGET_NOT_REACHED"


@pytest.mark.parametrize("flag_name", ["grayscale", "linearize"])
def test_signed_pdf_with_transform_flag_emits_signature_invalidation_header(
    client: TestClient, monkeypatch, flag_name: str
):
    import app.tasks.pdf.compress as compress

    original = _pdf("signed document")
    monkeypatch.setattr(compress, "has_digital_signature_reader", lambda _r, _p=None: True)
    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")

    def fake_gs_larger(cmd, timeout):
        output = next(a.split("=", 1)[1] for a in cmd if a.startswith("-sOutputFile="))
        Path(output).write_bytes(b"%PDF-1.4\n%rewritten\n" + b"x" * (len(original) + 128))

    monkeypatch.setattr(compress, "run_tool", fake_gs_larger)

    response = client.post(
        "/api/v1/compress",
        files={"file": ("signed.pdf", original, "application/pdf")},
        data={"quality": "medium", flag_name: "true"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-job-code"] == "SIGNATURES_INVALIDATED"
    assert response.content != original


def test_default_compress_omits_transform_flags(client: TestClient, monkeypatch):
    import app.tasks.pdf.compress as compress

    original = _image_pdf()
    seen_cmds: list[list[str]] = []

    def fake_run_tool(cmd, timeout):
        seen_cmds.append(list(cmd))
        output = next(a.split("=", 1)[1] for a in cmd if a.startswith("-sOutputFile="))
        Path(output).write_bytes(original)

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")
    monkeypatch.setattr(compress, "run_tool", fake_run_tool)

    response = client.post(
        "/api/v1/compress",
        files={"file": ("photo.pdf", original, "application/pdf")},
        data={"quality": "medium"},
    )

    assert response.status_code == 200, response.text
    assert len(seen_cmds) == 1
    cmd = seen_cmds[0]
    assert "-sColorConversionStrategy=Gray" not in cmd
    assert "-dProcessColorModel=/DeviceGray" not in cmd
    assert "-dPassThroughJPEGImages=false" not in cmd
    assert "-dFastWebView=true" not in cmd
    assert response.headers["x-job-code"] == "ALREADY_OPTIMIZED"
    assert response.content == original


def test_ghostscript_commands_pass_dsafer_in_preset_and_target_modes(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")

    # 1. Target-size command builder (_gs_command) includes -dSAFER before -sDEVICE=pdfwrite.
    cmd = compress._gs_command("in.pdf", "out.pdf", 110, "/ebook", grayscale=True)
    assert "-dSAFER" in cmd
    assert cmd.index("-dSAFER") < cmd.index("-sDEVICE=pdfwrite")

    # 2. Both preset mode and target-size mode invocations through compress_pdf_task pass -dSAFER.
    original = _image_pdf()
    seen_cmds: list[list[str]] = []

    def fake_run_tool(argv, timeout):
        seen_cmds.append(list(argv))
        output = next(part.split("=", 1)[1] for part in argv if part.startswith("-sOutputFile="))
        Path(output).write_bytes(original)

    monkeypatch.setattr(compress, "run_tool", fake_run_tool)

    preset_src = tmp_path / "preset.pdf"
    preset_src.write_bytes(original)
    compress_pdf_task(str(preset_src), "medium", original_filename="preset.pdf")
    assert len(seen_cmds) == 1
    assert "-dSAFER" in seen_cmds[0]
    assert seen_cmds[0].index("-dSAFER") < seen_cmds[0].index("-sDEVICE=pdfwrite")

    seen_cmds.clear()
    target_src = tmp_path / "target.pdf"
    target_src.write_bytes(original)
    compress_pdf_task(
        str(target_src),
        "medium",
        original_filename="target.pdf",
        target_kb=10,
        grayscale=True,
    )
    assert len(seen_cmds) >= 1
    for invoked in seen_cmds:
        assert "-dSAFER" in invoked
        assert invoked.index("-dSAFER") < invoked.index("-sDEVICE=pdfwrite")


def test_compress_errors_use_plain_copy_and_log_diagnostics(
    client: TestClient, monkeypatch, caplog
):
    """Compression failures log Ghostscript details on the server and return plain user copy."""
    import subprocess

    import app.tasks.pdf.compress as compress

    original = _image_pdf()
    banned = ("ghostscript", "gswin64c", "gswin32c", "path", "no such file")

    def _assert_plain(detail: str) -> None:
        lower = detail.lower()
        for term in banned:
            assert term not in lower, f"Leaked {term!r} in {detail!r}"

    # 1. Missing binary in _resolve_ghostscript_binary
    monkeypatch.delenv("GHOSTSCRIPT_PATH", raising=False)
    monkeypatch.setattr(compress.shutil, "which", lambda _name: None)
    monkeypatch.setattr(compress.os.path, "exists", lambda _p: False)
    with caplog.at_level("ERROR", logger=compress.logger.name):
        with pytest.raises(compress.DomainError) as excinfo:
            compress._resolve_ghostscript_binary()
    _assert_plain(excinfo.value.detail)
    assert "unavailable" in excinfo.value.detail.lower()
    assert any("Ghostscript" in rec.message for rec in caplog.records)

    # Restore os.path.exists for API calls below
    monkeypatch.undo()

    # 2. FileNotFoundError from subprocess does not leak raw str(e)
    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "/missing/gswin64c")

    def raise_fnf(_cmd, timeout):
        raise FileNotFoundError("[Errno 2] No such file or directory: '/missing/gswin64c'")

    monkeypatch.setattr(compress, "run_tool", raise_fnf)
    resp_fnf = client.post(
        "/api/v1/compress",
        files={"file": ("photo.pdf", original, "application/pdf")},
        data={"quality": "medium"},
    )
    assert resp_fnf.status_code == 400
    _assert_plain(resp_fnf.json()["detail"])
    assert "unavailable" in resp_fnf.json()["detail"].lower()

    # 3. CalledProcessError returns plain recovery guidance
    def raise_cpe(cmd, timeout):
        raise subprocess.CalledProcessError(1, cmd, stderr="Ghostscript fatal error")

    monkeypatch.setattr(compress, "run_tool", raise_cpe)
    resp_cpe = client.post(
        "/api/v1/compress",
        files={"file": ("photo.pdf", original, "application/pdf")},
        data={"quality": "medium"},
    )
    assert resp_cpe.status_code == 400
    _assert_plain(resp_cpe.json()["detail"])
    assert "try again" in resp_cpe.json()["detail"].lower()

    # 4. Empty output returns plain recovery guidance
    monkeypatch.setattr(compress, "run_tool", lambda _cmd, timeout: None)
    resp_empty = client.post(
        "/api/v1/compress",
        files={"file": ("photo.pdf", original, "application/pdf")},
        data={"quality": "medium"},
    )
    assert resp_empty.status_code == 400
    _assert_plain(resp_empty.json()["detail"])
    assert "try again" in resp_empty.json()["detail"].lower()


def test_compress_pdf_artifact_cleanup_paths_and_download_name(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    # 1. Target already met (use_original fallback)
    src_small = tmp_path / "small.pdf"
    original_small = _pdf()
    src_small.write_bytes(original_small)
    res_small = compress_pdf_task(
        str(src_small), "medium", original_filename="report.pdf", target_kb=10_000
    )
    assert res_small.artifact is not None
    assert res_small.artifact.cleanup_paths == (res_small.artifact.path,)
    assert res_small.download_name == "compressed_report.pdf"
    assert res_small.artifact.download_name == "compressed_report.pdf"
    assert res_small.notice_code == "TARGET_ALREADY_MET"
    assert not src_small.exists()
    res_small.artifact.cleanup()
    assert not Path(res_small.artifact.path).exists()

    # 2. Target ladder where final_path differs from output_path
    src_big = tmp_path / "big.pdf"
    original_big = _big_pdf(100_000)
    src_big.write_bytes(original_big)
    ladder_out = tmp_path / "ladder_win.pdf"

    def fake_compress_to_target(
        file_path, orig_size, target_bytes, output_dir, *, grayscale=False, linearize=False
    ):
        ladder_out.write_bytes(b"%PDF-1.4\n" + b"x" * 10_000)
        return str(ladder_out), True, "dpi=95", None

    monkeypatch.setattr(compress, "_compress_to_target", fake_compress_to_target)
    res_ladder = compress_pdf_task(
        str(src_big), "medium", original_filename="report.pdf", target_kb=30
    )
    assert res_ladder.artifact is not None
    assert res_ladder.artifact.path == str(ladder_out)
    assert res_ladder.artifact.cleanup_paths == (str(ladder_out),)
    assert res_ladder.download_name == "compressed_report.pdf"
    assert res_ladder.notice_code is None
    assert not src_big.exists()
    res_ladder.artifact.cleanup()
    assert list(tmp_path.iterdir()) == []


def test_compress_pdf_failed_os_replace_cleans_up_temp_files(tmp_path: Path, monkeypatch):
    import app.tasks.pdf.compress as compress

    source = tmp_path / "already_opt.pdf"
    original = _image_pdf()
    source.write_bytes(original)

    def fake_run_tool(cmd, timeout):
        output = next(part.split("=", 1)[1] for part in cmd if part.startswith("-sOutputFile="))
        Path(output).write_bytes(b"%PDF-1.4\n" + b"x" * (len(original) + 100))

    def failing_replace(src, dst):
        raise OSError("simulated replace failure")

    monkeypatch.setattr(compress, "_resolve_ghostscript_binary", lambda: "gs")
    monkeypatch.setattr(compress, "run_tool", fake_run_tool)
    monkeypatch.setattr(compress.os, "replace", failing_replace)

    with pytest.raises(OSError, match="simulated replace failure"):
        compress_pdf_task(str(source), "medium", original_filename="report.pdf")

    assert list(tmp_path.iterdir()) == []
