"""Golden tests for task path helpers and shared LibreOffice conversion helper."""

import logging
import os
import subprocess

import pytest

from app.errors import DomainError, InvalidRequest
from app.tasks import common, office_tasks
from app.tasks.common import (
    BACKEND_ROOT,
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    convert_office_to_pdf,
    output_filename,
    resolve_path,
    resolve_paths,
)
from app.tasks.pdf import text as pdf_text


def test_resolve_path_relative_stays_under_backend_root():
    resolved = resolve_path("tmp/foo.pdf")
    assert resolved == os.path.abspath(os.path.join(BACKEND_ROOT, "tmp/foo.pdf"))
    assert resolved.startswith(os.path.abspath(BACKEND_ROOT))


def test_resolve_path_normalizes_backslashes():
    assert resolve_path("tmp\\foo.pdf") == resolve_path("tmp/foo.pdf")


def test_resolve_path_absolute_returned_without_rebasing():
    absolute = os.path.abspath(os.path.join(BACKEND_ROOT, "tmp", "bar.pdf"))
    assert resolve_path(absolute) == absolute.replace("\\", "/")


def test_resolve_paths_handles_mixed_relative_and_absolute():
    absolute = os.path.abspath(os.path.join(BACKEND_ROOT, "static", "baz.pdf"))
    assert resolve_paths(["tmp/a.pdf", absolute]) == [
        resolve_path("tmp/a.pdf"),
        resolve_path(absolute),
    ]


def test_output_filename_puts_the_operation_first():
    assert (
        output_filename("compressed", "quarterly report.pdf", extension=".pdf")
        == "compressed_quarterly report.pdf"
    )
    assert (
        output_filename("merged", "doc1.pdf", extension=".pdf") == "merged_doc1.pdf"
    )
    assert (
        output_filename("converted", "notes.md", extension=".pdf")
        == "converted_notes.pdf"
    )


def test_output_filename_keeps_inner_dots_and_drops_directories():
    assert (
        output_filename("rotated", "report.v2.final.pdf", extension=".pdf")
        == "rotated_report.v2.final.pdf"
    )
    assert (
        output_filename("rotated", "../../private/report.pdf", extension=".pdf")
        == "rotated_report.pdf"
    )


def test_output_filename_sanitizes_header_breaking_characters():
    assert (
        output_filename('protected', 'a"b\nc.pdf', extension=".pdf")
        == "protected_a_b_c.pdf"
    )
    assert (
        output_filename("unlocked", "  ..  ", extension=".pdf")
        == "unlocked_document.pdf"
    )


def test_output_filename_falls_back_when_the_upload_has_no_name():
    assert (
        output_filename("workflow", None, extension=".pdf") == "workflow_document.pdf"
    )
    assert (
        output_filename("images", None, extension=".zip", fallback_stem="pages")
        == "images_pages.zip"
    )


# --- convert_office_to_pdf & caller contract tests ---------------------------------------


def _make_fake_run_tool(pdf_bytes: bytes = b"%PDF-1.4\n%%EOF\n"):
    """Return a fake run_tool that records calls and writes the expected <stem>.pdf."""
    calls: list[tuple[list[str], int]] = []

    def fake_run_tool(cmd: list[str], *, timeout: int, check: bool = True):
        calls.append((cmd, timeout))
        outdir = cmd[cmd.index("--outdir") + 1]
        src = cmd[-1]
        stem = os.path.splitext(os.path.basename(src))[0]
        with open(os.path.join(outdir, f"{stem}.pdf"), "wb") as f:
            f.write(pdf_bytes)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    return fake_run_tool, calls


@pytest.mark.parametrize(
    "existing_win_path",
    [
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    ],
)
def test_convert_office_to_pdf_probes_windows_paths(tmp_path, monkeypatch, existing_win_path):
    src = tmp_path / "report.docx"
    src.write_bytes(b"docx")
    real_exists = os.path.exists

    monkeypatch.setattr(common.sys, "platform", "win32")
    monkeypatch.setattr(
        common.os.path,
        "exists",
        lambda p: True if p == existing_win_path else real_exists(p),
    )
    monkeypatch.setattr(common.shutil, "which", lambda _name: None)
    fake_run, calls = _make_fake_run_tool()
    monkeypatch.setattr(common, "run_tool", fake_run)

    result = convert_office_to_pdf(str(src), str(tmp_path))

    assert result == str(tmp_path / "report.pdf")
    assert len(calls) == 1
    assert calls[0][0][0] == existing_win_path
    assert calls[0][0][1:] == [
        "--headless",
        "--convert-to",
        "pdf",
        "--outdir",
        str(tmp_path),
        str(src),
    ]
    assert calls[0][1] == SUBPROCESS_TIMEOUT


