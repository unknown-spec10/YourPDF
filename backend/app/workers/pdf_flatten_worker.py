"""Child entrypoint for PDF flattening. PyMuPDF stays inside this process."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.flatten.engine import flatten_pdf
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    out_path = output_dir / "flattened.pdf"
    meta = flatten_pdf(
        str(request["input_path"]),
        flatten_forms=bool(request.get("flatten_forms", True)),
        flatten_annotations=bool(request.get("flatten_annotations", True)),
        max_pages=int(request.get("max_pages", 300) or 0),
        output_path=str(out_path),
    )
    signatures_invalidated = (
        bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
    )
    return {
        "artifacts": {"pdf": "flattened.pdf"},
        "signatures_invalidated": signatures_invalidated,
    }


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
