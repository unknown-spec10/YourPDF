"""Child-side step engine for custom workflows.

Imported **only** by ``app.workers.workflow_worker``. It is the one module that imports the
other PDF tasks, so the request process never loads the chain engine — mirroring the
parent/engine split every other worker-backed package already has.
"""

from __future__ import annotations

import logging
import shutil
from pathlib import Path

from pypdf import PdfReader

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.pdf_security import protect_pdf_bytes, unlock_pdf_bytes
from app.tasks.common import FileArtifact, cleanup_paths
from app.tasks.pdf.annotate import add_page_numbers_task, watermark_pdf_task
from app.tasks.pdf.compress import compress_pdf_task
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.enhance_scan.engine import enhance_scan_path
from app.tasks.pdf.enhance_scan.spec import EnhanceOptions
from app.tasks.pdf.flatten.engine import flatten_pdf
from app.tasks.pdf.merge_split import merge_pdfs_task, split_pdf_task
from app.tasks.pdf.metadata.engine import apply_metadata
from app.tasks.pdf.nup.engine import nup_pdf
from app.tasks.pdf.ocr import ocr_pdf_task
from app.tasks.pdf.repair.task import repair_pdf_task
from app.tasks.pdf.resize import resize_pdf_task
from app.tasks.pdf.transform import crop_pdf_task, organize_pdf_task, rotate_pdf_task
from app.tasks.pdf.workflow_spec import validate_files_for_steps, validate_steps

logger = logging.getLogger(__name__)

_ENCRYPTED_INPUT_MESSAGE = "Unlock this PDF before running this workflow."


def _is_encrypted_path(path: str) -> bool:
    try:
        return PdfReader(path).is_encrypted
    except Exception:
        # A malformed file is the step's problem; it will produce a safe failure message.
        return False


def _refuse_encrypted_inputs(input_paths: list[str], first_tool: str) -> None:
    """Refuse an encrypted upload unless the chain starts by unlocking it.

    Checked once, on the files we were given. Every later step consumes bytes this process
    produced, and none of those steps can emit encryption (``protect`` is final), so
    re-opening each intermediate with ``PdfReader`` proved nothing and cost a full parse
    per step.
    """
    if first_tool == "unlock":
        return
    for path in input_paths:
        if _is_encrypted_path(path):
            raise EncryptedPdf(_ENCRYPTED_INPUT_MESSAGE)


def _step_failure(index: int, tool: str, exc: Exception) -> InvalidRequest:
    status = 400
    code: str | None = None
    if isinstance(exc, DomainError):
        detail = exc.detail or str(exc)
        # A timeout is a 504 on the direct routes; the chain must not relabel it 400.
        status = exc.http_status
        code = getattr(exc, "code", None)
    elif isinstance(exc, ValueError):
        # pdf_security uses ValueError with user-facing copy for wrong/empty passwords.
        detail = str(exc)
        if tool == "unlock":
            code = "UNLOCK_FAILED"
    else:
        logger.exception("Workflow step %s (%s) failed", index + 1, tool)
        detail = "The document may be unsupported or the tool may be unavailable."
    return InvalidRequest(
        f"Step {index + 1} ({tool}) failed: {detail}",
        status_code=status,
        code=code,
    )


def _materialize_step_output(result: FileArtifact | bytes | tuple, dest: Path) -> Path:
    if isinstance(result, FileArtifact):
        try:
            shutil.move(result.path, str(dest))
        finally:
            result.cleanup()
        return dest
    if isinstance(result, tuple):
        data = result[0]
        if isinstance(data, FileArtifact):
            return _materialize_step_output(data, dest)
        dest.write_bytes(data)
        return dest
    dest.write_bytes(result)
    return dest


def _unwrap_step_result(result: FileArtifact | bytes | tuple) -> FileArtifact | bytes:
    if isinstance(result, tuple):
        return result[0]
    return result


