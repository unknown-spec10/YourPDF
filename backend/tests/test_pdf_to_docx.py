"""PDF-to-Word tests: digital PDFs, scans, existing OCR layers, mixed and unreadable scans."""

import importlib.util
import io
import os
import shutil
import sys

import pytest


def _has_ocr_tools() -> bool:
    return (
        shutil.which("tesseract") is not None and importlib.util.find_spec("ocrmypdf") is not None
    )


requires_ocr = pytest.mark.skipif(
    not _has_ocr_tools(), reason="tesseract and/or ocrmypdf are not installed"
)


@pytest.fixture(autouse=True)
def _ocrmypdf_script_on_path(monkeypatch):
    """venv console scripts are not on PATH when pytest is run as ``python -m pytest``."""
    scripts = os.path.dirname(sys.executable)
    monkeypatch.setenv("PATH", scripts + os.pathsep + os.environ.get("PATH", ""))


def _make_digital_pdf(text: str = "Digital report content for PDF to Word 2026") -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.setFont("Helvetica", 18)
    c.drawString(72, 700, text)
    c.showPage()
    c.save()
    return buf.getvalue()


def _make_blank_pdf() -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.showPage()
    c.save()
    return buf.getvalue()


def _make_scan_pdf(text: str = "Scanned page hello world 2026") -> bytes:
    """Rasterize a text PDF into an image-only PDF (no text layer)."""
    import pymupdf
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.setFont("Helvetica", 24)
    c.drawString(72, 700, text)
    c.showPage()
    c.save()

    source = pymupdf.open(stream=buf.getvalue(), filetype="pdf")
    pixmap = source[0].get_pixmap(dpi=200)
    source.close()

    scan = pymupdf.open()
    page = scan.new_page(width=612, height=792)
    page.insert_image(page.rect, stream=pixmap.tobytes("png"))
    data = scan.tobytes()
    scan.close()
    return data


def _make_mixed_pdf(text: str = "Digital page text") -> bytes:
    """One page with a real text layer plus one image-only page (no OCR layer)."""
    import pymupdf
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.setFont("Helvetica", 24)
    c.drawString(72, 700, text)
    c.showPage()
    c.save()

    source = pymupdf.open(stream=buf.getvalue(), filetype="pdf")
    pixmap = source[0].get_pixmap(dpi=150)
    source.close()

    mixed = pymupdf.open()
    digital = mixed.new_page(width=612, height=792)
    digital.insert_text((72, 700), text, fontsize=24)
    scanned = mixed.new_page(width=612, height=792)
    scanned.insert_image(scanned.rect, stream=pixmap.tobytes("png"))
    data = mixed.tobytes()
    mixed.close()
    return data


def _docx_text(data: bytes) -> str:
    from docx import Document

    return "\n".join(p.text for p in Document(io.BytesIO(data)).paragraphs)


def _make_docx_bytes(text: str | None = "OCR output") -> bytes:
    from docx import Document

    buf = io.BytesIO()
    document = Document()
    if text:
        document.add_paragraph(text)
    document.save(buf)
    return buf.getvalue()


def _install_fake_convert_worker(
    monkeypatch,
    *,
    docx_text: str | None = "OCR output",
    seen: dict | None = None,
):
    """Stub only the ``convert`` worker action so OCR/preprocess orchestration tests stay fast."""
    import tempfile
    from pathlib import Path

    from app.tasks.pdf import text as text_tasks
    from app.workers import pdf_docx_worker
    from app.workers.runner import WorkerRun

    def fake_worker(module, request, **kwargs):
        assert module == "app.workers.pdf_docx_worker"
        action = request.get("action")
        if action == "layout":
            result = pdf_docx_worker._handler(request, Path(tempfile.gettempdir()))
            return WorkerRun(payload={"version": 1, "ok": True, **result})
        if action == "validate_images":
            pdf_docx_worker._open_and_validate_images(str(request["input_path"]))
            return WorkerRun(payload={"version": 1, "ok": True, "validated": True})
        if action == "convert":
            if seen is not None:
                seen["converter_ocr"] = request.get("converter_ocr")
                seen["convert_input_path"] = request.get("input_path")
            work_dir = Path(tempfile.mkdtemp(prefix="test_docx_worker_"))
            out_path = work_dir / "output.docx"
            out_path.write_bytes(_make_docx_bytes(docx_text))
            return WorkerRun(
                payload={"version": 1, "ok": True, "artifacts": {"docx": "output.docx"}},
                file_paths={"docx": out_path},
                work_dir=work_dir,
            )
        raise AssertionError(f"Unexpected worker action: {action!r}")

    monkeypatch.setattr(text_tasks, "run_json_worker", fake_worker)


def _post(client, pdf_bytes: bytes, name: str = "doc.pdf", data=None):
    return client.post(
        "/api/pdf-to-docx",
        files={"file": (name, pdf_bytes, "application/pdf")},
        data=data,
    )


def test_docx_has_text_counts_table_content(tmp_path):
    from docx import Document

    from app.tasks.pdf import _docx_has_text

    table_doc = Document()
    table = table_doc.add_table(rows=1, cols=1)
    table.cell(0, 0).text = "Table-only content"
    table_path = tmp_path / "table_only.docx"
    table_doc.save(str(table_path))
    assert _docx_has_text(str(table_path)) is True

    empty_doc = Document()
    empty_doc.add_paragraph()
    empty_path = tmp_path / "empty.docx"
    empty_doc.save(str(empty_path))
    assert _docx_has_text(str(empty_path)) is False


def test_missing_ocr_tool_returns_friendly_500(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    def _raise_missing(*args, **kwargs):
        raise FileNotFoundError(2, "The system cannot find the file specified")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _raise_missing)

    response = _post(client, _make_scan_pdf(), name="scan.pdf")

    assert response.status_code == 500
    assert response.json()["detail"] == (
        "OCR is required to convert this scanned PDF, but the OCR tool could not be "
        "started on this machine."
    )


def test_digital_pdf_uses_text_layer(client):
    response = _post(client, _make_digital_pdf())

    assert response.status_code == 200
    assert 'filename="converted_doc.docx"' in response.headers["content-disposition"]
    text = _docx_text(response.content)
    assert len(text) > 0
    assert response.headers["x-ocr-applied"] == "0"
    assert "x-job-notice" not in response.headers


@requires_ocr
def test_existing_ocr_layer_is_reused(client, tmp_path):
    from app.tasks.pdf import _run_ocrmypdf

    scan_path = tmp_path / "scan.pdf"
    ocr_path = tmp_path / "scan_ocr.pdf"
    scan_path.write_bytes(_make_scan_pdf())
    _run_ocrmypdf(str(scan_path), str(ocr_path))

    response = _post(client, ocr_path.read_bytes(), name="scan_ocr.pdf")

    assert response.status_code == 200
    text = _docx_text(response.content)
    assert len(text) > 0
    assert response.headers["x-ocr-applied"] == "0"


