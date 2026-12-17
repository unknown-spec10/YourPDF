"""Tests for the Flatten PDF engine, worker, HTTP route, and workflow integration."""

from __future__ import annotations

import json
from pathlib import Path

import pymupdf
import pytest
from fastapi.testclient import TestClient

from app.errors import InvalidRequest
from app.limits import SourceBudgetExceeded
from app.main import app
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.flatten.engine import flatten_pdf
from app.tasks.pdf.flatten.task import flatten_pdf_task


def _make_interactive_pdf(
    path: Path,
    *,
    with_widget: bool = True,
    with_annot: bool = True,
    with_signature_marker: bool = False,
    encrypt_user_pass: str | None = None,
) -> Path:
    """Create a real PDF with vector text, an AcroForm text widget, and a text annotation."""
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((72, 72), "Form W-9 Taxpayer Identification", fontsize=14)
    page.insert_text((72, 100), "Selectable vector body text", fontsize=11)

    if with_widget:
        widget = pymupdf.Widget()
        widget.field_name = "taxpayer_name"
        widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        widget.field_value = "Elena Vance"
        widget.rect = pymupdf.Rect(72, 130, 320, 155)
        page.add_widget(widget)

    if with_annot:
        annot = page.add_text_annot((400, 140), "Verified by reviewer")
        annot.update()

    if with_signature_marker:
        sig_widget = pymupdf.Widget()
        sig_widget.field_name = "sig_field"
        sig_widget.field_type = pymupdf.PDF_WIDGET_TYPE_SIGNATURE
        sig_widget.rect = pymupdf.Rect(72, 220, 260, 260)
        page.add_widget(sig_widget)

    if encrypt_user_pass:
        doc.save(
            str(path),
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            user_pw=encrypt_user_pass,
            owner_pw="owner-lock-val",
        )
    else:
        doc.save(str(path))
    doc.close()
    return path


def _count_widgets_and_annots(pdf_bytes: bytes) -> tuple[int, int, str]:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        widgets = sum(len(list(page.widgets() or [])) for page in doc)
        annots = sum(len(list(page.annots() or [])) for page in doc)
        text = "\n".join(page.get_text("text") for page in doc)
        return widgets, annots, text
    finally:
        doc.close()


