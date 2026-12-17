"""Scan cleanup used by OCR: geometry, modes, mixed PDFs and the OCR contract."""

from __future__ import annotations

import io
import json
import statistics
import time

import numpy as np
import pymupdf
import pytest
from PIL import Image, ImageDraw, ImageFont

from app.errors import DomainError, InvalidRequest
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.enhance_scan import engine
from app.tasks.pdf.enhance_scan.spec import (
    EnhanceOptions,
    parse_bool,
    parse_dpi,
    parse_options,
)


def _clean_text_page(text: str = "The quick brown fox jumps over the lazy dog 0123456789"):
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((72, 100), text, fontsize=24)
    return doc


def _raster_text(
    text: str = "The quick brown fox jumps over the lazy dog 0123456789",
    *,
    skew: float = 0.0,
    shadow: bool = False,
    speckles: bool = False,
) -> bytes:
    doc = _clean_text_page(text)
    try:
        pix = doc[0].get_pixmap(dpi=300)
        image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    finally:
        doc.close()

    if skew:
        image = image.rotate(
            skew, resample=Image.Resampling.BICUBIC, expand=False, fillcolor="white"
        )
    if shadow:
        array = np.asarray(image).astype(np.float32)
        gradient = np.linspace(0.35, 1.0, array.shape[1], dtype=np.float32)[None, :, None]
        image = Image.fromarray(np.clip(array * gradient, 0, 255).astype(np.uint8))
    if speckles:
        array = np.asarray(image).copy()
        array[::37, ::53] = 0
        image = Image.fromarray(array)

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _scan_pdf(image_png: bytes, *, pages: int = 1) -> bytes:
    doc = pymupdf.open()
    try:
        for _ in range(pages):
            page = doc.new_page(width=595, height=842)
            page.insert_image(page.rect, stream=image_png)
        buffer = io.BytesIO()
        doc.save(buffer, garbage=3, deflate=True)
        return buffer.getvalue()
    finally:
        doc.close()


def _pdf_with_digital_and_scan() -> bytes:
    doc = pymupdf.open()
    try:
        digital = doc.new_page(width=595, height=842)
        digital.insert_text((72, 100), "DIGITAL PAGE STAYS SELECTABLE", fontsize=18)
        scan = doc.new_page(width=595, height=842)
        scan.insert_image(scan.rect, stream=_raster_text("SCANNED PAGE", skew=3.0))
        buffer = io.BytesIO()
        doc.save(buffer, garbage=3, deflate=True)
        return buffer.getvalue()
    finally:
        doc.close()


def test_deskew_detects_known_rotation(tmp_path):
    source = tmp_path / "skewed.pdf"
    output = tmp_path / "enhanced.pdf"
    source.write_bytes(_scan_pdf(_raster_text(skew=4.5, shadow=True, speckles=True)))

    metrics = engine.enhance_scan_path(str(source), str(output), options=EnhanceOptions())

    assert metrics["pages_processed"] == 1
    assert abs(abs(metrics["max_deskew_deg"]) - 4.5) <= 0.6
    with pymupdf.open(output) as result:
        assert result.page_count == 1


def test_straight_page_uses_the_no_op_guard(tmp_path):
    source = tmp_path / "straight.pdf"
    output = tmp_path / "enhanced.pdf"
    source.write_bytes(_scan_pdf(_raster_text()))

    metrics = engine.enhance_scan_path(str(source), str(output), options=EnhanceOptions())

    assert metrics["max_deskew_deg"] == 0.0


def test_shadow_removal_flattens_the_background():
    width, height = 1600, 2200
    font = ImageFont.load_default(size=48)
    image = Image.new("L", (width, height), 245)
    draw = ImageDraw.Draw(image)
    for row in range(12):
        draw.text((120, 180 + row * 140), "Shadow removal sample", font=font, fill=20)

    gray = np.asarray(image).astype(np.float32)
    gradient = np.linspace(0.35, 1.0, width, dtype=np.float32)[None, :]
    shadowed = np.clip(gray * gradient, 0, 255).astype(np.uint8)

    normalized = engine._normalize_illumination(shadowed)
    before = shadowed[:, -250:]
    after = normalized[:, -250:]

    assert after.std() < before.std() * 0.5
    assert after.mean() > 245


def test_blank_scan_is_flattened_to_white():
    rng = np.random.default_rng(0)
    gray = np.clip(250 + rng.normal(0, 1.0, (300, 300)), 0, 255).astype(np.uint8)
    rgb = np.repeat(gray[:, :, None], 3, axis=2)

    enhanced, angle, blank = engine._enhance_array(
        rgb, gray, EnhanceOptions(), time.monotonic() + 5
    )

    assert blank is True
    assert angle == 0.0
    assert enhanced.min() == 255


def test_mode_contracts():
    rgb = np.asarray(Image.open(io.BytesIO(_raster_text("MODE CHECK"))).convert("RGB"))
    gray = engine.cv2.cvtColor(rgb, engine.cv2.COLOR_RGB2GRAY)

    bw, _, _ = engine._enhance_array(
        rgb, gray, EnhanceOptions(mode="bw_print"), time.monotonic() + 10
    )
    assert bw.ndim == 2
    assert set(np.unique(bw)).issubset({0, 255})

    clean, _, _ = engine._enhance_array(
        rgb, gray, EnhanceOptions(mode="ocr_clean"), time.monotonic() + 10
    )
    assert clean.dtype == np.uint8
    assert clean.ndim == 2
    assert len(np.unique(clean)) > 2

    color_source = np.full((300, 300, 3), 255, dtype=np.uint8)
    color_source[100:180, 100:180] = (210, 20, 30)
    color_gray = engine.cv2.cvtColor(color_source, engine.cv2.COLOR_RGB2GRAY)
    color, _, _ = engine._enhance_array(
        color_source, color_gray, EnhanceOptions(mode="color_clean"), time.monotonic() + 5
    )
    assert color.ndim == 3
    assert np.any(color[:, :, 0].astype(int) > color[:, :, 1].astype(int) + 40)