@requires_ocr
def test_raw_scan_is_ocred_automatically(client):
    response = _post(client, _make_scan_pdf(), name="scan.pdf")

    assert response.status_code == 200
    text = _docx_text(response.content)
    assert len(text) > 0
    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-job-notice"]


@requires_ocr
def test_raw_scan_preprocess_returns_cleanup_metrics(client):
    response = _post(
        client,
        _make_scan_pdf(),
        name="scan.pdf",
        data={"preprocess": "true"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-enhance-mode"] == "ocr_clean"
    assert response.headers["x-pages-processed"] == "1"
    assert response.headers["x-pages-skipped-digital"] == "0"
    assert response.headers["x-max-deskew-deg"] == "0.00"
    assert len(_docx_text(response.content)) > 0


def test_preprocess_passes_lossless_flag_to_ocr(tmp_path, monkeypatch):
    from pathlib import Path

    import app.tasks.pdf.enhance_scan.task as enhance_task
    from app.tasks.pdf import ocr as ocr_tasks, text as text_tasks
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    scan_path = tmp_path / "scan.pdf"
    scan_path.write_bytes(_make_scan_pdf())
    seen = {}

    def fake_enhance(path, *, options, keep_input=False):
        return EnhanceScanResult(
            data=_make_digital_pdf("cleaned scan"),
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=0,
            max_deskew_deg=0.0,
            signatures_invalidated=False,
        )

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["language"] = language
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_digital_pdf("OCR output"))

    monkeypatch.setattr(enhance_task, "enhance_scan_task", fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="OCR output")

    result = text_tasks.pdf_to_docx_task(str(scan_path), preprocess=True)
    try:
        assert result.cleanup_applied is True
        assert result.pages_processed == 1
        assert seen["lossless"] is True
        assert seen["language"] == "eng"
        assert seen["ocr_mode"] == "skip"
    finally:
        result.cleanup()


def test_cleanup_limit_falls_back_to_original(tmp_path, monkeypatch):
    from pathlib import Path

    import app.tasks.pdf.enhance_scan.task as enhance_task
    from app.errors import DomainError
    from app.tasks.pdf import ocr as ocr_tasks, text as text_tasks

    scan_path = tmp_path / "scan.pdf"
    scan_path.write_bytes(_make_scan_pdf())
    seen = {}

    def fake_enhance(path, *, options, keep_input=False):
        raise DomainError("too many scanned pages", status_code=400)

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["input"] = input_path
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_digital_pdf("OCR output"))

    monkeypatch.setattr(enhance_task, "enhance_scan_task", fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="OCR output")

    result = text_tasks.pdf_to_docx_task(str(scan_path))
    try:
        assert result.cleanup_skipped is True
        assert result.cleanup_applied is False
        assert Path(seen["input"]).resolve() == scan_path.resolve()
        assert seen["lossless"] is False
    finally:
        result.cleanup()


def test_cleanup_skipped_emits_notice(client, monkeypatch):
    import app.routers.pdf as pdf_router
    from app.tasks.pdf.text import PdfToDocxResult

    monkeypatch.setattr(
        pdf_router,
        "pdf_to_docx_task",
        lambda *args, **kwargs: PdfToDocxResult(
            data=b"PK fake docx",
            download_name="converted_scan.docx",
            ocr_applied=True,
            notice="OCR ran automatically.",
            cleanup_skipped=True,
        ),
    )

    response = _post(client, _make_scan_pdf(), name="scan.pdf")

    assert response.status_code == 200
    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-job-code"] == "CLEANUP_SKIPPED"
    assert "x-enhance-mode" not in response.headers


def test_digital_pdf_ignores_preprocess(client):
    response = _post(
        client,
        _make_digital_pdf(),
        data={"preprocess": "true"},
    )

    assert response.status_code == 200
    assert response.headers["x-ocr-applied"] == "0"
    assert "x-enhance-mode" not in response.headers


def test_invalid_preprocess_flag_is_400(client):
    response = _post(client, _make_digital_pdf(), data={"preprocess": "maybe"})

    assert response.status_code == 400
    detail = response.json()["detail"].lower()
    assert "scan cleanup" in detail
    assert "preprocess" not in detail


@requires_ocr
def test_blank_scan_returns_422(client):
    response = _post(client, _make_blank_pdf(), name="blank.pdf")

    assert response.status_code == 422
    # Auto mode OCRs the blank scan first, so the detail is the mode-aware OCR-ran wording.
    assert "produced no readable text" in response.json()["detail"]
    assert not response.content.startswith(b"PK")


def test_pdf_text_layout_classifies_digital_scan_and_mixed(tmp_path):
    from app.tasks.pdf import _pdf_text_layout

    digital = tmp_path / "digital.pdf"
    digital.write_bytes(_make_digital_pdf())
    blank = tmp_path / "blank.pdf"
    blank.write_bytes(_make_blank_pdf())
    mixed = tmp_path / "mixed.pdf"
    mixed.write_bytes(_make_mixed_pdf())

    assert _pdf_text_layout(str(digital)) == "digital"
    assert _pdf_text_layout(str(blank)) == "scan"
    assert _pdf_text_layout(str(mixed)) == "mixed"


@requires_ocr
def test_pdf_text_layout_detects_existing_ocr_layer(tmp_path):
    from app.tasks.pdf import _pdf_text_layout, _run_ocrmypdf

    scan_path = tmp_path / "scan.pdf"
    scan_path.write_bytes(_make_scan_pdf())
    ocr_path = tmp_path / "scan_ocr.pdf"
    _run_ocrmypdf(str(scan_path), str(ocr_path))

    # OCR output carries the recognised text as an invisible layer, not visible text.
    assert _pdf_text_layout(str(ocr_path)) == "ocr"


def test_mixed_pdf_keeps_scanned_pages_as_images_when_ocr_off(client, monkeypatch):
    """In ocr_mode=off, the mixed branch converts without OCR and keeps scanned pages as images."""
    from app.tasks.pdf import ocr as ocr_tasks

    called = False

    def fail_if_called(*args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("OCR should not run when ocr_mode=off")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fail_if_called)

    response = _post(client, _make_mixed_pdf(), name="mixed.pdf", data={"ocr_mode": "off"})

    assert response.status_code == 200
    assert called is False
    assert response.headers["x-ocr-applied"] == "0"
    notice = response.headers.get("x-job-notice", "")
    assert "page images" in notice
    assert "Digital page text" in _docx_text(response.content)


