"""Unit tests for per-invocation LibreOffice profile cleanup."""

from __future__ import annotations

import os
import re
import stat
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse
from urllib.request import url2pathname

import pytest

from app.errors import DomainError, InvalidRequest
from app.tasks import libreoffice as libreoffice_tasks, office_tasks
from app.tasks.pdf import text as text_tasks

REPO = Path(__file__).resolve().parents[2]
DOCKERFILE = REPO / "web" / "Dockerfile"


def _profile_dir_from_cmd(cmd: list[str]) -> Path:
    prefix = "-env:UserInstallation="
    matches = [arg for arg in cmd if arg.startswith(prefix)]
    assert len(matches) == 1, f"expected one {prefix} arg, got {cmd}"
    uri = matches[0][len(prefix) :]
    parsed = urlparse(uri)
    assert parsed.scheme == "file", f"expected file:// URI, got {uri}"
    return Path(url2pathname(unquote(parsed.path)))


def _write_dummy_pdf(cmd: list[str]) -> None:
    outdir = Path(cmd[cmd.index("--outdir") + 1])
    input_path = Path(cmd[-1])
    (outdir / f"{input_path.stem}.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")


def test_office_convert_passes_unique_profile_and_cleans_up_on_success(tmp_path, monkeypatch):
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    monkeypatch.setattr(
        office_tasks.shutil,
        "which",
        lambda name: "/usr/local/bin/soffice" if name == "soffice" else None,
    )

    seen_profiles: list[Path] = []

    def fake_run_tool(cmd, *, timeout, check=True):
        profile_dir = _profile_dir_from_cmd(cmd)
        assert profile_dir.is_dir()
        assert profile_dir.parent == tmp_path
        assert profile_dir.name.startswith("lo-")
        (profile_dir / "lock").write_text("busy", encoding="utf-8")
        seen_profiles.append(profile_dir)
        _write_dummy_pdf(cmd)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(libreoffice_tasks, "run_tool", fake_run_tool)

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    src = tmp_path / "sample.pptx"
    src.write_bytes(b"fake-pptx")

    pdf1 = office_tasks._convert_docx_or_pptx_to_pdf(str(src), str(out_dir))
    pdf2 = office_tasks._convert_docx_or_pptx_to_pdf(str(src), str(out_dir))

    assert Path(pdf1).exists()
    assert Path(pdf2).exists()
    assert len(seen_profiles) == 2
    assert seen_profiles[0] != seen_profiles[1]
    assert not seen_profiles[0].exists()
    assert not seen_profiles[1].exists()


def _failing_rmtree(name, ignore_errors=False, **kwargs):
    raise PermissionError(f"locked: {name}")


def test_office_convert_cleanup_failure_does_not_mask_success(tmp_path, monkeypatch):
    """An undeletable profile dir must not turn a successful conversion into an error.

    The shared converter removes the profile in a finally block and swallows
    cleanup failures; leftovers are reaped by prune_tmp() at startup. On the
    unfixed code the rmtree PermissionError propagates out of the finally block
    and masks the result.
    """
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    monkeypatch.setattr(
        office_tasks.shutil,
        "which",
        lambda name: "/usr/local/bin/soffice" if name == "soffice" else None,
    )
    monkeypatch.setattr(libreoffice_tasks.shutil, "rmtree", _failing_rmtree)

    seen_profiles: list[Path] = []

    def fake_run_tool(cmd, *, timeout, check=True):
        profile_dir = _profile_dir_from_cmd(cmd)
        seen_profiles.append(profile_dir)
        (profile_dir / "lock").write_bytes(b"x")
        _write_dummy_pdf(cmd)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(libreoffice_tasks, "run_tool", fake_run_tool)

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    src = tmp_path / "sample.docx"
    src.write_bytes(b"fake-docx")

    pdf = office_tasks._convert_docx_or_pptx_to_pdf(str(src), str(out_dir))
    assert Path(pdf).exists()
    assert seen_profiles and seen_profiles[0].exists()  # cleanup failed, result still returned


