"""Process-group helpers shared by external tools and the Python worker runner.

Starting a child in its own session (POSIX) or process group (Windows) is what makes a
timeout killable as a tree. Ghostscript, LibreOffice, Tesseract and WeasyPrint all spawn
grandchildren; killing only the direct child leaves the instance's only vCPU busy.

This module has no HTTP or task imports.
"""

from __future__ import annotations

import contextlib
import ctypes
import os
import signal
import subprocess
import sys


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
        with contextlib.suppress(Exception):
            os.kill(pid, signal.SIGKILL)


def process_rss_mb(pid: int) -> float | None:
    """Return current resident set size (MiB) for ``pid``, or ``None`` if unavailable."""
    if pid <= 0:
        return None
    if sys.platform.startswith("linux"):
        try:
            with open(f"/proc/{pid}/status", encoding="utf-8", errors="replace") as status:
                for line in status:
                    if line.startswith("VmRSS:"):
                        parts = line.split()
                        if len(parts) >= 2:
                            return int(parts[1]) / 1024.0
        except (OSError, ValueError):
            return None
        return None

    if sys.platform == "win32":
        try:
            from ctypes import wintypes

            class _ProcessMemoryCounters(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD),
                    ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            PROCESS_VM_READ = 0x0010
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                False,
                int(pid),
            )
            if not handle:
                return None
            try:
                counters = _ProcessMemoryCounters()
                counters.cb = ctypes.sizeof(counters)
                ok = kernel32.K32GetProcessMemoryInfo(
                    handle,
                    ctypes.byref(counters),
                    counters.cb,
                )
                if not ok:
                    return None
                return counters.WorkingSetSize / (1024.0 * 1024.0)
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return None

    return None