def test_mixed_pdf_auto_mode_runs_skip_ocr_with_language(client, monkeypatch):
    """In auto mode, mixed PDFs run _run_ocrmypdf with ocr_mode=skip and requested language."""
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks

    seen = {}

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["language"] = language
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_digital_pdf("Digital and OCR text"))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="Digital and OCR text", seen=seen)

    response = _post(
        client,
        _make_mixed_pdf(),
        name="mixed.pdf",
        data={"language": "deu+eng", "ocr_mode": "auto", "preprocess": "false"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"
    assert seen["language"] == "deu+eng"
    assert seen["ocr_mode"] == "skip"
    assert seen["lossless"] is False
    assert seen["converter_ocr"] == 2


def test_always_mode_forces_ocr_on_digital_pdf(client, monkeypatch):
    """In always mode, OCR runs with ocr_mode=force even on a digital PDF."""
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks

    seen = {}

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["language"] = language
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_digital_pdf("Forced OCR output"))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="Forced OCR output", seen=seen)

    response = _post(
        client,
        _make_digital_pdf(),
        name="digital.pdf",
        data={"language": "fra", "ocr_mode": "always", "preprocess": "false"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"
    assert seen["language"] == "fra"
    assert seen["ocr_mode"] == "force"
    assert seen["converter_ocr"] == 2


def test_mixed_auto_with_preprocess_runs_cleanup_then_ocr(client, monkeypatch):
    """Mixed + auto + preprocess=true: cleanup runs first (lossless OCR), OCR_APPLIED code set."""
    from pathlib import Path

    import app.tasks.pdf.enhance_scan.task as enhance_task
    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan.task import EnhanceScanResult

    seen = {}

    def fake_enhance(path, *, options, keep_input=False):
        seen["enhance_called"] = True
        return EnhanceScanResult(
            data=_make_mixed_pdf(),
            mode="ocr_clean",
            pages_processed=1,
            pages_skipped_digital=1,
            max_deskew_deg=0.0,
            signatures_invalidated=False,
        )

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_digital_pdf("Digital and OCR text"))

    monkeypatch.setattr(enhance_task, "enhance_scan_task", fake_enhance)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="Digital and OCR text")

    response = _post(
        client,
        _make_mixed_pdf(),
        name="mixed.pdf",
        data={"ocr_mode": "auto", "preprocess": "true"},
    )

    assert response.status_code == 200, response.text
    assert seen["enhance_called"] is True
    assert seen["lossless"] is True
    assert seen["ocr_mode"] == "skip"
    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-job-code"] == "OCR_APPLIED"


def test_always_mode_rejects_preprocess_combination(client, monkeypatch):
    """Always (forced) OCR cannot be combined with scan cleanup, matching standalone OCR."""
    from app.tasks.pdf import ocr as ocr_tasks

    def fail_if_called(*args, **kwargs):
        raise AssertionError("No OCR/cleanup should run for a rejected option combination")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fail_if_called)

    response = _post(
        client,
        _make_digital_pdf(),
        name="digital.pdf",
        data={"ocr_mode": "always", "preprocess": "true"},
    )

    assert response.status_code == 400
    assert "Always OCR" in response.json()["detail"]

    # Default preprocess is true, so omitting it with Always OCR is also rejected.
    response_default = _post(
        client,
        _make_digital_pdf(),
        name="digital.pdf",
        data={"ocr_mode": "always"},
    )
    assert response_default.status_code == 400


def test_always_mode_with_preprocess_off_runs_forced_ocr(client, monkeypatch):
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks

    seen: dict[str, object] = {}

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        seen["lossless"] = lossless
        seen["ocr_mode"] = ocr_mode
        Path(output_path).write_bytes(_make_digital_pdf("Forced OCR output"))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="Forced OCR output")

    response = _post(
        client,
        _make_digital_pdf(),
        name="digital.pdf",
        data={"ocr_mode": "always", "preprocess": "false"},
    )

    assert response.status_code == 200, response.text
    assert seen["lossless"] is False
    assert seen["ocr_mode"] == "force"


def test_ocr_timeout_returns_504(client, monkeypatch):
    import subprocess

    from app.tasks.pdf import ocr as ocr_tasks

    def _raise_timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(cmd="ocrmypdf", timeout=60)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _raise_timeout)

    response = _post(
        client,
        _make_scan_pdf(),
        name="scan.pdf",
        data={"preprocess": "false"},
    )
    assert response.status_code == 504
    assert "timed out" in response.json()["detail"]


def test_task_rejects_preprocess_with_always_ocr(tmp_path):
    from app.errors import InvalidRequest
    from app.tasks.pdf import text as text_tasks

    source = tmp_path / "digital.pdf"
    source.write_bytes(_make_digital_pdf())
    with pytest.raises(InvalidRequest, match="Always OCR"):
        text_tasks.pdf_to_docx_task(str(source), ocr_mode="always", preprocess=True)


def test_off_mode_ignores_invalid_language(client, monkeypatch):
    """With OCR off the language value is never read, so an invalid one must not 400."""
    from app.tasks.pdf import ocr as ocr_tasks

    def fail_if_called(*args, **kwargs):
        raise AssertionError("OCR should not run when ocr_mode=off")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fail_if_called)

    response = _post(
        client,
        _make_mixed_pdf(),
        name="mixed.pdf",
        data={"ocr_mode": "off", "language": "notalang"},
    )
    assert response.status_code == 200


def test_always_mode_422_detail_says_ocr_ran(client, monkeypatch):
    """Forced OCR that yields no text gets the mode-aware 422 detail, not the scan advice."""
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        Path(output_path).write_bytes(_make_digital_pdf("anything"))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text=None)

    response = _post(
        client,
        _make_digital_pdf(),
        name="digital.pdf",
        data={"ocr_mode": "always", "preprocess": "false"},
    )
    assert response.status_code == 422
    assert "OCR ran on this PDF but produced no readable text" in response.json()["detail"]


def test_task_rejects_invalid_language_before_ocr(tmp_path, monkeypatch):
    """Direct task callers hit the same closed-registry gate as the router."""
    from app.errors import InvalidRequest
    from app.tasks.pdf import ocr as ocr_tasks, text as text_tasks

    def fail_if_called(*args, **kwargs):
        raise AssertionError("OCR must not run with an invalid language")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fail_if_called)
    source = tmp_path / "digital.pdf"
    source.write_bytes(_make_digital_pdf())

    with pytest.raises(InvalidRequest):
        text_tasks.pdf_to_docx_task(str(source), language="notalang", ocr_mode="always")


def test_off_mode_skips_ocr_and_returns_422_on_unreadable_scan(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    def fail_if_called(*args, **kwargs):
        raise AssertionError("OCR must not run when ocr_mode=off")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fail_if_called)

    response = _post(
        client,
        _make_scan_pdf(),
        name="scan.pdf",
        data={"ocr_mode": "off"},
    )

    assert response.status_code == 422
    assert "could not read any text" in response.json()["detail"]


