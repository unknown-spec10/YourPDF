"""Tests for Extract Text page ranges, inline OCR modes, notices, validation, and limits."""

import importlib.util
import io
import os
import shutil

import pymupdf
import pytest

from app import notices
from app.config import settings
from app.errors import DomainError
from app.storage import tmp_root


def _has_ocr_tools() -> bool:
    return (
        shutil.which("tesseract") is not None and importlib.util.find_spec("ocrmypdf") is not None
    )


requires_ocr = pytest.mark.skipif(
    not _has_ocr_tools(), reason="tesseract and/or ocrmypdf are not installed"
)


def _make_multipage_digital_pdf(num_pages: int = 10) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.setFont("Helvetica", 14)
    for page_num in range(1, num_pages + 1):
        c.drawString(72, 700, f"Digital content on page {page_num}")
        c.showPage()
    c.save()
    return buf.getvalue()


def _make_scan_pdf(lines: list[str] | None = None) -> bytes:
    """Rasterize one or more text pages into an image-only PDF (no text layer)."""
    from reportlab.pdfgen import canvas

    page_lines = lines or ["Scanned page hello world 2026"]
    scan = pymupdf.open()
    for text in page_lines:
        buf = io.BytesIO()
        c = canvas.Canvas(buf, pagesize=(612, 792))
        c.setFont("Helvetica", 24)
        c.drawString(72, 700, text)
        c.showPage()
        c.save()

        source = pymupdf.open(stream=buf.getvalue(), filetype="pdf")
        pixmap = source[0].get_pixmap(dpi=150)
        source.close()

        page = scan.new_page(width=612, height=792)
        page.insert_image(page.rect, stream=pixmap.tobytes("png"))

    data = scan.tobytes()
    scan.close()
    return data


def _make_mixed_pdf(
    digital_text: str = "Digital page one text",
    scanned_text: str = "Scanned page two text",
) -> bytes:
    """Page 1 digital text, page 2 image-only scan."""
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.setFont("Helvetica", 24)
    c.drawString(72, 700, scanned_text)
    c.showPage()
    c.save()

    source = pymupdf.open(stream=buf.getvalue(), filetype="pdf")
    pixmap = source[0].get_pixmap(dpi=150)
    source.close()

    mixed = pymupdf.open()
    digital = mixed.new_page(width=612, height=792)
    digital.insert_text((72, 700), digital_text, fontsize=18)
    scanned = mixed.new_page(width=612, height=792)
    scanned.insert_image(scanned.rect, stream=pixmap.tobytes("png"))
    data = mixed.tobytes()
    mixed.close()
    return data


def _post(client, pdf_bytes: bytes, *, name: str = "doc.pdf", data: dict | None = None):
    return client.post(
        "/api/v1/extract-text",
        files={"file": (name, pdf_bytes, "application/pdf")},
        data=data or {},
    )


