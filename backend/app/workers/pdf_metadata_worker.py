"""Child entrypoint for PDF metadata inspection and editing/scrubbing.

PyMuPDF stays inside this process.
"""

from __future__ import annotations

from pathlib import Path

from app.errors import DomainError
from app.tasks.pdf.metadata.engine import apply_metadata, inspect_metadata
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    mode = request.get("mode")
    if mode == "inspect":
        return inspect_metadata(
            str(request["input_path"]),
            max_pages=int(request.get("max_pages", 300) or 0),
        )

    if mode == "apply":
        out_path = output_dir / "metadata.pdf"
        raw_standard = request.get("standard_fields")
        raw_custom = request.get("custom_fields")
        meta = apply_metadata(
            str(request["input_path"]),
            mode=str(request.get("apply_mode") or "edit"),
            standard_fields=dict(raw_standard) if isinstance(raw_standard, dict) else {},
            custom_fields=dict(raw_custom) if isinstance(raw_custom, dict) else {},
            clear_xmp=bool(request.get("clear_xmp", False)),
            max_pages=int(request.get("max_pages", 300) or 0),
            output_path=str(out_path),
        )
        signatures_invalidated = (
            bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
        )
        return {
            "artifacts": {"pdf": "metadata.pdf"},
            "signatures_invalidated": signatures_invalidated,
        }

    raise DomainError("Unknown metadata worker mode.")


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