@pytest.mark.parametrize(
    "data",
    [
        {"language": "notalang"},
        {"language": "eng+deu+fra+spa"},
        {"ocr_mode": "invalid"},
    ],
)
def test_invalid_language_or_ocr_mode_returns_400(client, data):
    response = _post(client, _make_digital_pdf(), data=data)
    assert response.status_code == 400


def test_always_mode_skips_pdf_text_layout(tmp_path, monkeypatch):
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks, text as text_tasks

    source = tmp_path / "digital.pdf"
    source.write_bytes(_make_digital_pdf())

    def fail_layout(*args, **kwargs):
        raise AssertionError("_pdf_text_layout must not be called when ocr_mode=always")

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        assert ocr_mode == "force"
        Path(output_path).write_bytes(_make_digital_pdf("Forced OCR output"))

    monkeypatch.setattr(text_tasks, "_pdf_text_layout", fail_layout)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    _install_fake_convert_worker(monkeypatch, docx_text="Forced OCR output")

    result = text_tasks.pdf_to_docx_task(
        str(source),
        preprocess=False,
        ocr_mode="always",
    )
    try:
        assert result.ocr_applied is True
        assert result.notice == "OCR was forced on all pages before converting to Word."
    finally:
        result.artifact.cleanup()


def test_pdf_text_layout_exits_early_on_mixed_pdf(tmp_path, monkeypatch):
    import pymupdf

    from app.workers import pdf_docx_worker

    pdf_path = tmp_path / "mixed_many.pdf"
    doc = pymupdf.open()
    try:
        # Page 0: digital, Page 1: blank/scan, Pages 2..9: digital
        p0 = doc.new_page(width=400, height=400)
        p0.insert_text((72, 72), "Digital page 0", fontsize=14)
        doc.new_page(width=400, height=400)
        for i in range(2, 10):
            p = doc.new_page(width=400, height=400)
            p.insert_text((72, 72), f"Digital page {i}", fontsize=14)
        doc.save(pdf_path)
    finally:
        doc.close()

    real_flags = pdf_docx_worker.page_text_flags
    inspected: list[int] = []

    def tracking_flags(page):
        inspected.append(page.number)
        return real_flags(page)

    monkeypatch.setattr(pdf_docx_worker, "page_text_flags", tracking_flags)

    result = pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(pdf_path)},
        tmp_path,
    )
    assert result["layout"] == "mixed"
    assert inspected == [0, 1]


def test_pdf_text_layout_preserves_all_classifications(tmp_path):
    import pymupdf

    from app.tasks.pdf import text as text_tasks

    digital_path = tmp_path / "digital.pdf"
    digital_path.write_bytes(_make_digital_pdf())
    assert text_tasks._pdf_text_layout(str(digital_path)) == "digital"

    scan_path = tmp_path / "scan.pdf"
    scan_path.write_bytes(_make_scan_pdf())
    assert text_tasks._pdf_text_layout(str(scan_path)) == "scan"

    mixed_path = tmp_path / "mixed.pdf"
    mixed_path.write_bytes(_make_mixed_pdf())
    assert text_tasks._pdf_text_layout(str(mixed_path)) == "mixed"

    ocr_path = tmp_path / "ocr.pdf"
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_text((72, 72), "Hidden OCR text", fontsize=14, render_mode=3)
        doc.save(ocr_path)
    finally:
        doc.close()
    assert text_tasks._pdf_text_layout(str(ocr_path)) == "ocr"


def test_pdf_text_layout_with_scanned_pages_classifications_and_fallback(tmp_path):
    import pymupdf

    from app.tasks.pdf import text as text_tasks
    from app.workers import pdf_docx_worker

    # Full scan (3 blank/scanned pages)
    scan_path = tmp_path / "full_scan.pdf"
    doc = pymupdf.open()
    try:
        for _ in range(3):
            doc.new_page(width=400, height=400)
        doc.save(scan_path)
    finally:
        doc.close()
    assert pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(scan_path), "include_scanned_pages": True},
        tmp_path,
    ) == {
        "layout": "scan",
        "images_validated": False,
        "scanned_pages": [0, 1, 2],
    }
    assert text_tasks._pdf_text_layout_with_scanned_pages(str(scan_path)) == ("scan", [0, 1, 2])

    # Digital PDF
    digital_path = tmp_path / "digital.pdf"
    digital_path.write_bytes(_make_digital_pdf())
    assert text_tasks._pdf_text_layout_with_scanned_pages(str(digital_path)) == ("digital", [])

    # Already-OCR'd hidden-text PDF
    ocr_path = tmp_path / "ocr.pdf"
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_text((72, 72), "Hidden OCR text", fontsize=14, render_mode=3)
        doc.save(ocr_path)
    finally:
        doc.close()
    assert text_tasks._pdf_text_layout_with_scanned_pages(str(ocr_path)) == ("ocr", [])

    # Mixed PDF: page 0 digital, page 1 scan, page 2 hidden OCR, page 3 digital, page 4 scan
    mixed_path = tmp_path / "mixed_all.pdf"
    doc = pymupdf.open()
    try:
        p0 = doc.new_page(width=400, height=400)
        p0.insert_text((72, 72), "Digital 0", fontsize=14)
        doc.new_page(width=400, height=400)
        p2 = doc.new_page(width=400, height=400)
        p2.insert_text((72, 72), "Hidden OCR 2", fontsize=14, render_mode=3)
        p3 = doc.new_page(width=400, height=400)
        p3.insert_text((72, 72), "Digital 3", fontsize=14)
        doc.new_page(width=400, height=400)
        doc.save(mixed_path)
    finally:
        doc.close()
    assert pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(mixed_path), "include_scanned_pages": True},
        tmp_path,
    ) == {
        "layout": "mixed",
        "images_validated": False,
        "scanned_pages": [1, 4],
    }
    assert text_tasks._pdf_text_layout_with_scanned_pages(str(mixed_path)) == ("mixed", [1, 4])

    # Corrupt/unreadable file falls back to ("digital", [])
    corrupt_path = tmp_path / "corrupt.pdf"
    corrupt_path.write_bytes(b"not a valid pdf")
    assert pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(corrupt_path), "include_scanned_pages": True},
        tmp_path,
    ) == {
        "layout": "digital",
        "images_validated": False,
        "scanned_pages": [],
    }