@pytest.mark.parametrize("available_cmd", ["soffice", "libreoffice"])
def test_convert_office_to_pdf_probes_path_binaries(tmp_path, monkeypatch, available_cmd):
    src = tmp_path / "deck.pptx"
    src.write_bytes(b"pptx")

    monkeypatch.setattr(common.sys, "platform", "linux")
    monkeypatch.setattr(
        common.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name == available_cmd else None,
    )
    fake_run, calls = _make_fake_run_tool()
    monkeypatch.setattr(common, "run_tool", fake_run)

    result = convert_office_to_pdf(str(src), str(tmp_path))

    assert result == str(tmp_path / "deck.pdf")
    assert calls[0][0][0] == available_cmd


def test_convert_office_to_pdf_missing_binary_raises_exception(tmp_path, monkeypatch):
    src = tmp_path / "report.docx"
    src.write_bytes(b"docx")

    monkeypatch.setattr(common.sys, "platform", "linux")
    monkeypatch.setattr(common.shutil, "which", lambda _name: None)

    with pytest.raises(Exception) as exc_info:
        convert_office_to_pdf(str(src), str(tmp_path))

    assert type(exc_info.value) is Exception
    assert str(exc_info.value) == (
        "LibreOffice soffice command not found. Cannot perform document conversion."
    )


def test_convert_office_to_pdf_timeout_maps_to_504_and_logs(tmp_path, monkeypatch, caplog):
    src = tmp_path / "report.docx"
    src.write_bytes(b"docx")
    custom_logger = logging.getLogger("test.custom.libreoffice")

    monkeypatch.setattr(common.sys, "platform", "linux")
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)

    def raise_timeout(cmd, *, timeout, check=True):
        raise subprocess.TimeoutExpired(cmd, timeout)

    monkeypatch.setattr(common, "run_tool", raise_timeout)

    with caplog.at_level(logging.INFO, logger=custom_logger.name):
        with pytest.raises(DomainError) as exc_info:
            convert_office_to_pdf(
                str(src),
                str(tmp_path),
                log_prefix="Custom prefix:",
                log=custom_logger,
            )

    assert exc_info.value.http_status == 504
    assert exc_info.value.detail == SUBPROCESS_TIMEOUT_MESSAGE
    assert any(
        r.name == custom_logger.name
        and r.levelno == logging.INFO
        and r.getMessage().startswith("Custom prefix: soffice --headless")
        for r in caplog.records
    )
    assert any(
        r.name == custom_logger.name
        and r.levelno == logging.ERROR
        and f"LibreOffice conversion timed out after {SUBPROCESS_TIMEOUT} seconds" in r.getMessage()
        for r in caplog.records
    )


def test_convert_office_to_pdf_called_process_error_maps_to_400(tmp_path, monkeypatch):
    src = tmp_path / "broken.docx"
    src.write_bytes(b"bad")

    monkeypatch.setattr(common.sys, "platform", "linux")
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)

    def raise_called_process(cmd, *, timeout, check=True):
        raise subprocess.CalledProcessError(1, cmd, "", "boom")

    monkeypatch.setattr(common, "run_tool", raise_called_process)

    with pytest.raises(InvalidRequest) as exc_info:
        convert_office_to_pdf(str(src), str(tmp_path))

    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == (
        "This document could not be converted. The file may be corrupt or use "
        "unsupported features."
    )


def test_convert_office_to_pdf_missing_output_maps_to_400(tmp_path, monkeypatch):
    src = tmp_path / "empty.docx"
    src.write_bytes(b"bad")

    monkeypatch.setattr(common.sys, "platform", "linux")
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: subprocess.CompletedProcess(cmd, 0, "", ""),
    )

    with pytest.raises(InvalidRequest) as exc_info:
        convert_office_to_pdf(str(src), str(tmp_path))

    assert exc_info.value.http_status == 400
    assert exc_info.value.detail == (
        "This document could not be converted. The file may be corrupt or use "
        "unsupported features."
    )