def test_mixed_pdf_skips_digital_page_and_preserves_text(tmp_path):
    source = tmp_path / "mixed.pdf"
    output = tmp_path / "enhanced.pdf"
    original = _pdf_with_digital_and_scan()
    source.write_bytes(original)

    metrics = engine.enhance_scan_path(
        str(source),
        str(output),
        options=EnhanceOptions(only_scanned_pages=True),
    )

    assert metrics["pages_processed"] == 1
    assert metrics["pages_skipped_digital"] == 1
    with pymupdf.open(output) as result:
        assert result.page_count == 2
        assert "DIGITAL PAGE STAYS SELECTABLE" in result[0].get_text()


def test_all_digital_pdf_returns_original_bytes(tmp_path):
    source = tmp_path / "digital.pdf"
    output = tmp_path / "enhanced.pdf"
    doc = _clean_text_page("ONLY DIGITAL TEXT")
    try:
        source.write_bytes(doc.tobytes(garbage=3, deflate=True))
    finally:
        doc.close()

    metrics = engine.enhance_scan_path(str(source), str(output), options=EnhanceOptions())

    assert metrics["pages_processed"] == 0
    assert metrics["pages_skipped_digital"] == 1
    assert output.read_bytes() == source.read_bytes()


def test_page_pixel_budget_rejects_before_rendering(tmp_path, monkeypatch):
    source = tmp_path / "large.pdf"
    output = tmp_path / "enhanced.pdf"
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=1190, height=1684)  # A3 at 300 DPI is ~17.3 MP
        page.insert_image(page.rect, stream=_raster_text())
        source.write_bytes(doc.tobytes())
    finally:
        doc.close()

    with pytest.raises(Exception) as excinfo:
        engine.enhance_scan_path(
            str(source), str(output), options=EnhanceOptions(), max_page_pixels=16_000_000
        )
    assert "pixels" in str(excinfo.value).lower()


def test_encrypted_pdf_is_refused(tmp_path):
    from pypdf import PdfReader, PdfWriter

    source = tmp_path / "locked.pdf"
    output = tmp_path / "enhanced.pdf"
    reader = PdfReader(io.BytesIO(_pdf_with_digital_and_scan()))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt("secret")
    buffer = io.BytesIO()
    writer.write(buffer)
    source.write_bytes(buffer.getvalue())

    with pytest.raises(EncryptedPdf):
        engine.enhance_scan_path(str(source), str(output), options=EnhanceOptions())


def test_option_parsing_handles_empty_and_invalid_values():
    assert parse_bool("", "deskew", True) is True
    assert parse_bool("false", "deskew", True) is False
    assert parse_dpi("", 300) == 300
    with pytest.raises(InvalidRequest):
        parse_dpi(301)
    with pytest.raises(InvalidRequest):
        parse_bool("yes", "deskew", True, strict=True)
    options = parse_options(deskew="", remove_shadows="0", dpi="200")
    assert options.deskew is True
    assert options.remove_shadows is False
    assert options.dpi == 200


def test_standalone_ocr_budget_covers_cleanup_plus_ocr():
    """Standalone OCR is not bounded by the 120-second workflow chain deadline.

    Cleanup runs in its own worker (heavy-task hard timeout) and then ocrmypdf runs under the
    external-tool timeout. Both together must still fit inside Cloud Run's 900-second request
    ceiling, otherwise a 30–40 page scan could be cut off before either subprocess reports.
    """
    from app.config import settings
    from app.tasks.common import SUBPROCESS_TIMEOUT
    from app.tasks.pdf.enhance_scan.spec import ENHANCE_TIME_BUDGET_SEC

    assert ENHANCE_TIME_BUDGET_SEC < settings.heavy_task_timeout_sec
    assert settings.heavy_task_timeout_sec + SUBPROCESS_TIMEOUT < 900


def test_ocr_command_adds_lossless_flags_only_for_workflow():
    from app.tasks.pdf import ocr

    plain = ocr._ocr_command("in.pdf", "out.pdf", "eng")
    lossless = ocr._ocr_command("in.pdf", "out.pdf", "eng", lossless=True)

    assert "--output-type" not in plain
    assert "--optimize" not in plain
    assert lossless[lossless.index("--output-type") + 1] == "pdf"
    assert lossless[lossless.index("--optimize") + 1] == "0"
    assert "--skip-text" in lossless


def test_ocr_endpoint_preprocess_returns_metrics_and_headers(client, monkeypatch):
    import app.routers.pdf as pdf_router
    from app.tasks.pdf.ocr import PreprocessedOcrResult

    seen = {}

    def fake_preprocess(path, language, original_filename=None, *, options=None):
        seen.update(
            path=path,
            language=language,
            original_filename=original_filename,
            options=options,
        )
        return PreprocessedOcrResult(
            data=b"%PDF-1.4 enhanced",
            download_name="ocr_scan.pdf",
            mode="ocr_clean",
            pages_processed=2,
            pages_skipped_digital=3,
            max_deskew_deg=4.5,
            signatures_invalidated=False,
        )

    monkeypatch.setattr(pdf_router, "preprocess_ocr_task", fake_preprocess)

    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf_with_digital_and_scan(), "application/pdf")},
        data={
            "language": "eng",
            "preprocess": "true",
            "deskew": "false",
            "dpi": "200",
        },
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-enhance-mode"] == "ocr_clean"
    assert response.headers["x-pages-processed"] == "2"
    assert response.headers["x-pages-skipped-digital"] == "3"
    assert response.headers["x-max-deskew-deg"] == "4.50"
    assert seen["language"] == "eng"
    assert seen["options"].dpi == 200
    assert seen["options"].deskew is False
    assert seen["options"].mode == "ocr_clean"