def test_layout_worker_handler_early_exit_vs_include_scanned_pages(tmp_path, monkeypatch):
    import pymupdf

    from app.workers import pdf_docx_worker

    pdf_path = tmp_path / "mixed_handler.pdf"
    doc = pymupdf.open()
    try:
        p0 = doc.new_page(width=400, height=400)
        p0.insert_text((72, 72), "Digital page 0", fontsize=14)
        doc.new_page(width=400, height=400)
        for i in range(2, 6):
            p = doc.new_page(width=400, height=400)
            p.insert_text((72, 72), f"Digital page {i}", fontsize=14)
        doc.save(pdf_path)
    finally:
        doc.close()

    real_flags = pdf_docx_worker.page_text_flags
    inspected: list[int] = []

    def tracking_flags(page):
        inspected.append(page.number)
        return real_flags(page)

    monkeypatch.setattr(pdf_docx_worker, "page_text_flags", tracking_flags)

    # Default (include_scanned_pages omitted/False): early exit on mixed, no scanned_pages key
    result_default = pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(pdf_path)},
        tmp_path,
    )
    assert result_default == {"layout": "mixed", "images_validated": False}
    assert inspected == [0, 1]

    # include_scanned_pages=True: scans all pages and returns scanned_pages
    inspected.clear()
    result_with_scanned = pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(pdf_path), "include_scanned_pages": True},
        tmp_path,
    )
    assert result_with_scanned == {
        "layout": "mixed",
        "images_validated": False,
        "scanned_pages": [1],
    }
    assert inspected == [0, 1, 2, 3, 4, 5]


def test_classify_layout_scan_only_skips_texttrace_on_digital_and_ocr_and_detects_scans(
    tmp_path, monkeypatch
):
    import pymupdf
    from PIL import Image

    from app.workers import pdf_docx_worker

    img_buf = io.BytesIO()
    Image.new("RGB", (48, 48), (180, 40, 40)).save(img_buf, format="PNG")
    png_bytes = img_buf.getvalue()

    digital_path = tmp_path / "digital.pdf"
    doc = pymupdf.open()
    try:
        p = doc.new_page(width=400, height=400)
        p.insert_text((72, 72), "Digital selectable text", fontsize=14)
        doc.save(digital_path)
    finally:
        doc.close()

    ocr_path = tmp_path / "ocr.pdf"
    doc = pymupdf.open()
    try:
        p = doc.new_page(width=400, height=400)
        p.insert_image(p.rect, stream=png_bytes)
        p.insert_text((72, 72), "Invisible OCR text layer", fontsize=14, render_mode=3)
        doc.save(ocr_path)
    finally:
        doc.close()

    scan_path = tmp_path / "scan_blank_and_image.pdf"
    doc = pymupdf.open()
    try:
        doc.new_page(width=400, height=400)  # blank page
        p_img = doc.new_page(width=400, height=400)
        p_img.insert_image(p_img.rect, stream=png_bytes)  # image-only page
        doc.save(scan_path)
    finally:
        doc.close()

    def _forbid_page_text_flags(*args, **kwargs):
        raise AssertionError("page_text_flags must not be called when distinguish_ocr=False")

    def _forbid_texttrace(*args, **kwargs):
        raise AssertionError("get_texttrace must not be called on digital or OCR-layered pages")

    monkeypatch.setattr(pdf_docx_worker, "page_text_flags", _forbid_page_text_flags)

    with monkeypatch.context() as m:
        m.setattr(pymupdf.Page, "get_texttrace", _forbid_texttrace)
        assert pdf_docx_worker._classify_pdf_text_layout_with_status(
            str(digital_path),
            distinguish_ocr=False,
        ) == ("digital", False, [])
        assert pdf_docx_worker._classify_pdf_text_layout_with_status(
            str(ocr_path),
            distinguish_ocr=False,
        ) == ("digital", False, [])
        assert pdf_docx_worker._handler(
            {"action": "layout", "input_path": str(ocr_path), "distinguish_ocr": False},
            tmp_path,
        ) == {"layout": "digital", "images_validated": False}

    # Blank and image-only pages are still detected as scanned without calling worker page_text_flags.
    assert pdf_docx_worker._classify_pdf_text_layout_with_status(
        str(scan_path),
        include_scanned_pages=True,
        distinguish_ocr=False,
    ) == ("scan", False, [0, 1])


def test_classify_layout_scan_only_early_exit_and_exact_scanned_pages(tmp_path, monkeypatch):
    import pymupdf

    from app.workers import pdf_docx_worker

    pdf_path = tmp_path / "mixed_scan_only.pdf"
    doc = pymupdf.open()
    try:
        p0 = doc.new_page(width=400, height=400)
        p0.insert_text((72, 72), "Digital 0", fontsize=14)
        doc.new_page(width=400, height=400)  # scanned index 1
        p2 = doc.new_page(width=400, height=400)
        p2.insert_text((72, 72), "Hidden OCR 2", fontsize=14, render_mode=3)
        p3 = doc.new_page(width=400, height=400)
        p3.insert_text((72, 72), "Digital 3", fontsize=14)
        doc.new_page(width=400, height=400)  # scanned index 4
        doc.save(pdf_path)
    finally:
        doc.close()

    real_is_scanned = pdf_docx_worker.page_is_scanned
    inspected: list[int] = []

    def tracking_is_scanned(page):
        inspected.append(page.number)
        return real_is_scanned(page)

    monkeypatch.setattr(pdf_docx_worker, "page_is_scanned", tracking_is_scanned)

    # include_scanned_pages=False: early exits once both non-scanned and scanned pages are seen.
    assert pdf_docx_worker._classify_pdf_text_layout_with_status(
        str(pdf_path),
        include_scanned_pages=False,
        distinguish_ocr=False,
    ) == ("mixed", False, [])
    assert inspected == [0, 1]

    # include_scanned_pages=True: inspects all pages and returns exact scanned indices.
    inspected.clear()
    assert pdf_docx_worker._classify_pdf_text_layout_with_status(
        str(pdf_path),
        include_scanned_pages=True,
        distinguish_ocr=False,
    ) == ("mixed", False, [1, 4])
    assert inspected == [0, 1, 2, 3, 4]

    # Worker handler forwards distinguish_ocr=False and returns scanned_pages when requested.
    inspected.clear()
    assert pdf_docx_worker._handler(
        {
            "action": "layout",
            "input_path": str(pdf_path),
            "include_scanned_pages": True,
            "distinguish_ocr": False,
        },
        tmp_path,
    ) == {
        "layout": "mixed",
        "images_validated": False,
        "scanned_pages": [1, 4],
    }
    assert inspected == [0, 1, 2, 3, 4]