def _run_path_step(
    tool: str,
    options: dict,
    input_path: str,
    *,
    assets: dict[str, str] | None = None,
) -> FileArtifact | bytes:
    if tool == "split_range":
        return _unwrap_step_result(
            split_pdf_task(
                input_path,
                mode="custom",
                pages_spec=options["pages"],
                original_filename=None,
            )
        )
    if tool == "organize":
        return _unwrap_step_result(
            organize_pdf_task(
                input_path,
                page_order=options["page_order"],
                original_filename=None,
            )
        )
    if tool == "compress":
        res = compress_pdf_task(
            input_path,
            options.get("level", "medium"),
            original_filename=None,
            target_kb=options.get("target_kb"),
            grayscale=bool(options.get("grayscale", False)),
            linearize=bool(options.get("linearize", False)),
        )
        return res.output
    if tool == "rotate":
        angle = options.get("angle")
        return _unwrap_step_result(
            rotate_pdf_task(
                input_path,
                float(angle) if angle is not None else None,
                original_filename=None,
                page_rotations=options.get("page_rotations"),
            )
        )
    if tool == "crop":
        return _unwrap_step_result(
            crop_pdf_task(
                input_path,
                x0=float(options["x0"]),
                y0=float(options["y0"]),
                x1=float(options["x1"]),
                y1=float(options["y1"]),
                pages=options.get("pages", "all"),
                original_filename=None,
            )
        )
    if tool == "nup":
        output = nup_pdf(
            input_path,
            pages_per_sheet=int(options.get("pages_per_sheet", 4)),
            paper_size=str(options.get("paper_size", "a4")),
            orientation=str(options.get("orientation", "auto")),
            order=str(options.get("order", "ltr")),
            margin=float(options.get("margin", 18.0)),
            spacing=float(options.get("spacing", 12.0)),
            border=bool(options.get("border", False)),
            border_color=str(options.get("border_color", "gray")),
            pages=str(options.get("pages", "all")),
            max_pages=settings.max_source_pages,
        )
        assert isinstance(output, bytes)
        return output
    if tool == "resize":
        return _unwrap_step_result(
            resize_pdf_task(
                input_path,
                paper_size=str(options.get("paper_size", "a4")),
                width=float(options["width"]) if options.get("width") is not None else None,
                height=float(options["height"]) if options.get("height") is not None else None,
                unit=str(options.get("unit", "mm")),
                orientation=str(options.get("orientation", "auto")),
                scale_mode=str(options.get("scale_mode", "fit")),
                margin=float(options.get("margin", 0.0)),
                pages=str(options.get("pages", "all")),
                original_filename=None,
            )
        )
    if tool == "watermark":
        asset_key = options.get("asset_key")
        if asset_key:
            asset_path = (assets or {}).get(str(asset_key))
            if not asset_path:
                raise InvalidRequest(f"Missing watermark image for asset_key '{asset_key}'.")
            source = Path(input_path)
            staged_asset = source.with_name(f"{source.stem}_wm_asset{Path(asset_path).suffix}")
            shutil.copyfile(asset_path, staged_asset)
            try:
                return _unwrap_step_result(
                    watermark_pdf_task(
                        input_path,
                        text="",
                        opacity=options["opacity"],
                        rotation=options["rotation"],
                        pages=options["pages"],
                        original_filename=None,
                        image_path=str(staged_asset),
                        position=options["position"],
                        tile=options["tile"],
                        layer=options["layer"],
                        image_scale=float(options.get("image_scale", 0.25)),
                    )
                )
            finally:
                cleanup_paths(str(staged_asset))
        return _unwrap_step_result(
            watermark_pdf_task(
                input_path,
                text=options["text"],
                color=options["color"],
                opacity=options["opacity"],
                rotation=options["rotation"],
                font_size=options["font_size"],
                pages=options["pages"],
                original_filename=None,
                font_name=options.get("font_name", "Helvetica"),
                position=options["position"],
                tile=options["tile"],
                layer=options["layer"],
            )
        )
    if tool == "page_numbers":
        return _unwrap_step_result(
            add_page_numbers_task(
                input_path,
                position=options["position"],
                pages=options["pages"],
                skip_first=options["skip_first"],
                start_number=options["start_number"],
                format_template=options["format_template"],
                font_name=options["font_name"],
                font_size=options["font_size"],
                color=options["color"],
                margin=options["margin"],
                original_filename=None,
                page_mode=options["page_mode"],
                slots=options.get("slots"),
                bates_prefix=options.get("bates_prefix", ""),
                bates_suffix=options.get("bates_suffix", ""),
                bates_digits=options.get("bates_digits", 6),
                date_format=options.get("date_format", "%Y-%m-%d"),
            )
        )
    if tool == "ocr":
        # The workflow worker is already a child process, so run the enhancement engine
        # directly instead of spawning a second worker. Lossless output flags preserve the
        # cleaned raster before recognition.
        ocr_mode = str(options.get("ocr_mode", "skip"))
        auto_rotate = bool(options.get("auto_rotate", False))
        if options.get("preprocess"):
            source = Path(input_path)
            enhanced_path = source.with_name(f"{source.stem}_enhanced.pdf")
            try:
                try:
                    enhance_scan_path(
                        input_path,
                        str(enhanced_path),
                        options=EnhanceOptions(
                            mode=options.get("mode", "ocr_clean"),
                            deskew=bool(options.get("deskew", True)),
                            remove_shadows=bool(options.get("remove_shadows", True)),
                            only_scanned_pages=bool(options.get("only_scanned_pages", True)),
                            dpi=int(options.get("dpi", 300)),
                            lossless_pdf=True,
                        ),
                    )
                except (DomainError, RuntimeError):
                    # Cleanup is an optimization, not a gate: a >40-page scan, an oversized
                    # page, a slow cleanup or a crashed cleanup worker must still get OCR on
                    # the original, exactly as the standalone /ocr route does. Without this
                    # the whole workflow died on a 400/504 where /ocr succeeded.
                    logger.warning("Workflow scan cleanup skipped; OCR continues on the original")
                    return _unwrap_step_result(
                        ocr_pdf_task(
                            input_path,
                            language=options["language"],
                            original_filename=None,
                            lossless=True,
                            ocr_mode=ocr_mode,
                            auto_rotate=auto_rotate,
                        )
                    )
                return _unwrap_step_result(
                    ocr_pdf_task(
                        str(enhanced_path),
                        language=options["language"],
                        original_filename=None,
                        lossless=True,
                        ocr_mode=ocr_mode,
                        auto_rotate=auto_rotate,
                    )
                )
            finally:
                cleanup_paths(str(enhanced_path))
        return _unwrap_step_result(
            ocr_pdf_task(
                input_path,
                language=options["language"],
                original_filename=None,
                lossless=True,
                ocr_mode=ocr_mode,
                auto_rotate=auto_rotate,
            )
        )
    if tool == "flatten":
        output = flatten_pdf(
            input_path,
            flatten_forms=bool(options.get("flatten_forms", True)),
            flatten_annotations=bool(options.get("flatten_annotations", True)),
            max_pages=settings.max_source_pages,
        )
        assert isinstance(output, bytes)
        return output
    if tool == "metadata":
        output = apply_metadata(
            input_path,
            mode=str(options.get("mode", "edit")),
            standard_fields=dict(options.get("standard_fields") or {}),
            custom_fields=dict(options.get("custom_fields") or {}),
            clear_xmp=bool(options.get("clear_xmp", False)),
            max_pages=settings.max_source_pages,
        )
        assert isinstance(output, bytes)
        return output
    if tool == "repair":
        # Run repair through its own isolated worker session (libqpdf/Ghostscript never
        # execute inside the workflow worker process).
        result = repair_pdf_task(
            input_path,
            mode=str(options.get("mode", "auto")),
            original_filename=None,
        )
        return result.output
    # Unreachable: `validate_steps` rejects an unknown tool before this runs.
    raise InvalidRequest(f"Unsupported workflow step '{tool}'.")