def test_engine_flattens_forms_and_annotations_keeping_vector_text(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    src_widgets, src_annots, _ = _count_widgets_and_annots(src.read_bytes())
    assert src_widgets == 1
    assert src_annots == 1

    out_bytes = flatten_pdf(str(src), flatten_forms=True, flatten_annotations=True)
    assert isinstance(out_bytes, bytes)
    widgets, annots, text = _count_widgets_and_annots(out_bytes)
    assert widgets == 0
    assert annots == 0
    assert "Selectable vector body text" in text
    assert "Elena Vance" in text


def test_engine_flattens_forms_only_preserving_annotations(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")

    out_bytes = flatten_pdf(str(src), flatten_forms=True, flatten_annotations=False)
    assert isinstance(out_bytes, bytes)
    widgets, annots, text = _count_widgets_and_annots(out_bytes)
    assert widgets == 0
    assert annots == 1
    assert "Elena Vance" in text


def test_engine_flattens_annotations_only_preserving_forms(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")

    out_bytes = flatten_pdf(str(src), flatten_forms=False, flatten_annotations=True)
    assert isinstance(out_bytes, bytes)
    widgets, annots, _ = _count_widgets_and_annots(out_bytes)
    assert widgets == 1
    assert annots == 0


def test_engine_rejects_both_flags_false(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    with pytest.raises(InvalidRequest, match="Select at least one option"):
        flatten_pdf(str(src), flatten_forms=False, flatten_annotations=False)


def test_engine_rejects_encrypted_pdf(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "locked.pdf", encrypt_user_pass="open-key-123")
    with pytest.raises(EncryptedPdf):
        flatten_pdf(str(src))


def test_engine_enforces_max_pages(tmp_path: Path):
    doc = pymupdf.open()
    doc.new_page()
    doc.new_page()
    two_page = tmp_path / "two.pdf"
    doc.save(str(two_page))
    doc.close()
    with pytest.raises(SourceBudgetExceeded):
        flatten_pdf(str(two_page), max_pages=1)


def test_engine_rejects_corrupt_pdf(tmp_path: Path):
    corrupt = tmp_path / "bad.pdf"
    corrupt.write_bytes(b"%PDF-1.4\nnot-a-valid-pdf-stream")
    with pytest.raises(InvalidRequest, match="could not be read as a PDF") as exc_info:
        flatten_pdf(str(corrupt))
    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "CORRUPT_PDF"


def test_open_unlocked_rejects_corrupt_pdf_with_422_corrupt_code(tmp_path: Path):
    from app.tasks.pdf.encrypted import open_unlocked

    corrupt = tmp_path / "damaged.pdf"
    corrupt.write_bytes(b"%PDF-1.4\ntruncated-stream")
    with pytest.raises(InvalidRequest, match="could not be read as a PDF") as exc_info:
        open_unlocked(str(corrupt))
    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "CORRUPT_PDF"


def test_flatten_route_returns_422_corrupt_pdf_on_damaged_upload():
    client = TestClient(app)
    response = client.post(
        "/api/v1/flatten",
        files={"file": ("broken.pdf", b"%PDF-1.4\nnot-a-valid-pdf-stream", "application/pdf")},
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "CORRUPT_PDF"


def test_workflow_flatten_rejects_both_flags_false(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    client = TestClient(app)

    steps = json.dumps(
        [{"tool": "flatten", "options": {"flatten_forms": False, "flatten_annotations": False}}]
    )
    response = client.post(
        "/api/v1/workflow/run",
        files=[("files", ("form.pdf", src.read_bytes(), "application/pdf"))],
        data={"steps": steps},
    )
    assert response.status_code == 400


def test_worker_subprocess_flattens_pdf(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    result = flatten_pdf_task(
        str(src),
        flatten_forms=True,
        flatten_annotations=True,
        original_filename="W-9_Signed_Form.pdf",
    )
    try:
        assert result.download_name == "flattened_W-9_Signed_Form.pdf"
        assert result.signatures_invalidated is False
        widgets, annots, text = _count_widgets_and_annots(result.data)
        assert widgets == 0
        assert annots == 0
        assert "Selectable vector body text" in text
    finally:
        result.cleanup()


def test_api_flatten_endpoint_forms_and_annotations(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    client = TestClient(app)

    response = client.post(
        "/api/v1/flatten",
        files={"file": ("tax-form.pdf", src.read_bytes(), "application/pdf")},
        data={"flatten_forms": "true", "flatten_annotations": "true"},
    )
    assert response.status_code == 200
    assert "flattened_tax-form.pdf" in response.headers.get("content-disposition", "")
    assert "content-length" not in {k.lower() for k in response.headers}
    assert "x-job-code" not in {k.lower() for k in response.headers}

    widgets, annots, text = _count_widgets_and_annots(response.content)
    assert widgets == 0
    assert annots == 0
    assert "Elena Vance" in text


def test_api_flatten_endpoint_forms_only(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    client = TestClient(app)

    response = client.post(
        "/api/v1/flatten",
        files={"file": ("tax-form.pdf", src.read_bytes(), "application/pdf")},
        data={"flatten_forms": "true", "flatten_annotations": "false"},
    )
    assert response.status_code == 200
    widgets, annots, _ = _count_widgets_and_annots(response.content)
    assert widgets == 0
    assert annots == 1


def test_api_flatten_rejects_both_false(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    client = TestClient(app)

    response = client.post(
        "/api/v1/flatten",
        files={"file": ("tax-form.pdf", src.read_bytes(), "application/pdf")},
        data={"flatten_forms": "false", "flatten_annotations": "false"},
    )
    assert response.status_code == 400


def test_api_flatten_encrypted_pdf_returns_422(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "locked.pdf", encrypt_user_pass="open-key-123")
    client = TestClient(app)

    response = client.post(
        "/api/v1/flatten",
        files={"file": ("locked.pdf", src.read_bytes(), "application/pdf")},
    )
    assert response.status_code == 422
    payload = response.json()
    assert payload.get("code") == "ENCRYPTED_PDF"


def test_api_flatten_signed_pdf_sets_signature_notice_header(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "signed.pdf", with_signature_marker=True)
    client = TestClient(app)

    response = client.post(
        "/api/v1/flatten",
        files={"file": ("signed.pdf", src.read_bytes(), "application/pdf")},
    )
    assert response.status_code == 200
    assert response.headers.get("X-Job-Code") == "SIGNATURES_INVALIDATED"
    assert response.headers.get("X-Job-Notice")


def test_workflow_flatten_step(tmp_path: Path):
    src = _make_interactive_pdf(tmp_path / "form.pdf")
    client = TestClient(app)

    steps = json.dumps(
        [{"tool": "flatten", "options": {"flatten_forms": True, "flatten_annotations": False}}]
    )
    response = client.post(
        "/api/v1/workflow/run",
        files=[("files", ("form.pdf", src.read_bytes(), "application/pdf"))],
        data={"steps": steps},
    )
    assert response.status_code == 200
    widgets, annots, text = _count_widgets_and_annots(response.content)
    assert widgets == 0
    assert annots == 1
    assert "Elena Vance" in text


def test_flatten_pdf_uses_light_save_flags_and_preserves_baked_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    src = _make_interactive_pdf(tmp_path / "form.pdf")

    recorded_kwargs: list[dict] = []
    orig_save = pymupdf.Document.save

    def spy_save(self, *args, **kwargs):
        recorded_kwargs.append(dict(kwargs))
        return orig_save(self, *args, **kwargs)

    monkeypatch.setattr(pymupdf.Document, "save", spy_save)

    in_memory_bytes = flatten_pdf(str(src), flatten_forms=True, flatten_annotations=True)
    assert isinstance(in_memory_bytes, bytes)

    out_path = tmp_path / "flattened.pdf"
    result = flatten_pdf(
        str(src),
        flatten_forms=True,
        flatten_annotations=True,
        output_path=str(out_path),
    )
    assert result == {"signatures_invalidated": False}

    expected_kwargs = {
        "garbage": 1,
        "deflate": True,
        "deflate_images": False,
        "clean": False,
    }
    assert recorded_kwargs == [expected_kwargs, expected_kwargs]

    for payload in (in_memory_bytes, out_path.read_bytes()):
        widgets, annots, text = _count_widgets_and_annots(payload)
        assert widgets == 0
        assert annots == 0
        assert "Selectable vector body text" in text
        assert "Elena Vance" in text
