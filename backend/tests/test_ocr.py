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
        ("ara", "ara"),
        ("deu", "deu"),
        ("eng+deu", "eng+deu"),
        ("eng+hin", "eng+hin"),
        ("eng+ben", "eng+ben"),
        ("eng+hin+ben", "eng+hin+ben"),
        (" ENG+HIN ", "eng+hin"),
        ("eng+deu+eng", "eng+deu"),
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
        "eng+deu+fra+spa",
        "eng+",
        "+eng",
        "osd",
        "eng --version",
        "en",
    ],
)
def test_invalid_ocr_languages_are_rejected(value):
    with pytest.raises(InvalidRequest) as excinfo:
        validate_ocr_language(value)
    assert excinfo.value.http_status == 400
    assert "Unsupported OCR language" in excinfo.value.detail


def test_ui_labels_cover_the_bundled_languages():
    assert len(ocr_languages.DEFAULT_BUNDLED_LANGUAGES) >= 25
    assert set(ocr_languages.DEFAULT_BUNDLED_LANGUAGES) <= set(OCR_LANGUAGE_LABELS)
    assert {"eng", "deu", "fra", "ara", "rus", "jpn", "chi_sim", "hin", "ben"} <= set(
        ocr_languages.DEFAULT_BUNDLED_LANGUAGES
    )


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
    monkeypatch.setattr(ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"}))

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


def test_ocr_endpoint_does_not_need_a_console_script_on_path(
    client: TestClient, monkeypatch, tmp_path
):
    monkeypatch.setattr(ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"}))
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
    monkeypatch.setattr(ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"}))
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


def test_get_ocr_languages_returns_installed_packs_excluding_osd(client: TestClient, monkeypatch):
    monkeypatch.setattr(
        ocr_languages,
        "installed_tesseract_languages",
        lambda: frozenset({"deu", "eng", "ara", "osd", "equ"}),
    )

    legacy = client.get("/api/ocr/languages")
    versioned = client.get("/api/v1/ocr/languages")

    assert legacy.status_code == 200
    assert versioned.status_code == 200
    assert legacy.headers["cache-control"] == "private, max-age=3600"
    assert versioned.headers["cache-control"] == "private, max-age=3600"
    assert legacy.json() == versioned.json()
    payload = versioned.json()
    assert payload["max_languages"] == 3
    assert payload["languages"] == [
        {"code": "eng", "label": "English"},
        {"code": "ara", "label": "Arabic"},
        {"code": "deu", "label": "German"},
    ]


def test_get_ocr_languages_falls_back_when_tesseract_unavailable(client: TestClient, monkeypatch):
    monkeypatch.setattr(ocr_languages, "installed_tesseract_languages", lambda: None)

    response = client.get("/api/v1/ocr/languages")

    assert response.status_code == 200
    payload = response.json()
    assert payload["max_languages"] == 3
    codes = [item["code"] for item in payload["languages"]]
    assert codes[0] == "eng"
    assert len(codes) >= 25
    assert {"eng", "deu", "ara", "jpn", "hin"} <= set(codes)


@pytest.mark.parametrize(
    ("ocr_mode", "expected_flag"),
    [
        ("skip", "--skip-text"),
        ("force", "--force-ocr"),
        ("redo", "--redo-ocr"),
    ],
)
def test_ocr_command_maps_ocr_mode_and_options(ocr_mode, expected_flag):
    cmd = ocr._ocr_command(
        "in.pdf",
        "out.pdf",
        "eng+deu",
        ocr_mode=ocr_mode,
        auto_rotate=True,
        sidecar_path="out.txt",
        lossless=True,
    )
    assert expected_flag in cmd
    assert "--rotate-pages" in cmd
    sidecar_index = cmd.index("--sidecar")
    assert cmd[sidecar_index + 1] == "out.txt"
    assert "--output-type" in cmd
    assert cmd[-4:] == ["-l", "eng+deu", "in.pdf", "out.pdf"]


def test_ocr_endpoint_supports_force_auto_rotate_and_txt_output(client: TestClient, monkeypatch):
    monkeypatch.setattr(
        ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng", "deu"})
    )

    seen: dict[str, list[str]] = {}

    def fake_run_tool(cmd, *, timeout, check):
        seen["cmd"] = cmd
        sidecar_idx = cmd.index("--sidecar")
        # write_bytes, not write_text: text mode translates \n to \r\n on Windows.
        Path(cmd[sidecar_idx + 1]).write_bytes(b"Dienstleistungsvertrag\n")
        Path(cmd[-1]).write_bytes(_pdf())
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(ocr, "run_tool", fake_run_tool)

    response = client.post(
        "/api/v1/ocr",
        files={"file": ("contract.pdf", _pdf(), "application/pdf")},
        data={
            "language": "eng+deu",
            "ocr_mode": "force",
            "auto_rotate": "true",
            "output_format": "txt",
        },
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/plain")
    assert 'filename="ocr_contract.txt"' in response.headers["content-disposition"]
    assert response.text == "Dienstleistungsvertrag\n"
    assert "--force-ocr" in seen["cmd"]
    assert "--rotate-pages" in seen["cmd"]
    assert "--sidecar" in seen["cmd"]


def test_run_ocrmypdf_raises_when_sidecar_file_missing(monkeypatch, tmp_path):
    monkeypatch.setattr(ocr_languages, "installed_tesseract_languages", lambda: frozenset({"eng"}))

    def fake_run_tool(cmd, *, timeout, check):
        # Writes the PDF output and exits 0, but omits the requested --sidecar file.
        Path(cmd[-1]).write_bytes(_pdf())
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="[ERROR] sidecar failed")

    monkeypatch.setattr(ocr, "run_tool", fake_run_tool)

    src = tmp_path / "scan.pdf"
    src.write_bytes(_pdf())

    with pytest.raises(Exception, match="sidecar failed"):
        ocr.ocr_pdf_task(str(src), "eng", original_filename="scan.pdf", output_format="txt")


@pytest.mark.parametrize(
    ("extra_data", "expected_snippet", "forbidden_snippet"),
    [
        ({"ocr_mode": "turbo"}, "OCR mode", "ocr_mode"),
        ({"output_format": "docx"}, "Output format", "output_format"),
        ({"auto_rotate": "maybe"}, "Auto-rotate", "auto_rotate"),
        ({"preprocess": "maybe"}, "Scan cleanup", "preprocess"),
    ],
)
def test_ocr_endpoint_rejects_invalid_options(
    client: TestClient, extra_data, expected_snippet, forbidden_snippet
):
    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf(), "application/pdf")},
        data={"language": "eng", **extra_data},
    )
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert expected_snippet in detail
    if forbidden_snippet:
        assert forbidden_snippet not in detail