def test_classify_layout_scan_only_treats_hidden_ocr_plus_scan_as_mixed(tmp_path):
    import pymupdf

    from app.workers import pdf_docx_worker

    path = tmp_path / "hidden_plus_scan.pdf"
    doc = pymupdf.open()
    try:
        p0 = doc.new_page(width=200, height=200)
        p0.insert_text((20, 40), "Hidden OCR text", fontsize=12, render_mode=3)
        doc.new_page(width=200, height=200)
        doc.save(str(path))
    finally:
        doc.close()

    assert pdf_docx_worker._classify_pdf_text_layout_with_status(
        str(path), include_scanned_pages=True
    ) == ("ocr", False, [1])
    assert pdf_docx_worker._classify_pdf_text_layout_with_status(
        str(path), include_scanned_pages=True, distinguish_ocr=False
    ) == ("mixed", False, [1])


def test_pdf_to_docx_keeps_distinguish_ocr_true_for_already_ocred_pdf(tmp_path, monkeypatch):
    import pymupdf

    from app.tasks.pdf import text as text_tasks

    ocr_path = tmp_path / "already_ocr.pdf"
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_text((72, 72), "Invisible OCR text", fontsize=14, render_mode=3)
        doc.save(ocr_path)
    finally:
        doc.close()

    seen: dict = {}
    _install_fake_convert_worker(monkeypatch, docx_text="Extracted OCR text", seen=seen)

    result = text_tasks.pdf_to_docx_task(str(ocr_path), ocr_mode="auto", preprocess=False)
    try:
        assert result.ocr_applied is False
        assert seen["converter_ocr"] == 2
    finally:
        result.artifact.cleanup()


def _make_pdf_with_embedded_image(width: int, height: int) -> bytes:
    """Create a 1-page PDF with text and an embedded PNG XObject of the given dimensions."""
    import pymupdf
    from PIL import Image

    img_buf = io.BytesIO()
    Image.new("RGB", (width, height), color=(240, 240, 240)).save(img_buf, format="PNG")
    img_bytes = img_buf.getvalue()

    doc = pymupdf.open()
    try:
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 72), "YourPDF boundary verification marker", fontsize=12)
        page.insert_image(pymupdf.Rect(72, 120, 540, 140), stream=img_bytes)
        return doc.tobytes()
    finally:
        doc.close()


def _make_oversized_mediabox_pdf(width_pt: float = 40_000, height_pt: float = 40_000) -> bytes:
    """Create a 1-page PDF whose MediaBox exceeds MAX_RENDER_PAGE_PIXELS at 150 DPI."""
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=width_pt, height=height_pt)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


@pytest.mark.parametrize("ocr_mode", ["off", "auto", "always"])
def test_v1_rejects_oversized_embedded_image_xobject(client, ocr_mode):
    """An 8001x10 embedded image XObject (> MAX_IMAGE_DIMENSION=8000) must fail with HTTP 400."""
    pdf_bytes = _make_pdf_with_embedded_image(8001, 10)

    response = client.post(
        "/api/v1/pdf-to-docx",
        files={"file": ("oversized.pdf", pdf_bytes, "application/pdf")},
        data={"ocr_mode": ocr_mode, "preprocess": "false"},
    )

    assert response.status_code == 400, response.text
    assert "8000" in response.json()["detail"]


def test_v1_rejects_oversized_mediabox_before_worker(client, monkeypatch):
    """Oversized /MediaBox pages must fail with HTTP 400 before spawning the worker."""
    from app.tasks.pdf import text as text_tasks

    def fail_if_worker_called(*args, **kwargs):
        raise AssertionError("Worker must not be spawned for oversized MediaBox pages")

    monkeypatch.setattr(text_tasks, "run_json_worker", fail_if_worker_called)

    response = client.post(
        "/api/v1/pdf-to-docx",
        files={"file": ("huge_page.pdf", _make_oversized_mediabox_pdf(), "application/pdf")},
        data={"ocr_mode": "off"},
    )

    assert response.status_code == 400, response.text
    assert "pixels" in response.json()["detail"].lower()


def test_v1_valid_control_pdf_returns_200(client):
    """A valid PDF with text and an image within limits converts cleanly via the worker."""
    pdf_bytes = _make_pdf_with_embedded_image(400, 40)

    response = client.post(
        "/api/v1/pdf-to-docx",
        files={"file": ("control.pdf", pdf_bytes, "application/pdf")},
        data={"ocr_mode": "off"},
    )

    assert response.status_code == 200, response.text
    assert "YourPDF boundary verification marker" in _docx_text(response.content)


def test_v1_worker_timeout_propagates_as_504(client, monkeypatch):
    """A WorkerTimeout from pdf_docx_worker must propagate as HTTP 504."""
    from app.tasks.pdf import text as text_tasks
    from app.workers.runner import WorkerTimeout

    def raise_timeout(*args, **kwargs):
        raise WorkerTimeout(
            "Processing timed out, the file may be too complex.",
            code="PROCESSING_TIMEOUT",
        )

    monkeypatch.setattr(text_tasks, "run_json_worker", raise_timeout)

    response = client.post(
        "/api/v1/pdf-to-docx",
        files={"file": ("slow.pdf", _make_digital_pdf(), "application/pdf")},
        data={"ocr_mode": "off"},
    )

    assert response.status_code == 504, response.text
    assert response.json()["code"] == "PROCESSING_TIMEOUT"


def test_post_ocr_oversized_image_is_rejected_by_convert_worker(client, monkeypatch):
    """When OCR runs, the post-OCR PDF must also be checked for oversized embedded images."""
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks

    def fake_ocr_emitting_oversized_image(
        input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"
    ):
        Path(output_path).write_bytes(_make_pdf_with_embedded_image(8001, 10))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr_emitting_oversized_image)

    response = client.post(
        "/api/v1/pdf-to-docx",
        files={"file": ("valid.pdf", _make_digital_pdf(), "application/pdf")},
        data={"ocr_mode": "always", "preprocess": "false"},
    )

    assert response.status_code == 400, response.text
    assert "8000" in response.json()["detail"]


def test_worker_temp_dir_cleaned_up_on_422_empty_docx(tmp_path, monkeypatch):
    """When _docx_has_text fails with 422, the worker temp dir and output.docx are removed."""
    import tempfile
    from pathlib import Path

    from app.errors import InvalidRequest
    from app.tasks.pdf import text as text_tasks
    from app.workers.runner import WorkerRun

    created_dirs: list[Path] = []

    def fake_worker(module, request, **kwargs):
        action = request.get("action")
        if action == "layout":
            return WorkerRun(payload={"version": 1, "ok": True, "layout": "digital"})
        if action == "convert":
            work_dir = Path(tempfile.mkdtemp(prefix="test_docx_cleanup_"))
            created_dirs.append(work_dir)
            out_path = work_dir / "output.docx"
            out_path.write_bytes(_make_docx_bytes(None))
            return WorkerRun(
                payload={"version": 1, "ok": True, "artifacts": {"docx": "output.docx"}},
                file_paths={"docx": out_path},
                work_dir=work_dir,
            )
        raise AssertionError(f"Unexpected action: {action!r}")

    monkeypatch.setattr(text_tasks, "run_json_worker", fake_worker)

    source = tmp_path / "digital.pdf"
    source.write_bytes(_make_digital_pdf())

    with pytest.raises(InvalidRequest) as exc_info:
        text_tasks.pdf_to_docx_task(str(source), ocr_mode="off")

    assert exc_info.value.http_status == 422
    assert len(created_dirs) == 1
    assert not created_dirs[0].exists()
    assert not source.exists()