def run_workflow(
    input_paths: list[str],
    steps: list[dict],
    output_dir: str,
    *,
    assets: dict[str, str] | None = None,
) -> None:
    """Run a validated chain and write ``result.pdf`` under ``output_dir``.

    Raises EncryptedPdf for an encrypted input at a non-unlock step, and InvalidRequest for
    every user-actionable step failure. Generic task errors are logged but never echo paths.
    """
    normalized = validate_steps(steps)
    validate_files_for_steps(normalized, len(input_paths))
    # Once, before any step runs: only the uploaded inputs can still be encrypted.
    _refuse_encrypted_inputs(input_paths, normalized[0]["tool"])

    output_root = Path(output_dir)
    work_dir = output_root / "workflow"
    work_dir.mkdir(parents=True, exist_ok=True)
    current_paths = [str(Path(path)) for path in input_paths]
    current_file: Path | None = None

    try:
        for index, step in enumerate(normalized):
            tool = step["tool"]
            options = step["options"]
            step_out = work_dir / f"step_{index + 1}_output.pdf"
            try:
                if tool == "merge":
                    # Merge is allowed only at index 0 by the validator.
                    # Copy inputs so the parent retains cleanup ownership if merge fails.
                    staged = []
                    for i, src in enumerate(current_paths):
                        dst = work_dir / f"step_{index + 1}_merge_{i}.pdf"
                        shutil.copyfile(src, dst)
                        staged.append(str(dst))
                    result = merge_pdfs_task(staged, original_filename=None)
                    current_file = _materialize_step_output(result, step_out)
                    current_paths = []
                elif tool == "unlock":
                    source_path = (
                        current_file if current_file is not None else Path(current_paths[0])
                    )
                    data = unlock_pdf_bytes(source_path.read_bytes(), options["password"])
                    if current_file is not None:
                        cleanup_paths(str(current_file))
                    step_out.write_bytes(data)
                    current_file = step_out
                    current_paths = []
                elif tool == "protect":
                    source_path = (
                        current_file if current_file is not None else Path(current_paths[0])
                    )
                    data = protect_pdf_bytes(
                        source_path.read_bytes(),
                        options.get("password", ""),
                        owner_password=options.get("owner_password"),
                        permissions_flag=options.get("permissions_flag"),
                    )
                    if current_file is not None:
                        cleanup_paths(str(current_file))
                    step_out.write_bytes(data)
                    current_file = step_out
                    current_paths = []
                else:
                    if current_file is None:
                        input_path = work_dir / f"step_{index + 1}_input.pdf"
                        shutil.copyfile(current_paths[0], input_path)
                        current_paths = []
                    else:
                        input_path = current_file
                    result = _run_path_step(tool, options, str(input_path), assets=assets)
                    current_file = _materialize_step_output(result, step_out)
                if (
                    not current_file
                    or not current_file.exists()
                    or current_file.stat().st_size == 0
                ):
                    raise InvalidRequest("the step produced no PDF")
            except EncryptedPdf:
                raise
            except Exception as exc:
                raise _step_failure(index, tool, exc) from exc

        if not current_file or not current_file.exists() or current_file.stat().st_size == 0:
            raise InvalidRequest("The workflow produced no PDF.")

        shutil.move(str(current_file), str(output_root / "result.pdf"))
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


__all__ = ["run_workflow"]
