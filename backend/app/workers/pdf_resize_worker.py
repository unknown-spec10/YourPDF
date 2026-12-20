"""Child entrypoint for PDF page resizing. PyMuPDF stays inside this process."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.resize.engine import resize_pdf
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    out_path = output_dir / "resized.pdf"
    raw_width = request.get("width")
    raw_height = request.get("height")
    meta = resize_pdf(
        str(request["input_path"]),
        paper_size=str(request.get("paper_size", "a4")),
        width=float(raw_width) if raw_width is not None else None,
        height=float(raw_height) if raw_height is not None else None,
        unit=str(request.get("unit", "mm")),
        orientation=str(request.get("orientation", "auto")),
        scale_mode=str(request.get("scale_mode", "fit")),
        margin=float(request.get("margin", 0.0)),
        pages=str(request.get("pages", "all")),
        max_pages=int(request.get("max_pages", 300) or 0),
        output_path=str(out_path),
    )
    signatures_invalidated = (
        bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
    )
    return {
        "artifacts": {"pdf": "resized.pdf"},
        "signatures_invalidated": signatures_invalidated,
    }


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