def test_pdf_docx_worker_defers_pdf2docx_import(tmp_path):
    """Importing pdf_docx_worker and serving layout/validate_images must not import pdf2docx."""
    import subprocess

    pdf_path = tmp_path / "digital.pdf"
    pdf_path.write_bytes(_make_digital_pdf())

    script = f"""
import sys
from pathlib import Path
from app.workers import pdf_docx_worker

assert "pdf2docx" not in sys.modules, "pdf2docx imported at module load"

res_layout = pdf_docx_worker._handler(
    {{"action": "layout", "input_path": {str(pdf_path)!r}, "validate_images": True}},
    Path({str(tmp_path)!r}),
)
assert res_layout == {{"layout": "digital", "images_validated": True}}
assert "pdf2docx" not in sys.modules, "pdf2docx imported during layout action"

res_validate = pdf_docx_worker._handler(
    {{"action": "validate_images", "input_path": {str(pdf_path)!r}}},
    Path({str(tmp_path)!r}),
)
assert res_validate == {{"validated": True}}
assert "pdf2docx" not in sys.modules, "pdf2docx imported during validate_images action"
"""
    completed = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout


def test_digital_and_existing_ocr_pdfs_validate_images_once(tmp_path, monkeypatch):
    """Unchanged digital and existing-OCR PDFs skip duplicate image validation in convert."""
    import tempfile
    from pathlib import Path

    import pymupdf

    from app.tasks.pdf import text as text_tasks
    from app.workers import pdf_docx_worker
    from app.workers.runner import WorkerRun

    validate_calls: list[str] = []
    convert_requests: list[dict] = []
    real_validate = pdf_docx_worker.validate_pdf_embedded_images

    def counting_validate(doc):
        validate_calls.append(doc.name)
        return real_validate(doc)

    def in_process_worker(module, request, **kwargs):
        assert module == "app.workers.pdf_docx_worker"
        action = request.get("action")
        if action == "layout":
            payload = pdf_docx_worker._handler(request, tmp_path)
            return WorkerRun(payload={"version": 1, "ok": True, **payload})
        if action == "convert":
            convert_requests.append(dict(request))
            if bool(request.get("validate_images", True)):
                pdf_docx_worker._open_and_validate_images(str(request["input_path"]))
            work_dir = Path(tempfile.mkdtemp(prefix="test_docx_once_"))
            out_path = work_dir / "output.docx"
            out_path.write_bytes(_make_docx_bytes("Converted text"))
            return WorkerRun(
                payload={"version": 1, "ok": True, "artifacts": {"docx": "output.docx"}},
                file_paths={"docx": out_path},
                work_dir=work_dir,
            )
        raise AssertionError(f"Unexpected worker action: {action!r}")

    monkeypatch.setattr(pdf_docx_worker, "validate_pdf_embedded_images", counting_validate)
    monkeypatch.setattr(text_tasks, "run_json_worker", in_process_worker)

    # 1. Digital PDF
    digital_pdf = tmp_path / "digital.pdf"
    digital_pdf.write_bytes(_make_digital_pdf())
    res_digital = text_tasks.pdf_to_docx_task(str(digital_pdf), ocr_mode="auto")
    try:
        assert len(validate_calls) == 1
        assert len(convert_requests) == 1
        assert convert_requests[0]["validate_images"] is False
    finally:
        res_digital.cleanup()

    # 2. Existing-OCR PDF (hidden text layer, render_mode=3)
    validate_calls.clear()
    convert_requests.clear()
    ocr_pdf = tmp_path / "existing_ocr.pdf"
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_text((72, 72), "Hidden OCR text", fontsize=14, render_mode=3)
        doc.save(ocr_pdf)
    finally:
        doc.close()

    res_ocr = text_tasks.pdf_to_docx_task(str(ocr_pdf), ocr_mode="auto")
    try:
        assert len(validate_calls) == 1
        assert len(convert_requests) == 1
        assert convert_requests[0]["validate_images"] is False
        assert convert_requests[0]["converter_ocr"] == 2
    finally:
        res_ocr.cleanup()


def test_ocr_produced_pdf_validates_images_before_convert(tmp_path, monkeypatch):
    """When OCR runs, convert must receive validate_images=True and validate the OCR output."""
    import tempfile
    from pathlib import Path

    from app.tasks.pdf import ocr as ocr_tasks, text as text_tasks
    from app.workers import pdf_docx_worker
    from app.workers.runner import WorkerRun

    validated_paths: list[str] = []
    convert_requests: list[dict] = []
    real_validate = pdf_docx_worker.validate_pdf_embedded_images

    def counting_validate(doc):
        validated_paths.append(str(doc.name))
        return real_validate(doc)

    def fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        Path(output_path).write_bytes(_make_digital_pdf("OCR output"))

    def in_process_worker(module, request, **kwargs):
        action = request.get("action")
        if action in ("layout", "validate_images"):
            payload = pdf_docx_worker._handler(request, tmp_path)
            return WorkerRun(payload={"version": 1, "ok": True, **payload})
        if action == "convert":
            convert_requests.append(dict(request))
            if bool(request.get("validate_images", True)):
                pdf_docx_worker._open_and_validate_images(str(request["input_path"]))
            work_dir = Path(tempfile.mkdtemp(prefix="test_docx_ocr_val_"))
            out_path = work_dir / "output.docx"
            out_path.write_bytes(_make_docx_bytes("OCR output"))
            return WorkerRun(
                payload={"version": 1, "ok": True, "artifacts": {"docx": "output.docx"}},
                file_paths={"docx": out_path},
                work_dir=work_dir,
            )
        raise AssertionError(f"Unexpected worker action: {action!r}")

    monkeypatch.setattr(pdf_docx_worker, "validate_pdf_embedded_images", counting_validate)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", fake_ocr)
    monkeypatch.setattr(text_tasks, "run_json_worker", in_process_worker)

    scan_pdf = tmp_path / "scan.pdf"
    scan_pdf.write_bytes(_make_scan_pdf())
    result = text_tasks.pdf_to_docx_task(str(scan_pdf), preprocess=False, ocr_mode="auto")
    try:
        assert result.ocr_applied is True
        assert len(convert_requests) == 1
        assert convert_requests[0]["validate_images"] is True
        assert len(validated_paths) == 2
        assert validated_paths[0] != validated_paths[1]
    finally:
        result.cleanup()


def test_layout_fallback_reports_unvalidated_and_convert_defaults_fail_closed(tmp_path):
    """Corrupt PDFs report images_validated=False and direct convert calls validate by default."""
    from app.errors import InvalidRequest
    from app.workers import pdf_docx_worker

    corrupt_pdf = tmp_path / "corrupt.pdf"
    corrupt_pdf.write_bytes(b"%PDF-1.4\ntruncated-garbage")

    layout_res = pdf_docx_worker._handler(
        {"action": "layout", "input_path": str(corrupt_pdf), "validate_images": True},
        tmp_path,
    )
    assert layout_res == {"layout": "digital", "images_validated": False}

    # Omitting validate_images in action="convert" must default to True (fail-closed)
    # and reject both corrupt PDFs and oversized embedded images with InvalidRequest (400).
    with pytest.raises(InvalidRequest) as corrupt_exc:
        pdf_docx_worker._handler({"action": "convert", "input_path": str(corrupt_pdf)}, tmp_path)
    assert corrupt_exc.value.http_status == 400

    oversized_pdf = tmp_path / "oversized.pdf"
    oversized_pdf.write_bytes(_make_pdf_with_embedded_image(8001, 10))
    with pytest.raises(InvalidRequest) as oversized_exc:
        pdf_docx_worker._handler({"action": "convert", "input_path": str(oversized_pdf)}, tmp_path)
    assert oversized_exc.value.http_status == 400
    assert "8000" in oversized_exc.value.detail


def _make_multipage_digital_pdf(pages: int = 4) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    for idx in range(1, pages + 1):
        c.setFont("Helvetica", 18)
        c.drawString(72, 700, f"Word Page {idx} Unique Marker")
        c.showPage()
    c.save()
    return buf.getvalue()


def test_pdf_to_docx_pages_slicing_dedupes_and_converts_subset(client):
    pdf_bytes = _make_multipage_digital_pdf(pages=4)
    response = _post(client, pdf_bytes, name="multi.pdf", data={"pages": "3, 1, 3"})

    assert response.status_code == 200, response.text
    text = _docx_text(response.content)
    assert "Word Page 1 Unique Marker" in text
    assert "Word Page 3 Unique Marker" in text
    assert "Word Page 2 Unique Marker" not in text
    assert "Word Page 4 Unique Marker" not in text
    assert response.headers["x-ocr-applied"] == "0"


def test_pdf_to_docx_always_ocr_enforces_render_budget(client, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "max_render_pages", 2)
    response = _post(
        client,
        _make_multipage_digital_pdf(pages=3),
        name="multi.pdf",
        data={"ocr_mode": "always", "preprocess": "false"},
    )
    assert response.status_code == 400, response.text
    assert "limit" in response.json()["detail"].lower()


@pytest.mark.parametrize("bad_pages", ["1--3", "-2", "99", "abc"])
def test_pdf_to_docx_rejects_invalid_page_range(client, bad_pages):
    pdf_bytes = _make_multipage_digital_pdf(pages=3)
    response = _post(client, pdf_bytes, name="multi.pdf", data={"pages": bad_pages})

    assert response.status_code == 400, response.text


def test_pdf_to_docx_allows_subset_of_over_budget_pdf(client, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "max_source_pages", 2)
    pdf_bytes = _make_multipage_digital_pdf(pages=4)

    resp_all = _post(client, pdf_bytes, name="large.pdf", data={"pages": "all"})
    assert resp_all.status_code == 400, resp_all.text

    resp_subset = _post(client, pdf_bytes, name="large.pdf", data={"pages": "2-3"})
    assert resp_subset.status_code == 200, resp_subset.text
    text = _docx_text(resp_subset.content)
    assert "Word Page 2 Unique Marker" in text
    assert "Word Page 3 Unique Marker" in text
    assert "Word Page 1 Unique Marker" not in text
    assert "Word Page 4 Unique Marker" not in text


def test_pdf_to_docx_auto_ocr_enforces_render_budget_before_ocr(client, monkeypatch):
    from pypdf import PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    ocr_called = False

    def _fail_if_ocr_called(*args, **kwargs):
        nonlocal ocr_called
        ocr_called = True
        raise AssertionError("ocrmypdf must not be invoked when render budget is exceeded")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_ocr_called)

    writer = PdfWriter()
    for _ in range(101):
        writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)

    response = _post(
        client,
        buf.getvalue(),
        name="scan_101.pdf",
        data={"pages": "all", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 400, response.text
    assert "limit is 100" in response.json()["detail"].lower()
    assert not ocr_called


@pytest.mark.parametrize("ocr_mode", ["auto", "off"])
def test_pdf_to_docx_allows_over_render_budget_digital_pdf_without_ocr(
    client, monkeypatch, ocr_mode
):
    from app.config import settings
    from app.tasks.pdf import ocr as ocr_tasks

    def _fail_if_ocr_called(*args, **kwargs):
        raise AssertionError("ocrmypdf must not run for digital PDFs")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fail_if_ocr_called)
    monkeypatch.setattr(settings, "max_render_pages", 2)

    pdf_bytes = _make_multipage_digital_pdf(pages=3)
    response = _post(
        client,
        pdf_bytes,
        name="digital_over_budget.pdf",
        data={"pages": "all", "ocr_mode": ocr_mode, "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "0"


def test_pdf_to_docx_allows_selected_subset_within_render_budget_for_auto_ocr(client, monkeypatch):
    from pathlib import Path

    import pymupdf
    from pypdf import PdfReader, PdfWriter

    from app.tasks.pdf import ocr as ocr_tasks

    writer = PdfWriter()
    for _ in range(101):
        writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)

    ocred_doc = pymupdf.open()
    for idx in range(1, 3):
        page = ocred_doc.new_page(width=612, height=792)
        page.insert_text((72, 72), f"OCR Subset Page {idx}", fontsize=14, render_mode=3)
    ocred_subset = ocred_doc.tobytes()
    ocred_doc.close()

    called_with_pages: list[int] = []

    def _fake_ocr(input_path, output_path, language="eng", *, lossless=False, ocr_mode="skip"):
        called_with_pages.append(len(PdfReader(input_path).pages))
        Path(output_path).write_bytes(ocred_subset)

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocr)

    response = _post(
        client,
        buf.getvalue(),
        name="scan_101.pdf",
        data={"pages": "1-2", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-ocr-applied"] == "1"
    assert called_with_pages == [2]
    text = _docx_text(response.content)
    assert "OCR Subset Page 1" in text
    assert "OCR Subset Page 2" in text