def test_docx_to_pdf_task_cleanup_failure_does_not_mask_result(tmp_path, monkeypatch):
    """A profile cleanup failure must not mask docx_to_pdf_task's conversion result."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    monkeypatch.setattr(
        text_tasks.shutil,
        "which",
        lambda name: "/usr/local/bin/soffice" if name == "soffice" else None,
    )
    monkeypatch.setattr(libreoffice_tasks.shutil, "rmtree", _failing_rmtree)

    seen_profiles: list[Path] = []

    def fake_run_tool(cmd, *, timeout, check=True):
        profile_dir = _profile_dir_from_cmd(cmd)
        seen_profiles.append(profile_dir)
        (profile_dir / "lock").write_bytes(b"x")
        _write_dummy_pdf(cmd)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(libreoffice_tasks, "run_tool", fake_run_tool)

    src = tmp_path / "sample.docx"
    src.write_bytes(b"fake-docx")

    pdf_bytes, filename = text_tasks.docx_to_pdf_task(str(src), original_filename="sample.docx")
    assert pdf_bytes.startswith(b"%PDF-")
    assert filename == "converted_sample.pdf"
    assert seen_profiles and seen_profiles[0].exists()  # cleanup failed, result still returned


@pytest.mark.parametrize(
    ("exc", "expected_error", "expected_status"),
    [
        (subprocess.TimeoutExpired(["soffice"], 60), DomainError, 504),
        (subprocess.CalledProcessError(1, ["soffice"]), InvalidRequest, 400),
    ],
)
def test_office_convert_cleans_profile_on_failure_or_timeout(
    tmp_path, monkeypatch, exc, expected_error, expected_status
):
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    monkeypatch.setattr(
        office_tasks.shutil,
        "which",
        lambda name: "/usr/local/bin/soffice" if name == "soffice" else None,
    )

    seen_profiles: list[Path] = []

    def fake_run_tool(cmd, *, timeout, check=True):
        profile_dir = _profile_dir_from_cmd(cmd)
        assert profile_dir.is_dir()
        (profile_dir / "user.bin").write_bytes(b"data")
        seen_profiles.append(profile_dir)
        raise exc

    monkeypatch.setattr(libreoffice_tasks, "run_tool", fake_run_tool)

    src = tmp_path / "bad.docx"
    src.write_bytes(b"fake-docx")

    with pytest.raises(expected_error) as err:
        office_tasks._convert_docx_or_pptx_to_pdf(str(src), str(tmp_path))

    assert err.value.http_status == expected_status
    assert len(seen_profiles) == 1
    assert not seen_profiles[0].exists()


def test_docx_to_pdf_task_passes_unique_profile_and_cleans_up_on_success(tmp_path, monkeypatch):
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    monkeypatch.setattr(
        text_tasks.shutil,
        "which",
        lambda name: "/usr/local/bin/soffice" if name == "soffice" else None,
    )

    seen_profiles: list[Path] = []

    def fake_run_tool(cmd, *, timeout, check=True):
        profile_dir = _profile_dir_from_cmd(cmd)
        assert profile_dir.is_dir()
        assert profile_dir.parent == tmp_path
        assert profile_dir.name.startswith("lo-")
        (profile_dir / "lock").write_text("busy", encoding="utf-8")
        seen_profiles.append(profile_dir)
        _write_dummy_pdf(cmd)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(libreoffice_tasks, "run_tool", fake_run_tool)

    for idx in range(2):
        src = tmp_path / f"doc_{idx}.docx"
        src.write_bytes(b"fake-docx")
        pdf_bytes, filename = text_tasks.docx_to_pdf_task(
            str(src), original_filename=f"doc_{idx}.docx"
        )
        assert pdf_bytes.startswith(b"%PDF-")
        assert filename == f"converted_doc_{idx}.pdf"

    assert len(seen_profiles) == 2
    assert seen_profiles[0] != seen_profiles[1]
    assert not seen_profiles[0].exists()
    assert not seen_profiles[1].exists()


@pytest.mark.parametrize(
    ("exc", "expected_error", "expected_status"),
    [
        (subprocess.TimeoutExpired(["soffice"], 60), DomainError, 504),
        (subprocess.CalledProcessError(1, ["soffice"]), InvalidRequest, 400),
    ],
)
def test_docx_to_pdf_task_cleans_profile_on_failure_or_timeout(
    tmp_path, monkeypatch, exc, expected_error, expected_status
):
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    monkeypatch.setattr(
        text_tasks.shutil,
        "which",
        lambda name: "/usr/local/bin/soffice" if name == "soffice" else None,
    )

    seen_profiles: list[Path] = []

    def fake_run_tool(cmd, *, timeout, check=True):
        profile_dir = _profile_dir_from_cmd(cmd)
        assert profile_dir.is_dir()
        (profile_dir / "user.bin").write_bytes(b"data")
        seen_profiles.append(profile_dir)
        raise exc

    monkeypatch.setattr(libreoffice_tasks, "run_tool", fake_run_tool)

    src = tmp_path / "broken.docx"
    src.write_bytes(b"fake-docx")

    with pytest.raises(expected_error) as err:
        text_tasks.docx_to_pdf_task(str(src), original_filename="broken.docx")

    assert err.value.http_status == expected_status
    assert len(seen_profiles) == 1
    assert not seen_profiles[0].exists()


def _extract_dockerfile_soffice_wrapper() -> str:
    dockerfile_text = DOCKERFILE.read_text(encoding="utf-8")
    match = re.search(
        r"RUN cat <<'EOF' > /usr/local/bin/soffice && chmod \+x /usr/local/bin/soffice\n(.*?)\nEOF",
        dockerfile_text,
        re.DOTALL,
    )
    assert match is not None, "could not find /usr/local/bin/soffice wrapper in web/Dockerfile"
    return match.group(1) + "\n"


@pytest.mark.skipif(sys.platform == "win32", reason="Dockerfile wrapper is a POSIX /bin/sh script")
def test_dockerfile_soffice_wrapper_cleans_up_and_respects_caller_profile(tmp_path):
    wrapper_src = _extract_dockerfile_soffice_wrapper()
    stub_bin = tmp_path / "stub_soffice.sh"
    log_file = tmp_path / "invocations.log"
    stub_bin.write_text(
        "#!/bin/sh\n"
        f'LOG="{log_file}"\n'
        'for a in "$@"; do\n'
        '  case "$a" in\n'
        "    -env:UserInstallation=file://*)\n"
        '      p="${a#-env:UserInstallation=file://}"\n'
        '      mkdir -p "$p/user"\n'
        '      echo "data" > "$p/user/file.txt"\n'
        '      echo "$p" >> "$LOG"\n'
        "      ;;\n"
        "  esac\n"
        "done\n"
        'exit "${STUB_EXIT_CODE:-0}"\n',
        encoding="utf-8",
    )
    stub_bin.chmod(stub_bin.stat().st_mode | stat.S_IXUSR)

    wrapper_bin = tmp_path / "soffice"
    wrapper_bin.write_text(
        wrapper_src.replace("/usr/lib/libreoffice/program/soffice", str(stub_bin)),
        encoding="utf-8",
    )
    wrapper_bin.chmod(wrapper_bin.stat().st_mode | stat.S_IXUSR)

    wrapper_tmp = tmp_path / "wrapper_tmp"
    wrapper_tmp.mkdir()
    env = {**os.environ, "TMPDIR": str(wrapper_tmp)}

    # 1. Without caller-supplied UserInstallation: wrapper creates and deletes its own lo-* dir
    res_ok = subprocess.run(
        [str(wrapper_bin), "--headless"], env={**env, "STUB_EXIT_CODE": "0"}, check=False
    )
    assert res_ok.returncode == 0

    res_fail = subprocess.run(
        [str(wrapper_bin), "--headless"], env={**env, "STUB_EXIT_CODE": "7"}, check=False
    )
    assert res_fail.returncode == 7

    logged = [Path(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line]
    assert len(logged) == 2
    for profile_path in logged:
        assert profile_path.parent == wrapper_tmp
        assert profile_path.name.startswith("lo-")
        assert not profile_path.exists()
    assert list(wrapper_tmp.glob("lo-*")) == []

    # 2. With caller-supplied UserInstallation: wrapper skips creating a new temp dir and passes through
    caller_profile = tmp_path / "caller-profile"
    caller_profile.mkdir()
    res_passthrough = subprocess.run(
        [str(wrapper_bin), f"-env:UserInstallation=file://{caller_profile}", "--headless"],
        env={**env, "STUB_EXIT_CODE": "3"},
        check=False,
    )
    assert res_passthrough.returncode == 3
    assert list(wrapper_tmp.glob("lo-*")) == []
    assert caller_profile.exists()
