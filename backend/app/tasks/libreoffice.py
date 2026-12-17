"""Shared headless LibreOffice conversion helper with hardened user profiles.

Both ``office_tasks`` and ``pdf.text`` delegate here so every Office conversion shares
one discovery path, one timeout/error mapping, one locked per-invocation
``-env:UserInstallation`` profile that disables automatic external link updates and macro
execution, and one Office-to-PDF task lifecycle helper.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from collections.abc import Callable
from pathlib import Path

from app.errors import DomainError, InvalidRequest
from app.tasks.common import (
    SUBPROCESS_TIMEOUT,
    SUBPROCESS_TIMEOUT_MESSAGE,
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
    run_tool,
)

logger = logging.getLogger(__name__)

# Locked LibreOffice user registry seeded into every temporary -env:UserInstallation
# profile. Disables automatic external link updates (Link = 0 / Never), blocks untrusted
# referer links (remote images/objects), disables active content, and sets macro security
# to Very High (3) with no trusted locations.
HARDENED_REGISTRY_MODIFICATIONS_XCU = """\
<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="MacroSecurityLevel" oor:op="fuse" oor:finalized="true">
      <value>3</value>
    </prop>
  </item>
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="DisableActiveContent" oor:op="fuse" oor:finalized="true">
      <value>true</value>
    </prop>
  </item>
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse" oor:finalized="true">
      <value>true</value>
    </prop>
  </item>
  <item oor:path="/org.openoffice.Office.Writer/Content/Update">
    <prop oor:name="Link" oor:op="fuse" oor:finalized="true">
      <value>0</value>
    </prop>
  </item>
  <item oor:path="/org.openoffice.Office.WriterWeb/Content/Update">
    <prop oor:name="Link" oor:op="fuse" oor:finalized="true">
      <value>0</value>
    </prop>
  </item>
  <item oor:path="/org.openoffice.Office.Calc/Content/Update">
    <prop oor:name="Link" oor:op="fuse" oor:finalized="true">
      <value>0</value>
    </prop>
  </item>
</oor:items>
"""


def find_soffice() -> str | None:
    """Locate the LibreOffice ``soffice`` executable on this host."""
    if sys.platform == "win32":
        for candidate in (
            r"C:\Program Files\LibreOffice\program\soffice.exe",
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ):
            if os.path.exists(candidate):
                return candidate

    for cmd in ("soffice", "libreoffice"):
        if shutil.which(cmd):
            return cmd

    return None


def seed_libreoffice_profile(profile_dir: str) -> str:
    """Populate ``profile_dir/user/registrymodifications.xcu`` and return its file URI."""
    user_dir = Path(profile_dir) / "user"
    user_dir.mkdir(parents=True, exist_ok=True)
    xcu_path = user_dir / "registrymodifications.xcu"
    xcu_path.write_text(HARDENED_REGISTRY_MODIFICATIONS_XCU, encoding="utf-8")
    return Path(profile_dir).resolve().as_uri()


def convert_office_to_pdf(
    file_path: str,
    output_dir: str,
    *,
    document_label: str = "document",
    missing_message: str = (
        "LibreOffice soffice command not found. Cannot perform document conversion."
    ),
) -> str:
    """Convert a DOCX or PPTX file to PDF via headless LibreOffice.

    Creates a fresh per-invocation ``-env:UserInstallation`` profile seeded with the
    hardened ``registrymodifications.xcu``, runs ``soffice`` with the shared process-group
    timeout, and removes the temporary profile in a ``finally`` block.
    """
    soffice_cmd = find_soffice()
    if not soffice_cmd:
        raise Exception(missing_message)

    profile_dir = tempfile.mkdtemp(prefix="lo-profile-", dir=ensure_tmp_dir())
    try:
        profile_uri = seed_libreoffice_profile(profile_dir)
        cmd = [
            soffice_cmd,
            f"-env:UserInstallation={profile_uri}",
            "--headless",
            "--nologo",
            "--nodefault",
            "--norestore",
            "--nolockcheck",
            "--convert-to",
            "pdf",
            "--outdir",
            output_dir,
            file_path,
        ]
        logger.info("Running LibreOffice conversion command: %s", " ".join(cmd))
        try:
            run_tool(cmd, timeout=SUBPROCESS_TIMEOUT)
        except subprocess.TimeoutExpired:
            logger.error("LibreOffice conversion timed out after %s seconds", SUBPROCESS_TIMEOUT)
            raise DomainError(SUBPROCESS_TIMEOUT_MESSAGE, status_code=504)
        except subprocess.CalledProcessError:
            # A package that passes the marker gate can still be unconvertible (a hand-built or
            # truncated zip). That is a property of the upload, so it answers 400 with copy a
            # user can act on, not a request-id-less 500.
            raise InvalidRequest(
                f"This {document_label} could not be converted. The file may be corrupt or use "
                "unsupported features."
            )
    finally:
        # A cleanup failure (e.g. a still-locking soffice.exe on Windows) must never mask
        # the conversion's own success/error result; leftovers are reaped by prune_tmp()
        # at instance startup.
        try:
            shutil.rmtree(profile_dir, ignore_errors=True)
        except OSError:
            logger.warning(
                "Failed to remove LibreOffice profile dir %s; prune_tmp will reap it",
                profile_dir,
                exc_info=True,
            )

    base_name = os.path.splitext(os.path.basename(file_path))[0]
    generated_pdf = os.path.join(output_dir, f"{base_name}.pdf")
    if not os.path.exists(generated_pdf):
        raise InvalidRequest(
            f"This {document_label} could not be converted. The file may be corrupt or use "
            "unsupported features."
        )

    return generated_pdf


def run_office_to_pdf_task(
    file_path: str,
    original_filename: str | None = None,
    *,
    format_label: str,
    document_label: str | None = None,
    missing_message: str | None = None,
    converter: Callable[..., str] = convert_office_to_pdf,
) -> FileArtifact:
    """Resolve, convert an Office document to PDF via LibreOffice, and clean up temp files."""
    logger.info("Starting %s to PDF task for %s", format_label, file_path)

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    tmp_dir = ensure_tmp_dir()
    output_filename = f"converted_{uuid.uuid4()}.pdf"
    output_path = os.path.join(tmp_dir, output_filename)
    generated_pdf: str | None = None
    keep_output = False

    convert_kwargs: dict[str, str] = {}
    if document_label is not None:
        convert_kwargs["document_label"] = document_label
    if missing_message is not None:
        convert_kwargs["missing_message"] = missing_message

    try:
        generated_pdf = converter(resolved_path, tmp_dir, **convert_kwargs)
        if generated_pdf != output_path:
            shutil.move(generated_pdf, output_path)

        download_name = output_name("converted", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error("%s to PDF conversion failed: %s", format_label, e)
        raise e
    finally:
        cleanup_paths(resolved_path)
        if not keep_output:
            cleanup_paths(output_path, generated_pdf)
