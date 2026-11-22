from __future__ import annotations

import io
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from app.errors import InvalidRequest
from app.tasks.pdf import ocr, ocr_languages
from app.tasks.pdf.ocr_languages import (
    OCR_LANGUAGE_LABELS,
    installed_tesseract_languages,
    validate_ocr_language,
)


def _pdf() -> bytes:
    buffer = io.BytesIO()
    page = canvas.Canvas(buffer, pagesize=A4)
    page.drawString(72, 720, "OCR language test")
    page.save()
    return buffer.getvalue()


# --- allowlist ------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("eng", "eng"),
        ("hin", "hin"),
        ("ben", "ben"),
        ("eng+hin", "eng+hin"),
        ("eng+ben", "eng+ben"),
        (" ENG+HIN ", "eng+hin"),
    ],
)
def test_valid_ocr_languages(value, expected):
    assert validate_ocr_language(value) == expected


@pytest.mark.parametrize(
    "value",
    [
        "",
        "xyz",
        "eng; rm -rf /",
        "eng+xyz",
        "eng+hin+ben",
        "eng --version",
        "en",
    ],
)
def test_invalid_ocr_languages_are_rejected(value):
    with pytest.raises(InvalidRequest) as excinfo:
        validate_ocr_language(value)
    assert excinfo.value.http_status == 400
    assert "Unsupported OCR language" in excinfo.value.detail


def test_ui_labels_cover_the_allowlist():
    assert set(OCR_LANGUAGE_LABELS) == {"eng", "hin", "ben", "eng+hin", "eng+ben"}


# --- local pack checks ----------------------------------------------------------------


def test_installed_language_probe_parses_tesseract_output(monkeypatch):
    installed_tesseract_languages.cache_clear()

    def fake_run_tool(cmd, *, timeout, check):
        assert cmd == ["tesseract", "--list-langs"]
        return subprocess.CompletedProcess(
            cmd,
            0,
            stdout='List of available languages in "/usr/share/tessdata/" (3):\neng\nhin\nosd\n',
            stderr="",
        )

    monkeypatch.setattr(ocr_languages, "run_tool", fake_run_tool)
    try:
        assert installed_tesseract_languages() == frozenset({"eng", "hin", "osd"})
    finally:
        installed_tesseract_languages.cache_clear()


def test_missing_language_pack_is_actionable(monkeypatch):
    monkeypatch.setattr(
        ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"})
    )

    with pytest.raises(InvalidRequest) as excinfo:
        ocr._run_ocrmypdf("in.pdf", "out.pdf", "hin")

    assert "language pack" in excinfo.value.detail
    assert "hin" in excinfo.value.detail


def test_missing_traineddata_error_is_mapped():
    message = ocr._ocr_error_summary("Error opening data file /usr/share/tessdata/hin.traineddata")
    assert "language pack" in message


def test_ocr_command_uses_the_validated_language():
    command = ocr._ocr_command("in.pdf", "out.pdf", "eng+hin")
    assert command[-4:] == ["-l", "eng+hin", "in.pdf", "out.pdf"]


def test_ocr_endpoint_does_not_need_a_console_script_on_path(client: TestClient, monkeypatch, tmp_path):
    monkeypatch.setattr(
        ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"})
    )
    # Hide the venv Scripts/bin directory, which is where the standalone `ocrmypdf` entry point
    # lives on Windows. The module path must still work.
    monkeypatch.setenv("PATH", str(tmp_path))

    seen: dict[str, list[str]] = {}

    def fake_run_tool(cmd, *, timeout, check):
        seen["cmd"] = cmd
        Path(cmd[-1]).write_bytes(_pdf())
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(ocr, "run_tool", fake_run_tool)

    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf(), "application/pdf")},
        data={"language": "eng"},
    )

    assert response.status_code == 200, response.text
    assert response.content.startswith(b"%PDF-")
    assert seen["cmd"][:3] == [sys.executable, "-m", "ocrmypdf"]


# --- endpoint -------------------------------------------------------------------------


def test_ocr_endpoint_rejects_invalid_language(client: TestClient):
    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf(), "application/pdf")},
        data={"language": "eng; rm -rf /"},
    )
    assert response.status_code == 400
    assert "Unsupported OCR language" in response.json()["detail"]


def test_ocr_endpoint_rejects_missing_pack_before_running_ocr(client: TestClient, monkeypatch):
    monkeypatch.setattr(
        ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"})
    )
    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf(), "application/pdf")},
        data={"language": "ben"},
    )
    assert response.status_code == 400
    assert "language pack" in response.json()["detail"]
    assert "ben" in response.json()["detail"]


def test_ocr_endpoint_passes_the_validated_language(client: TestClient, monkeypatch):
    import app.routers.pdf as pdf_router

    seen: dict[str, str] = {}

    def fake_task(path, language, original_filename=None):
        seen["language"] = language
        return _pdf(), "scan_ocr.pdf"

    monkeypatch.setattr(pdf_router, "ocr_pdf_task", fake_task)

    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf(), "application/pdf")},
        data={"language": "eng+ben"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    assert seen["language"] == "eng+ben"