def test_office_tasks_pptx_to_pdf_preserves_logger_and_output(tmp_path, monkeypatch, caplog):
    src = tmp_path / "slides.pptx"
    src.write_bytes(b"pptx")
    fake_pdf = b"%PDF-1.4\nhello\n%%EOF\n"

    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    monkeypatch.setattr(common.sys, "platform", "linux")
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)
    fake_run, _ = _make_fake_run_tool(fake_pdf)
    monkeypatch.setattr(common, "run_tool", fake_run)

    with caplog.at_level(logging.INFO, logger=office_tasks.logger.name):
        data, download_name = office_tasks.pptx_to_pdf_task(
            str(src), original_filename="Quarterly Deck.pptx"
        )

    assert data == fake_pdf
    assert download_name == "converted_Quarterly Deck.pdf"
    assert any(
        r.name == office_tasks.logger.name
        and r.levelno == logging.INFO
        and r.getMessage().startswith("Running LibreOffice conversion command: soffice --headless")
        for r in caplog.records
    )


@pytest.mark.parametrize(
    "caller_name, invoke",
    [
        (
            "docx_to_images_task",
            lambda p: office_tasks.docx_to_images_task(str(p), "png", 150, original_filename="a.docx"),
        ),
        (
            "pptx_to_pdf_task",
            lambda p: office_tasks.pptx_to_pdf_task(str(p), original_filename="a.pptx"),
        ),
        (
            "pptx_to_images_task",
            lambda p: office_tasks.pptx_to_images_task(str(p), "png", 150, original_filename="a.pptx"),
        ),
    ],
)
def test_office_tasks_callers_preserve_error_copy_and_logging(
    tmp_path, monkeypatch, caplog, caller_name, invoke
):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    monkeypatch.setattr(common.sys, "platform", "linux")

    # 1. Missing binary -> Exception with office_tasks copy
    src = tmp_path / f"{caller_name}_missing.docx"
    src.write_bytes(b"doc")
    monkeypatch.setattr(common.shutil, "which", lambda _name: None)
    with pytest.raises(Exception) as exc_missing:
        invoke(src)
    assert type(exc_missing.value) is Exception
    assert str(exc_missing.value) == (
        "LibreOffice soffice command not found. Cannot perform document conversion."
    )

    # 2. Timeout -> DomainError 504, logged once (no extra outer error log)
    src = tmp_path / f"{caller_name}_timeout.docx"
    src.write_bytes(b"doc")
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: (_ for _ in ()).throw(
            subprocess.TimeoutExpired(cmd, timeout)
        ),
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=office_tasks.logger.name):
        with pytest.raises(DomainError) as exc_timeout:
            invoke(src)
    assert exc_timeout.value.http_status == 504
    assert exc_timeout.value.detail == SUBPROCESS_TIMEOUT_MESSAGE
    error_messages = [r.getMessage() for r in caplog.records if r.levelno == logging.ERROR]
    assert error_messages == [f"LibreOffice conversion timed out after {SUBPROCESS_TIMEOUT} seconds"]

    # 3. CalledProcessError -> InvalidRequest 400 with office_tasks copy, no outer error log
    src = tmp_path / f"{caller_name}_cpe.docx"
    src.write_bytes(b"doc")
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, "", "err")
        ),
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=office_tasks.logger.name):
        with pytest.raises(InvalidRequest) as exc_cpe:
            invoke(src)
    assert exc_cpe.value.http_status == 400
    assert exc_cpe.value.detail == (
        "This document could not be converted. The file may be corrupt or use "
        "unsupported features."
    )
    assert [r for r in caplog.records if r.levelno == logging.ERROR] == []

    # 4. Missing output PDF -> InvalidRequest 400 with office_tasks copy
    src = tmp_path / f"{caller_name}_noout.docx"
    src.write_bytes(b"doc")
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: subprocess.CompletedProcess(cmd, 0, "", ""),
    )
    with pytest.raises(InvalidRequest) as exc_noout:
        invoke(src)
    assert exc_noout.value.http_status == 400
    assert exc_noout.value.detail == (
        "This document could not be converted. The file may be corrupt or use "
        "unsupported features."
    )