def test_cleanup_limit_falls_back_to_original_ocr(tmp_path, monkeypatch):
    from pathlib import Path

    import app.tasks.pdf.enhance_scan.task as enhance_task
    from app.errors import DomainError
    from app.tasks.pdf import ocr as ocr_tasks

    scan_path = tmp_path / "scan.pdf"
    scan_path.write_bytes(_scan_pdf(_raster_text()))
    seen = {}

    def fake_enhance(path, *, options, keep_input=False):
        raise DomainError("too many scanned pages", status_code=400)

    def fake_ocr(input_path, language, original_filename=None, *, lossless=False, **kwargs):
        seen["input"] = input_path
        seen["lossless"] = lossless
        return b"%PDF-1.4", "ocr_scan.pdf"

    monkeypatch.setattr(enhance_task, "enhance_scan_task", fake_enhance)
    monkeypatch.setattr(ocr_tasks, "ocr_pdf_task", fake_ocr)

    result = ocr_tasks.preprocess_ocr_task(str(scan_path), "eng", original_filename="scan.pdf")

    assert result.cleanup_skipped is True
    assert result.cleanup_applied is False
    assert Path(seen["input"]).resolve() == scan_path.resolve()
    assert seen["lossless"] is True


def test_preprocess_ocr_output_survives_enhanced_artifact_cleanup(tmp_path, monkeypatch):
    """Regression (container smoke): ocr_pdf_task writes beside its input, so feeding it
    the enhanced artifact inside the worker work dir put the OCR output in the dir that
    preprocess cleanup deletes — the router then streamed a missing file (empty 200)."""
    from pathlib import Path

    import app.tasks.pdf.enhance_scan.task as enhance_task
    from app.tasks.common import FileArtifact, cleanup_paths
    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    scan_path = tmp_path / "scan.pdf"
    scan_path.write_bytes(_scan_pdf(_raster_text()))
    work_dir = tmp_path / "enhance_work"
    work_dir.mkdir()
    enhanced_file = work_dir / "result.pdf"
    enhanced_file.write_bytes(b"%PDF-1.4 enhanced")

    def fake_enhance(path, *, options, keep_input=False):
        return EnhanceScanResult(
            artifact=FileArtifact(
                path=str(enhanced_file),
                download_name="enhanced.pdf",
                cleanup_paths=(str(work_dir),),
            ),
            mode="ocr_clean",
            pages_processed=1,
        )

    def fake_ocr(input_path, language, original_filename=None, *, lossless=False, **kwargs):
        # Mirror the real task: output written beside the input.
        out = Path(input_path).with_name("ocr_out.pdf")
        out.write_bytes(b"%PDF-1.4 ocr-output")
        try:
            return FileArtifact(path=str(out), download_name="ocr_scan.pdf")
        finally:
            cleanup_paths(input_path)

    monkeypatch.setattr(enhance_task, "enhance_scan_task", fake_enhance)
    monkeypatch.setattr(ocr_tasks, "ocr_pdf_task", fake_ocr)

    result = ocr_tasks.preprocess_ocr_task(str(scan_path), "eng", original_filename="scan.pdf")

    assert result.artifact is not None
    assert Path(result.artifact.path).read_bytes() == b"%PDF-1.4 ocr-output"
    assert not work_dir.exists()  # worker dir still cleaned up
    result.artifact.cleanup()


