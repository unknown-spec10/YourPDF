"""Child entrypoint for Edit PDF (AcroForm inspection and editing).

PyMuPDF stays strictly inside this child process.
"""

from __future__ import annotations

from pathlib import Path

from app.errors import DomainError
from app.tasks.pdf.edit.engine import apply_edits, inspect_forms
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    mode = request.get("mode")
    if mode == "inspect_forms":
        return inspect_forms(
            str(request["input_path"]),
            max_pages=int(request.get("max_pages", 300) or 0),
        )

    if mode == "apply":
        out_path = output_dir / "edited.pdf"
        meta = apply_edits(
            str(request["input_path"]),
            annotations=list(request.get("annotations") or []),
            form_updates=list(request.get("form_updates") or []),
            asset_paths=[str(p) for p in (request.get("asset_paths") or [])],
            flatten_output=bool(request.get("flatten_output", False)),
            max_pages=int(request.get("max_pages", 300) or 0),
            output_path=str(out_path),
        )
        signatures_invalidated = (
            bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
        )
        return {
            "artifacts": {"pdf": "edited.pdf"},
            "signatures_invalidated": signatures_invalidated,
            "annotations_applied": int(meta.get("annotations_applied", 0))
            if isinstance(meta, dict)
            else 0,
            "forms_updated": int(meta.get("forms_updated", 0)) if isinstance(meta, dict) else 0,
        }

    raise DomainError("Unknown Edit PDF worker mode.")


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