def _make_oversized_mediabox_pdf(width: float = 40_000, height: float = 40_000) -> bytes:
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=width, height=height)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_extract_text_page_range_preserves_original_page_numbers(client):
    response = _post(
        client,
        _make_multipage_digital_pdf(10),
        data={"export_txt": "false", "pages": "2-4", "ocr_mode": "off"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["pages_extracted"] == 3
    assert body["ocr_applied"] is False
    assert body["notice"] is None
    assert body["notice_code"] is None
    assert response.headers["x-ocr-applied"] == "0"
    assert "x-job-notice" not in response.headers

    text = body["text"]
    assert "--- Page 2 ---" in text
    assert "--- Page 3 ---" in text
    assert "--- Page 4 ---" in text
    assert "Digital content on page 2" in text
    assert "Digital content on page 4" in text
    assert "--- Page 1 ---" not in text
    assert "--- Page 5 ---" not in text


def test_extract_text_ocr_mode_off_skips_layout_classification_and_ocr(client, monkeypatch):
    from app.tasks.pdf import text as text_tasks

    def _forbid_layout(*args, **kwargs):
        raise AssertionError("_pdf_text_layout_with_status must not run when ocr_mode='off'")

    monkeypatch.setattr(text_tasks, "_pdf_text_layout_with_status", _forbid_layout)

    response = _post(
        client,
        _make_scan_pdf(["Should not be OCRd"]),
        data={"export_txt": "false", "ocr_mode": "off"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["text"] == "No text could be extracted from this document."
    assert body["ocr_applied"] is False
    assert body["pages_extracted"] == 1
    assert response.headers["x-ocr-applied"] == "0"


def test_extract_text_auto_mode_uses_scan_only_layout_classification(client, monkeypatch):
    from app.tasks.pdf import text as text_tasks

    seen_kwargs: list[dict[str, object]] = []
    real_layout = text_tasks._pdf_text_layout_with_status

    def _spy_layout(file_path: str, **kwargs):
        seen_kwargs.append(kwargs)
        return real_layout(file_path, **kwargs)

    monkeypatch.setattr(text_tasks, "_pdf_text_layout_with_status", _spy_layout)

    response = _post(
        client,
        _make_multipage_digital_pdf(2),
        data={"export_txt": "false", "ocr_mode": "auto"},
    )

    assert response.status_code == 200
    assert seen_kwargs == [{"validate_images": True, "distinguish_ocr": False}]


def test_extract_text_auto_ocr_runs_inline_on_scan_in_json_and_txt(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    seen: list[dict] = []

    def _fake_ocrmypdf(input_path, output_path, language="eng", **kwargs):
        seen.append({"language": language, **kwargs})
        with open(output_path, "wb") as f:
            f.write(_make_multipage_digital_pdf(2))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf)

    scan_pdf = _make_scan_pdf(["Scan p1", "Scan p2", "Scan p3", "Scan p4"])

    # JSON mode with page range 2-3
    json_res = _post(
        client,
        scan_pdf,
        name="contract.pdf",
        data={
            "export_txt": "false",
            "pages": "2-3",
            "ocr_mode": "auto",
            "language": "eng+deu",
            "preprocess": "false",
        },
    )
    assert json_res.status_code == 200
    body = json_res.json()
    assert body["ocr_applied"] is True
    assert body["pages_extracted"] == 2
    assert body["notice_code"] == notices.OCR_APPLIED
    assert body["notice"]
    assert "--- Page 2 ---" in body["text"]
    assert "--- Page 3 ---" in body["text"]
    assert "--- Page 1 ---" not in body["text"]
    assert json_res.headers["x-ocr-applied"] == "1"
    assert json_res.headers["x-job-code"] == notices.OCR_APPLIED
    assert json_res.headers["x-job-notice"] == body["notice"]
    assert seen[0]["language"] == "eng+deu"
    assert seen[0]["ocr_mode"] == "skip"

    # TXT download mode
    txt_res = _post(
        client,
        scan_pdf,
        name="contract.pdf",
        data={
            "export_txt": "true",
            "pages": "2-3",
            "ocr_mode": "auto",
            "language": "eng",
            "preprocess": "false",
        },
    )
    assert txt_res.status_code == 200
    assert txt_res.headers["content-type"].startswith("text/plain")
    assert 'filename="extracted_contract.txt"' in txt_res.headers["content-disposition"]
    assert txt_res.headers["x-ocr-applied"] == "1"
    assert txt_res.headers["x-job-code"] == notices.OCR_APPLIED
    assert b"--- Page 2 ---" in txt_res.content
    assert b"--- Page 3 ---" in txt_res.content


def test_extract_text_auto_ocr_on_mixed_pdf_returns_mixed_notice(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    def _fake_ocrmypdf(input_path, output_path, language="eng", **kwargs):
        assert kwargs.get("ocr_mode") == "skip"
        with open(output_path, "wb") as f:
            f.write(_make_multipage_digital_pdf(2))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf)

    response = _post(
        client,
        _make_mixed_pdf(),
        data={"export_txt": "false", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ocr_applied"] is True
    assert body["notice_code"] == notices.OCR_APPLIED
    assert "digital pages intact" in body["notice"]
    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-job-code"] == notices.OCR_APPLIED


def test_extract_text_always_ocr_forces_ocr_on_digital_pdf(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    seen: dict = {}

    def _fake_ocrmypdf(input_path, output_path, language="eng", **kwargs):
        seen["ocr_mode"] = kwargs.get("ocr_mode")
        with open(output_path, "wb") as f:
            f.write(_make_multipage_digital_pdf(1))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf)

    response = _post(
        client,
        _make_multipage_digital_pdf(1),
        data={"export_txt": "false", "ocr_mode": "always", "preprocess": "false"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ocr_applied"] is True
    assert body["notice_code"] == notices.OCR_APPLIED
    assert "forced" in body["notice"].lower()
    assert seen["ocr_mode"] == "force"


def test_extract_text_cleanup_skipped_notice_propagates(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks
    from app.tasks.pdf.enhance_scan import task as enhance_task

    def _fail_cleanup(*args, **kwargs):
        raise DomainError("too large")

    def _fake_ocrmypdf(input_path, output_path, language="eng", **kwargs):
        with open(output_path, "wb") as f:
            f.write(_make_multipage_digital_pdf(1))

    monkeypatch.setattr(enhance_task, "enhance_scan_task", _fail_cleanup)
    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf)

    response = _post(
        client,
        _make_scan_pdf(),
        data={"export_txt": "false", "ocr_mode": "auto", "preprocess": "true"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ocr_applied"] is True
    assert body["notice_code"] == notices.CLEANUP_SKIPPED
    assert response.headers["x-job-code"] == notices.CLEANUP_SKIPPED


@pytest.mark.parametrize(
    ("data", "expected_snippet"),
    [
        ({"pages": "0"}, "page"),
        ({"pages": "5-2"}, "range"),
        ({"pages": "99"}, "out of range"),
        ({"ocr_mode": "bogus"}, "ocr mode"),
        ({"language": "zzz"}, "language"),
        ({"preprocess": "maybe"}, "scan cleanup"),
    ],
)
def test_extract_text_invalid_params_return_400(client, data, expected_snippet):
    response = _post(client, _make_multipage_digital_pdf(3), data=data)

    assert response.status_code == 400
    assert expected_snippet in response.json()["detail"].lower()


def test_extract_text_enforces_render_budget_on_selected_subset_before_ocr(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    monkeypatch.setattr(settings, "max_render_pages", 2)

    def _fake_ocrmypdf(input_path, output_path, language="eng", **kwargs):
        with open(output_path, "wb") as f:
            f.write(_make_multipage_digital_pdf(2))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf)

    scan_pdf = _make_scan_pdf(["p1", "p2", "p3", "p4"])

    # 3 selected pages exceeds max_render_pages=2
    over_res = _post(
        client,
        scan_pdf,
        data={"pages": "1-3", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert over_res.status_code == 400
    assert "2" in over_res.json()["detail"]

    # 2 selected pages is within max_render_pages=2
    ok_res = _post(
        client,
        scan_pdf,
        data={"pages": "2-3", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert ok_res.status_code == 200
    assert ok_res.json()["pages_extracted"] == 2


def test_extract_text_rejects_oversized_mediabox_before_ocr(client, monkeypatch):
    from app.tasks.pdf import text as text_tasks

    def _fail_if_ocr_called(*args, **kwargs):
        raise AssertionError("OCR must not run for oversized page dimensions")

    monkeypatch.setattr(text_tasks, "run_inline_ocr", _fail_if_ocr_called)
    response = _post(
        client,
        _make_oversized_mediabox_pdf(),
        data={"export_txt": "false", "ocr_mode": "always", "preprocess": "false"},
    )

    assert response.status_code == 400, response.text
    assert "pixels" in response.json()["detail"].lower()


def test_extract_text_text_output_does_not_claim_signature_invalidation(client, monkeypatch):
    from contextlib import contextmanager

    from app.tasks.pdf import text as text_tasks
    from app.tasks.pdf.inline_ocr import InlineOcrOutcome

    @contextmanager
    def _fake_inline_ocr(input_path, work_dir, **kwargs):
        yield InlineOcrOutcome(
            source_path=input_path,
            ocr_applied=True,
            signatures_invalidated=True,
        )

    monkeypatch.setattr(text_tasks, "run_inline_ocr", _fake_inline_ocr)
    response = _post(
        client,
        _make_multipage_digital_pdf(1),
        data={"export_txt": "false", "ocr_mode": "always", "preprocess": "false"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["notice_code"] == notices.OCR_APPLIED
    assert response.headers["x-job-code"] == notices.OCR_APPLIED
    assert notices.SIGNATURES_INVALIDATED not in response.headers.get("x-job-notice", "")


def test_extract_text_cleans_up_temp_files_on_success_and_failure(client, monkeypatch):
    from app.tasks.pdf import ocr as ocr_tasks

    before = set(os.listdir(tmp_root())) if os.path.exists(tmp_root()) else set()

    def _fake_ocrmypdf_ok(input_path, output_path, language="eng", **kwargs):
        with open(output_path, "wb") as f:
            f.write(_make_multipage_digital_pdf(2))

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf_ok)
    ok_res = _post(
        client,
        _make_scan_pdf(["p1", "p2", "p3"]),
        data={"pages": "1-2", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert ok_res.status_code == 200

    after_ok = set(os.listdir(tmp_root())) if os.path.exists(tmp_root()) else set()
    leaked_ok = [name for name in (after_ok - before) if name.endswith(".pdf")]
    assert leaked_ok == []

    def _fake_ocrmypdf_fail(*args, **kwargs):
        raise FileNotFoundError("tesseract missing")

    monkeypatch.setattr(ocr_tasks, "_run_ocrmypdf", _fake_ocrmypdf_fail)
    fail_res = _post(
        client,
        _make_scan_pdf(["p1", "p2", "p3"]),
        data={"pages": "1-2", "ocr_mode": "auto", "preprocess": "false"},
    )
    assert fail_res.status_code == 500

    after_fail = set(os.listdir(tmp_root())) if os.path.exists(tmp_root()) else set()
    leaked_fail = [name for name in (after_fail - before) if name.endswith(".pdf")]
    assert leaked_fail == []


@requires_ocr
def test_extract_text_real_ocr_on_scanned_pdf(client):
    response = _post(
        client,
        _make_scan_pdf(["Scanned invoice total 2026"]),
        name="scan.pdf",
        data={"export_txt": "false", "ocr_mode": "auto"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ocr_applied"] is True
    assert "2026" in body["text"]
    assert response.headers["x-ocr-applied"] == "1"
    assert response.headers["x-job-code"] == notices.OCR_APPLIED