def test_ocr_endpoint_cleanup_skipped_emits_notice(client, monkeypatch):
    import app.routers.pdf as pdf_router
    from app.tasks.pdf.ocr import PreprocessedOcrResult

    monkeypatch.setattr(
        pdf_router,
        "preprocess_ocr_task",
        lambda *args, **kwargs: PreprocessedOcrResult(
            data=b"%PDF-1.4 original",
            download_name="ocr_scan.pdf",
            mode="ocr_clean",
            pages_processed=0,
            pages_skipped_digital=0,
            max_deskew_deg=0.0,
            signatures_invalidated=False,
            cleanup_applied=False,
            cleanup_skipped=True,
        ),
    )

    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf_with_digital_and_scan(), "application/pdf")},
        data={"language": "eng", "preprocess": "true"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-job-code"] == "CLEANUP_SKIPPED"
    assert "x-enhance-mode" not in response.headers


def test_ocr_endpoint_preprocess_emits_signature_notice(client, monkeypatch):
    import app.routers.pdf as pdf_router
    from app.tasks.pdf.ocr import PreprocessedOcrResult

    monkeypatch.setattr(
        pdf_router,
        "preprocess_ocr_task",
        lambda *args, **kwargs: PreprocessedOcrResult(
            data=b"%PDF-1.4 enhanced",
            download_name="ocr_scan.pdf",
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=0,
            max_deskew_deg=0.0,
            signatures_invalidated=True,
        ),
    )

    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf_with_digital_and_scan(), "application/pdf")},
        data={"language": "eng", "preprocess": "true"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-job-code"] == "SIGNATURES_INVALIDATED"


def test_workflow_ocr_preprocess_is_validated_and_forwards_boolean(client, monkeypatch):
    import app.routers.pdf as pdf_router
    from app.tasks.pdf.workflow import WorkflowResult

    seen = {}

    def fake_workflow(paths, *, steps, original_filename=None):
        seen["steps"] = steps
        return WorkflowResult(data=b"%PDF-1.4 workflow", download_name="workflow_scan.pdf")

    monkeypatch.setattr(pdf_router, "workflow_task", fake_workflow)

    response = client.post(
        "/api/v1/workflow/run",
        files=[("files", ("scan.pdf", _pdf_with_digital_and_scan(), "application/pdf"))],
        data={
            "steps": json.dumps(
                [{"tool": "ocr", "options": {"language": "eng", "preprocess": True}}]
            )
        },
    )

    assert response.status_code == 200, response.text
    assert seen["steps"][0]["options"] == {
        "language": "eng",
        "preprocess": True,
        "mode": "ocr_clean",
        "deskew": True,
        "remove_shadows": True,
        "only_scanned_pages": True,
        "dpi": 300,
        "ocr_mode": "skip",
        "auto_rotate": False,
        "output_format": "pdf",
    }

    bad = client.post(
        "/api/v1/workflow/run",
        files=[("files", ("scan.pdf", _pdf_with_digital_and_scan(), "application/pdf"))],
        data={
            "steps": json.dumps(
                [{"tool": "ocr", "options": {"language": "eng", "preprocess": "yes"}}]
            )
        },
    )
    assert bad.status_code == 400


_A4_BASE_IMAGE: Image.Image | None = None


def _a4_text_gray(skew: float = 0.0) -> np.ndarray:
    """Return a synthetic 300 DPI A4 grayscale scan rotated by ``skew`` degrees."""
    global _A4_BASE_IMAGE
    if _A4_BASE_IMAGE is None:
        doc = pymupdf.open()
        try:
            page = doc.new_page(width=595, height=842)
            for row in range(28):
                page.insert_text(
                    (72, 72 + row * 25),
                    f"Line {row:02d}: The quick brown fox jumps over the lazy dog 0123456789.",
                    fontsize=14,
                )
            pix = doc[0].get_pixmap(dpi=300, alpha=False)
            _A4_BASE_IMAGE = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
        finally:
            doc.close()

    image = _A4_BASE_IMAGE
    if skew:
        image = image.rotate(
            skew, resample=Image.Resampling.BICUBIC, expand=False, fillcolor="white"
        )
    return engine.cv2.cvtColor(np.asarray(image), engine.cv2.COLOR_RGB2GRAY)


def _legacy_warp_detect_skew(gray: np.ndarray) -> float:
    """Baseline 38-warpAffine skew detector kept in tests for before/after benchmarking."""
    mask = engine._text_mask(gray)
    if not mask.any():
        return 0.0

    height, width = mask.shape

    def warp_variance(angle: float) -> float:
        matrix = engine.cv2.getRotationMatrix2D((width / 2.0, height / 2.0), angle, 1.0)
        rotated = engine.cv2.warpAffine(
            mask,
            matrix,
            (width, height),
            flags=engine.cv2.INTER_NEAREST,
            borderMode=engine.cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        return float(rotated.sum(axis=1, dtype=np.float64).var())

    coarse = np.arange(-12.0, 12.0 + engine._DESKEW_GRID / 2.0, engine._DESKEW_GRID)
    best_angle = 0.0
    best_score = -1.0
    for angle in coarse:
        score = warp_variance(float(angle))
        if score > best_score:
            best_score = score
            best_angle = float(angle)

    fine = np.arange(
        best_angle - 1.2,
        best_angle + 1.2 + engine._DESKEW_FINE_GRID / 2.0,
        engine._DESKEW_FINE_GRID,
    )
    for angle in fine:
        score = warp_variance(float(angle))
        if score > best_score:
            best_score = score
            best_angle = float(angle)
    return best_angle


def benchmark_detect_skew(*, pages: int = 1, repeats: int = 3) -> dict[str, float]:
    """Repeatable before-and-after benchmark comparing legacy warpAffine vs coordinate projection."""
    engine.cv2.setNumThreads(1)
    angles = [-11.6, -7.4, -3.7, 0.0, 3.7, 7.4, 11.6]
    page_images = [_a4_text_gray(angles[i % len(angles)]) for i in range(pages)]

    baseline_runs_ms: list[float] = []
    new_runs_ms: list[float] = []
    for _ in range(repeats):
        t0 = time.perf_counter()
        for gray in page_images:
            _legacy_warp_detect_skew(gray)
        baseline_runs_ms.append((time.perf_counter() - t0) * 1000.0)

        t0 = time.perf_counter()
        for gray in page_images:
            engine._detect_skew(gray, time.monotonic() + 60.0)
        new_runs_ms.append((time.perf_counter() - t0) * 1000.0)

    baseline_median_ms = statistics.median(baseline_runs_ms)
    new_median_ms = statistics.median(new_runs_ms)
    reduction_pct = (
        ((baseline_median_ms - new_median_ms) / baseline_median_ms) * 100.0
        if baseline_median_ms > 0
        else 0.0
    )
    return {
        "pages": float(pages),
        "baseline_median_ms": baseline_median_ms,
        "new_median_ms": new_median_ms,
        "baseline_per_page_ms": baseline_median_ms / pages,
        "new_per_page_ms": new_median_ms / pages,
        "reduction_pct": reduction_pct,
    }


def test_detect_skew_uses_zero_warp_affine_calls(monkeypatch):
    def fail_warp(*args, **kwargs):
        raise AssertionError("cv2.warpAffine must not be called during _detect_skew")

    monkeypatch.setattr(engine.cv2, "warpAffine", fail_warp)

    detected = engine._detect_skew(_a4_text_gray(3.7), time.monotonic() + 30.0)
    assert abs(detected - (-3.7)) <= 0.4

    blank = np.full((3509, 2480), 255, dtype=np.uint8)
    assert engine._detect_skew(blank, time.monotonic() + 30.0) == 0.0


@pytest.mark.parametrize("skew_deg", [-11.6, -7.4, -3.7, 0.0, 3.7, 7.4, 11.6])
def test_detect_skew_accuracy_across_range(skew_deg):
    gray = _a4_text_gray(skew_deg)
    detected = engine._detect_skew(gray, time.monotonic() + 30.0)
    # PIL.Image.rotate(skew_deg) rotates CCW; _detect_skew returns the correcting angle.
    assert abs(detected - (-skew_deg)) <= 0.4

    if skew_deg == 0.0:
        _, _, applied = engine._rotate(gray, None, detected)
        assert applied == 0.0


@pytest.mark.parametrize("skew_deg", [-11.6, -3.7, 0.0, 3.7, 11.6])
def test_detect_skew_matches_baseline_accuracy(skew_deg):
    gray = _a4_text_gray(skew_deg)
    baseline = _legacy_warp_detect_skew(gray)
    detected = engine._detect_skew(gray, time.monotonic() + 30.0)
    assert abs(detected - baseline) <= 0.2 + 1e-9


def test_detect_skew_dense_dark_page_respects_stride_cap():
    # Mostly dark 300 DPI A4 page with light horizontal rules to force >1M foreground pixels.
    dark = np.full((3509, 2480), 20, dtype=np.uint8)
    dark[::40, :] = 240

    mask = engine._text_mask(dark)
    assert int(np.count_nonzero(mask)) > engine._MAX_SKEW_POINTS

    dx1, dy1 = engine._foreground_coords(mask)
    dx2, dy2 = engine._foreground_coords(mask)
    assert 0 < dx1.size <= engine._MAX_SKEW_POINTS
    assert np.array_equal(dx1, dx2)
    assert np.array_equal(dy1, dy2)

    t0 = time.perf_counter()
    detected = engine._detect_skew(dark, time.monotonic() + 30.0)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert -12.0 <= detected <= 12.0
    assert elapsed_ms < 500.0


@pytest.mark.parametrize("expire_on_call", [5, 28])
def test_detect_skew_raises_timeout_when_deadline_expires_mid_search(monkeypatch, expire_on_call):
    gray = _a4_text_gray(3.7)
    calls = {"count": 0}

    def fake_monotonic() -> float:
        calls["count"] += 1
        return 100.0 if calls["count"] < expire_on_call else 200.0

    monkeypatch.setattr(engine.time, "monotonic", fake_monotonic)

    with pytest.raises(DomainError) as excinfo:
        engine._detect_skew(gray, deadline=150.0)

    assert excinfo.value.code == "PROCESSING_TIMEOUT"
    assert excinfo.value.http_status == 504
    assert calls["count"] == expire_on_call


def test_detect_skew_benchmark_runs_and_reports():
    # Structural smoke only: wall-clock ratios flake on loaded runners, so the
    # threshold lives in the manual harness (benchmark_detect_skew), not CI.
    result = benchmark_detect_skew(pages=1, repeats=3)
    assert result["pages"] == 1.0
    assert result["baseline_median_ms"] > 0
    assert result["new_median_ms"] > 0
    assert result["new_per_page_ms"] > 0


def test_enhance_scan_never_calls_page_is_scanned_when_only_scanned_pages_false(
    tmp_path, monkeypatch
):
    source = tmp_path / "mixed.pdf"
    output = tmp_path / "enhanced.pdf"
    source.write_bytes(_pdf_with_digital_and_scan())

    def fail_if_called(page):
        raise AssertionError("page_is_scanned must not be called when only_scanned_pages=False")

    monkeypatch.setattr(engine, "page_is_scanned", fail_if_called)

    metrics = engine.enhance_scan_path(
        str(source),
        str(output),
        options=EnhanceOptions(only_scanned_pages=False, dpi=150),
    )
    assert metrics["pages_processed"] == 2
    assert metrics["pages_skipped_digital"] == 0


def test_enhance_scan_skips_page_is_scanned_on_image_free_vector_and_blank_pages(
    tmp_path, monkeypatch
):
    source = tmp_path / "vector_and_blank.pdf"
    output = tmp_path / "enhanced.pdf"
    doc = pymupdf.open()
    try:
        # Page 0: blank page (no text, no images)
        doc.new_page(width=595, height=842)
        # Page 1: vector-only drawing page (no text, no images)
        vec = doc.new_page(width=595, height=842)
        vec.draw_rect(pymupdf.Rect(72, 72, 300, 300), color=(0, 0, 0), width=2)
        source.write_bytes(doc.tobytes())
    finally:
        doc.close()

    def fail_if_called(page):
        raise AssertionError("page_is_scanned must not be called on image-free pages")

    monkeypatch.setattr(engine, "page_is_scanned", fail_if_called)

    metrics = engine.enhance_scan_path(
        str(source),
        str(output),
        options=EnhanceOptions(only_scanned_pages=True),
    )
    assert metrics["pages_processed"] == 0
    assert metrics["pages_skipped_digital"] == 2
    assert output.read_bytes() == source.read_bytes()


def test_enhance_scan_skips_texttrace_on_digital_page_with_embedded_image(tmp_path, monkeypatch):
    source = tmp_path / "digital_with_image.pdf"
    output = tmp_path / "enhanced.pdf"
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 100), "Digital report with embedded figure", fontsize=16)
        page.insert_image(pymupdf.Rect(72, 150, 250, 320), stream=_raster_text("FIGURE"))
        source.write_bytes(doc.tobytes())
    finally:
        doc.close()

    def fail_texttrace(*args, **kwargs):
        raise AssertionError("get_texttrace must not be called on a digital page with images")

    monkeypatch.setattr(pymupdf.Page, "get_texttrace", fail_texttrace)

    metrics = engine.enhance_scan_path(
        str(source),
        str(output),
        options=EnhanceOptions(only_scanned_pages=True),
    )
    assert metrics["pages_processed"] == 0
    assert metrics["pages_skipped_digital"] == 1
    assert output.read_bytes() == source.read_bytes()


def _legacy_render_gray(page: pymupdf.Page, dpi: int) -> tuple[np.ndarray, np.ndarray]:
    """Baseline RGB render + cv2.cvtColor kept in tests for before/after benchmarking."""
    pix = page.get_pixmap(dpi=dpi, alpha=False)
    array = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
    if array.shape[2] == 4:
        array = array[:, :, :3]
    rgb = np.ascontiguousarray(array[:, :, :3])
    gray = engine.cv2.cvtColor(rgb, engine.cv2.COLOR_RGB2GRAY)
    return rgb, gray


def _legacy_normalize_illumination(gray: np.ndarray) -> np.ndarray:
    """Baseline float32 division + np.percentile stretch kept for parity and benchmarking."""
    height, width = gray.shape
    scale = min(1.0, 640.0 / max(height, width))
    small_w = max(1, int(round(width * scale)))
    small_h = max(1, int(round(height * scale)))
    small = engine.cv2.resize(gray, (small_w, small_h), interpolation=engine.cv2.INTER_AREA)

    kernel_size = max(9, int(min(small_w, small_h) * 0.025))
    if kernel_size % 2 == 0:
        kernel_size += 1
    kernel = engine.cv2.getStructuringElement(engine.cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
    background_small = engine.cv2.morphologyEx(small, engine.cv2.MORPH_CLOSE, kernel)
    background_small = engine.cv2.GaussianBlur(
        background_small, (0, 0), sigmaX=max(6.0, min(small_w, small_h) / 40.0)
    )
    background = engine.cv2.resize(
        background_small, (width, height), interpolation=engine.cv2.INTER_LINEAR
    )

    normalized = engine.cv2.divide(
        gray.astype(np.float32),
        np.maximum(background.astype(np.float32), 1.0),
        scale=255.0,
    )
    normalized = np.clip(normalized, 0, 255).astype(np.uint8)

    low, high = np.percentile(normalized, [1, 99])
    if high - low >= 40 and low < 220:
        normalized = np.clip(
            (normalized.astype(np.float32) - float(low)) * (255.0 / float(high - low)),
            0,
            255,
        ).astype(np.uint8)
    return normalized


def _shadowed_text_gray(width: int = 1600, height: int = 2200) -> np.ndarray:
    font = ImageFont.load_default(size=48)
    image = Image.new("L", (width, height), 245)
    draw = ImageDraw.Draw(image)
    for row in range(12):
        draw.text((120, 180 + row * 140), "Shadow removal parity sample", font=font, fill=20)
    gray = np.asarray(image).astype(np.float32)
    gradient = np.linspace(0.35, 1.0, width, dtype=np.float32)[None, :]
    return np.clip(gray * gradient, 0, 255).astype(np.uint8)


def test_render_gray_uses_csgray_without_cvtcolor(monkeypatch):
    doc = pymupdf.open(stream=_scan_pdf(_raster_text("GRAY RENDER")), filetype="pdf")
    try:
        page = doc[0]
        seen: dict[str, object] = {}
        orig_get_pixmap = pymupdf.Page.get_pixmap

        def spy_get_pixmap(self, *args, **kwargs):
            seen.update(kwargs)
            return orig_get_pixmap(self, *args, **kwargs)

        def fail_cvtcolor(*args, **kwargs):
            raise AssertionError("cv2.cvtColor must not be called when include_rgb=False")

        monkeypatch.setattr(pymupdf.Page, "get_pixmap", spy_get_pixmap)
        monkeypatch.setattr(engine.cv2, "cvtColor", fail_cvtcolor)

        rgb, gray = engine._render_gray(page, 150)

        assert rgb is None
        assert seen["colorspace"] == pymupdf.csGRAY
        assert seen["alpha"] is False
        assert gray.ndim == 2
        assert gray.dtype == np.uint8
        assert gray.flags["C_CONTIGUOUS"]
        assert gray.flags["OWNDATA"]
    finally:
        doc.close()


def test_render_gray_include_rgb_returns_rgb_and_gray():
    doc = pymupdf.open(stream=_scan_pdf(_raster_text("COLOR RENDER")), filetype="pdf")
    try:
        rgb, gray = engine._render_gray(doc[0], 150, include_rgb=True)
        assert rgb is not None
        assert rgb.ndim == 3
        assert rgb.shape[2] == 3
        assert gray.ndim == 2
        assert gray.shape == rgb.shape[:2]
    finally:
        doc.close()


@pytest.mark.parametrize(
    ("mode", "expected_include_rgb"),
    [
        ("ocr_clean", False),
        ("bw_print", False),
        ("color_clean", True),
    ],
)
def test_enhance_scan_path_requests_rgb_only_for_color_clean(
    tmp_path, monkeypatch, mode, expected_include_rgb
):
    source = tmp_path / f"{mode}.pdf"
    output = tmp_path / f"{mode}_out.pdf"
    source.write_bytes(_scan_pdf(_raster_text("MODE FLAG")))

    seen: list[bool] = []
    orig_render_gray = engine._render_gray

    def spy_render_gray(page, dpi, *, include_rgb=False):
        seen.append(include_rgb)
        return orig_render_gray(page, dpi, include_rgb=include_rgb)

    monkeypatch.setattr(engine, "_render_gray", spy_render_gray)

    metrics = engine.enhance_scan_path(
        str(source), str(output), options=EnhanceOptions(mode=mode, dpi=150)
    )
    assert metrics["pages_processed"] == 1
    assert seen == [expected_include_rgb]


def test_enhance_array_supports_none_rgb_in_gray_modes():
    gray = _shadowed_text_gray(600, 800)

    clean, _, blank_clean = engine._enhance_array(
        None, gray, EnhanceOptions(mode="ocr_clean", deskew=False), time.monotonic() + 10
    )
    assert blank_clean is False
    assert clean.ndim == 2
    assert clean.dtype == np.uint8

    bw, _, blank_bw = engine._enhance_array(
        None, gray, EnhanceOptions(mode="bw_print", deskew=False), time.monotonic() + 10
    )
    assert blank_bw is False
    assert bw.ndim == 2
    assert set(np.unique(bw)).issubset({0, 255})

    blank_gray = np.full((300, 300), 250, dtype=np.uint8)
    blank_out, angle, is_blank = engine._enhance_array(
        None, blank_gray, EnhanceOptions(mode="ocr_clean"), time.monotonic() + 5
    )
    assert is_blank is True
    assert angle == 0.0
    assert blank_out.min() == 255

    with pytest.raises(AssertionError):
        engine._enhance_array(
            None, gray, EnhanceOptions(mode="color_clean", deskew=False), time.monotonic() + 5
        )
    with pytest.raises(AssertionError):
        engine._enhance_array(
            None, blank_gray, EnhanceOptions(mode="color_clean"), time.monotonic() + 5
        )


def _shadowed_a4_gray() -> np.ndarray:
    gray = _a4_text_gray(0.0).astype(np.float32)
    gradient = np.linspace(0.35, 1.0, gray.shape[1], dtype=np.float32)[None, :]
    return np.clip(gray * gradient, 0, 255).astype(np.uint8)


def test_normalize_illumination_avoids_percentile_and_handles_edge_cases(monkeypatch):
    def fail_percentile(*args, **kwargs):
        raise AssertionError("np.percentile must not be called in _normalize_illumination")

    monkeypatch.setattr(engine.np, "percentile", fail_percentile)

    shadowed = _shadowed_text_gray()
    normalized = engine._normalize_illumination(shadowed)
    assert normalized.shape == shadowed.shape
    assert normalized.dtype == np.uint8
    assert normalized[:, -250:].mean() > 245

    empty = np.empty((0, 0), dtype=np.uint8)
    empty_out = engine._normalize_illumination(empty)
    assert empty_out.shape == (0, 0)
    assert empty_out.dtype == np.uint8

    single_white = np.full((1, 1), 255, dtype=np.uint8)
    assert engine._normalize_illumination(single_white)[0, 0] == 255

    # Low-contrast scanner grain must not be stretched (high - low < 40 and low >= 220).
    rng = np.random.default_rng(42)
    grain = np.clip(245 + rng.normal(0, 2.0, (400, 400)), 230, 255).astype(np.uint8)
    grain_out = engine._normalize_illumination(grain)
    assert int(grain_out.min()) > 220


def test_normalize_illumination_matches_legacy_within_one_level():
    shadowed = _shadowed_a4_gray()
    legacy = _legacy_normalize_illumination(shadowed)
    new = engine._normalize_illumination(shadowed)

    max_diff = int(np.max(np.abs(new.astype(np.int16) - legacy.astype(np.int16))))
    assert max_diff <= 1


def benchmark_render_and_normalize(*, pages: int = 1, repeats: int = 3) -> dict[str, float]:
    """Repeatable before-and-after benchmark for csGRAY render + histogram LUT normalization."""
    engine.cv2.setNumThreads(1)
    buf = io.BytesIO()
    Image.fromarray(_shadowed_a4_gray()).save(buf, format="PNG")
    pdf_bytes = _scan_pdf(buf.getvalue(), pages=pages)
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        baseline_runs_ms: list[float] = []
        new_runs_ms: list[float] = []
        for _ in range(repeats):
            t0 = time.perf_counter()
            for page in doc:
                _, gray = _legacy_render_gray(page, 300)
                _legacy_normalize_illumination(gray)
            baseline_runs_ms.append((time.perf_counter() - t0) * 1000.0)

            t0 = time.perf_counter()
            for page in doc:
                _, gray = engine._render_gray(page, 300, include_rgb=False)
                engine._normalize_illumination(gray)
            new_runs_ms.append((time.perf_counter() - t0) * 1000.0)
    finally:
        doc.close()

    baseline_median_ms = statistics.median(baseline_runs_ms)
    new_median_ms = statistics.median(new_runs_ms)
    reduction_pct = (
        ((baseline_median_ms - new_median_ms) / baseline_median_ms) * 100.0
        if baseline_median_ms > 0
        else 0.0
    )
    return {
        "pages": float(pages),
        "baseline_median_ms": baseline_median_ms,
        "new_median_ms": new_median_ms,
        "baseline_per_page_ms": baseline_median_ms / pages,
        "new_per_page_ms": new_median_ms / pages,
        "reduction_pct": reduction_pct,
    }


def test_render_and_normalize_benchmark_runs_and_reports():
    # Structural smoke only: wall-clock ratios flake on loaded runners, so the
    # threshold lives in the manual harness (benchmark_render_and_normalize), not CI.
    result = benchmark_render_and_normalize(pages=1, repeats=3)
    assert result["pages"] == 1.0
    assert result["baseline_median_ms"] > 0
    assert result["new_median_ms"] > 0
    assert result["new_per_page_ms"] > 0


def test_enhance_scan_path_uses_lightweight_save_flags(tmp_path, monkeypatch):
    source = tmp_path / "scan.pdf"
    output = tmp_path / "enhanced.pdf"
    source.write_bytes(_scan_pdf(_raster_text("LIGHTWEIGHT SAVE")))

    seen: list[dict[str, object]] = []
    orig_save = pymupdf.Document.save

    def spy_save(self, *args, **kwargs):
        seen.append(dict(kwargs))
        return orig_save(self, *args, **kwargs)

    monkeypatch.setattr(pymupdf.Document, "save", spy_save)

    metrics = engine.enhance_scan_path(
        str(source), str(output), options=EnhanceOptions(mode="ocr_clean", dpi=150)
    )

    assert metrics["pages_processed"] == 1
    assert len(seen) == 1
    assert seen[0]["garbage"] == 0
    assert seen[0]["deflate"] is True
    assert seen[0]["deflate_images"] is False
    assert seen[0]["clean"] is False


@pytest.mark.parametrize("mode", ["ocr_clean", "bw_print", "color_clean"])
def test_enhance_scan_save_flags_preserve_pixels_and_digital_text(tmp_path, monkeypatch, mode):
    source = tmp_path / f"mixed_{mode}.pdf"
    new_output = tmp_path / f"mixed_{mode}_new.pdf"
    legacy_output = tmp_path / f"mixed_{mode}_legacy.pdf"
    source.write_bytes(_pdf_with_digital_and_scan())

    options = EnhanceOptions(mode=mode, dpi=150)
    new_metrics = engine.enhance_scan_path(str(source), str(new_output), options=options)

    orig_save = pymupdf.Document.save

    def legacy_save(self, filename, *args, **kwargs):
        kwargs.update(
            {
                "garbage": 3,
                "deflate": True,
                "deflate_images": True,
                "clean": True,
            }
        )
        return orig_save(self, filename, *args, **kwargs)

    monkeypatch.setattr(pymupdf.Document, "save", legacy_save)
    legacy_metrics = engine.enhance_scan_path(str(source), str(legacy_output), options=options)

    assert new_metrics == legacy_metrics

    with pymupdf.open(new_output) as new_doc, pymupdf.open(legacy_output) as legacy_doc:
        assert new_doc.page_count == legacy_doc.page_count == 2
        assert new_doc[0].get_text() == legacy_doc[0].get_text()
        assert "DIGITAL PAGE STAYS SELECTABLE" in new_doc[0].get_text()

        for page_index in range(new_doc.page_count):
            new_pix = new_doc[page_index].get_pixmap(dpi=150, alpha=False)
            legacy_pix = legacy_doc[page_index].get_pixmap(dpi=150, alpha=False)
            assert (new_pix.width, new_pix.height, new_pix.n) == (
                legacy_pix.width,
                legacy_pix.height,
                legacy_pix.n,
            )
            new_arr = np.frombuffer(new_pix.samples, dtype=np.uint8)
            legacy_arr = np.frombuffer(legacy_pix.samples, dtype=np.uint8)
            assert np.array_equal(new_arr, legacy_arr)


def benchmark_temporary_pdf_save(
    *, pages: int = 10, repeats: int = 3, mode: str = "ocr_clean"
) -> dict[str, float]:
    """Repeatable before-and-after benchmark for temporary scan PDF save flags."""
    import tempfile
    from pathlib import Path

    engine.cv2.setNumThreads(1)
    options = EnhanceOptions(mode=mode, dpi=300)
    gray = _shadowed_a4_gray()
    rgb = np.repeat(gray[:, :, None], 3, axis=2) if mode == "color_clean" else None
    base_enhanced, _, _ = engine._enhance_array(rgb, gray, options, time.monotonic() + 30)
    encoded_pages: list[bytes] = []
    for idx in range(pages):
        # Give each page a distinct image stream so PyMuPDF cannot deduplicate XObjects.
        page_array = base_enhanced.copy()
        page_array[0:8, 0:8] = (idx * 7) % 256
        encoded_pages.append(engine._encode_page(page_array, options))

    def _build_output_doc() -> pymupdf.Document:
        doc = pymupdf.open()
        for encoded in encoded_pages:
            page = doc.new_page(width=595, height=842)
            page.insert_image(page.rect, stream=encoded)
        return doc

    baseline_runs_ms: list[float] = []
    new_runs_ms: list[float] = []
    baseline_bytes = 0
    new_bytes = 0

    with tempfile.TemporaryDirectory() as tmp_dir:
        base_path = Path(tmp_dir) / "baseline.pdf"
        new_path = Path(tmp_dir) / "lightweight.pdf"
        for _ in range(repeats):
            doc = _build_output_doc()
            try:
                t0 = time.perf_counter()
                doc.save(
                    str(base_path),
                    garbage=3,
                    deflate=True,
                    deflate_images=True,
                    clean=True,
                )
                baseline_runs_ms.append((time.perf_counter() - t0) * 1000.0)
                baseline_bytes = base_path.stat().st_size
            finally:
                doc.close()

            doc = _build_output_doc()
            try:
                t0 = time.perf_counter()
                doc.save(
                    str(new_path),
                    garbage=0,
                    deflate=True,
                    deflate_images=False,
                    clean=False,
                )
                new_runs_ms.append((time.perf_counter() - t0) * 1000.0)
                new_bytes = new_path.stat().st_size
            finally:
                doc.close()

    baseline_median_ms = statistics.median(baseline_runs_ms)
    new_median_ms = statistics.median(new_runs_ms)
    reduction_pct = (
        ((baseline_median_ms - new_median_ms) / baseline_median_ms) * 100.0
        if baseline_median_ms > 0
        else 0.0
    )
    return {
        "pages": float(pages),
        "baseline_median_ms": baseline_median_ms,
        "new_median_ms": new_median_ms,
        "baseline_per_page_ms": baseline_median_ms / pages,
        "new_per_page_ms": new_median_ms / pages,
        "reduction_pct": reduction_pct,
        "baseline_bytes": float(baseline_bytes),
        "new_bytes": float(new_bytes),
        "size_delta_bytes": float(new_bytes - baseline_bytes),
    }


def test_temporary_pdf_save_benchmark_runs_and_reports():
    # Structural smoke only: wall-clock ratios flake on loaded runners, so the
    # threshold lives in the manual harness (benchmark_temporary_pdf_save), not CI.
    result = benchmark_temporary_pdf_save(pages=1, repeats=3)
    assert result["pages"] == 1.0
    assert result["baseline_median_ms"] > 0
    assert result["new_median_ms"] > 0
    assert result["new_per_page_ms"] > 0
    assert result["baseline_bytes"] > 0
    assert result["new_bytes"] > 0