def test_workflow_ocr_spec_accepts_multilang_mode_and_auto_rotate():
    from app.tasks.pdf.workflow_spec import validate_steps

    normalized = validate_steps(
        [
            {
                "tool": "ocr",
                "options": {
                    "language": "eng+deu",
                    "preprocess": True,
                    "ocr_mode": "skip",
                    "auto_rotate": True,
                },
            }
        ]
    )
    opts = normalized[0]["options"]
    assert opts["language"] == "eng+deu"
    assert opts["ocr_mode"] == "skip"
    assert opts["auto_rotate"] is True
    assert opts["output_format"] == "pdf"


@pytest.mark.parametrize("mode", ["force", "redo"])
def test_workflow_ocr_spec_rejects_non_skip_mode_with_preprocess(mode):
    # Cleanup preserves digital pages, so workflow OCR must keep --skip-text
    # after preprocessing (AGENTS.md trap); redo/force would re-OCR them.
    from app.errors import InvalidRequest
    from app.tasks.pdf.workflow_spec import validate_steps

    with pytest.raises(InvalidRequest, match="must be 'skip'"):
        validate_steps(
            [
                {
                    "tool": "ocr",
                    "options": {"language": "eng", "preprocess": True, "ocr_mode": mode},
                }
            ]
        )


@pytest.mark.parametrize("mode", ["force", "redo"])
def test_ocr_endpoint_rejects_preprocess_with_non_skip_mode(client: TestClient, mode):
    response = client.post(
        "/api/v1/ocr",
        files={"file": ("scan.pdf", _pdf(), "application/pdf")},
        data={"language": "eng", "preprocess": "true", "ocr_mode": mode},
    )
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "must be 'skip'" in detail
    assert "ocr_mode" not in detail
    assert "preprocess" not in detail


@pytest.mark.parametrize("mode", ["force", "redo"])
def test_preprocess_ocr_task_rejects_non_skip_mode(mode, tmp_path):
    src = tmp_path / "scan.pdf"
    src.write_bytes(_pdf())

    with pytest.raises(InvalidRequest, match="must be 'skip'") as excinfo:
        ocr.preprocess_ocr_task(str(src), "eng", ocr_mode=mode)
    assert excinfo.value.http_status == 400


@pytest.mark.parametrize(
    ("preprocess", "ocr_mode"),
    [
        (False, "skip"),
        (False, "force"),
        (False, "redo"),
        (True, "skip"),
    ],
)
def test_validate_ocr_preprocess_mode_allows_compatible_combinations(preprocess, ocr_mode):
    ocr_languages.validate_ocr_preprocess_mode(preprocess, ocr_mode)