def test_docx_to_pdf_task_preserves_word_copy_and_logging(tmp_path, monkeypatch, caplog):
    monkeypatch.setattr(common.sys, "platform", "linux")

    # 1. Happy path: preserves log prefix, logger name, shutil.move, and cleanup
    src = tmp_path / "letter.docx"
    src.write_bytes(b"docx")
    fake_pdf = b"%PDF-1.4\nword\n%%EOF\n"
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)
    fake_run, _ = _make_fake_run_tool(fake_pdf)
    monkeypatch.setattr(common, "run_tool", fake_run)

    with caplog.at_level(logging.INFO, logger=pdf_text.logger.name):
        data, download_name = pdf_text.docx_to_pdf_task(str(src), original_filename="Letter.docx")

    assert data == fake_pdf
    assert download_name == "converted_Letter.pdf"
    assert not src.exists()
    assert any(
        r.name == pdf_text.logger.name
        and r.levelno == logging.INFO
        and r.getMessage().startswith("Running LibreOffice conversion: soffice --headless")
        for r in caplog.records
    )

    # 2. Missing binary -> Word-specific Exception copy + outer error log
    src = tmp_path / "missing.docx"
    src.write_bytes(b"docx")
    monkeypatch.setattr(common.shutil, "which", lambda _name: None)
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=pdf_text.logger.name):
        with pytest.raises(Exception) as exc_missing:
            pdf_text.docx_to_pdf_task(str(src))
    assert type(exc_missing.value) is Exception
    assert str(exc_missing.value) == (
        "Could not convert DOCX to PDF. LibreOffice headless is not installed."
    )
    assert any(
        r.name == pdf_text.logger.name and "DOCX to PDF conversion failed:" in r.getMessage()
        for r in caplog.records
    )

    # 3. Timeout -> 504 DomainError + helper timeout log + outer error log
    src = tmp_path / "timeout.docx"
    src.write_bytes(b"docx")
    monkeypatch.setattr(common.shutil, "which", lambda name: "/usr/bin/soffice" if name == "soffice" else None)
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: (_ for _ in ()).throw(
            subprocess.TimeoutExpired(cmd, timeout)
        ),
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=pdf_text.logger.name):
        with pytest.raises(DomainError) as exc_timeout:
            pdf_text.docx_to_pdf_task(str(src))
    assert exc_timeout.value.http_status == 504
    assert exc_timeout.value.detail == SUBPROCESS_TIMEOUT_MESSAGE
    error_messages = [r.getMessage() for r in caplog.records if r.levelno == logging.ERROR]
    assert any(f"LibreOffice conversion timed out after {SUBPROCESS_TIMEOUT} seconds" in m for m in error_messages)
    assert any("DOCX to PDF conversion failed:" in m for m in error_messages)

    # 4. CalledProcessError -> 400 InvalidRequest with Word-specific copy + outer error log
    src = tmp_path / "cpe.docx"
    src.write_bytes(b"docx")
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, "", "err")
        ),
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=pdf_text.logger.name):
        with pytest.raises(InvalidRequest) as exc_cpe:
            pdf_text.docx_to_pdf_task(str(src))
    assert exc_cpe.value.http_status == 400
    assert exc_cpe.value.detail == (
        "This Word document could not be converted. It may be corrupt or use "
        "unsupported features."
    )
    assert any("DOCX to PDF conversion failed:" in r.getMessage() for r in caplog.records)

    # 5. Missing output PDF -> 400 InvalidRequest with Word-specific missing-output copy + outer error log
    src = tmp_path / "noout.docx"
    src.write_bytes(b"docx")
    monkeypatch.setattr(
        common,
        "run_tool",
        lambda cmd, *, timeout, check=True: subprocess.CompletedProcess(cmd, 0, "", ""),
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=pdf_text.logger.name):
        with pytest.raises(InvalidRequest) as exc_noout:
            pdf_text.docx_to_pdf_task(str(src))
    assert exc_noout.value.http_status == 400
    assert exc_noout.value.detail == (
        "This Word document could not be converted. It may be corrupt, or its "
        "formatting may use features the converter does not support."
    )
    assert any("DOCX to PDF conversion failed:" in r.getMessage() for r in caplog.records)