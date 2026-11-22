"""Process-group helpers shared by external tools and the Python worker runner.

Starting a child in its own session (POSIX) or process group (Windows) is what makes a
timeout killable as a tree. Ghostscript, LibreOffice, Tesseract and WeasyPrint all spawn
grandchildren; killing only the direct child leaves the instance's only vCPU busy.

This module has no HTTP or task imports.
"""

from __future__ import annotations

import os
import signal
import subprocess


def posix() -> bool:
    return os.name != "nt"


def popen_group_kwargs() -> dict[str, object]:
    """Keyword arguments that put a child in its own killable group."""
    if posix():
        return {"start_new_session": True}
    return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}


def kill_tree(pid: int, is_posix: bool | None = None) -> None:
    """Kill a process and everything it spawned. Never raises."""
    if is_posix is None:
        is_posix = posix()
    try:
        if is_posix:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        else:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                check=False,
            )
    except Exception:
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass
