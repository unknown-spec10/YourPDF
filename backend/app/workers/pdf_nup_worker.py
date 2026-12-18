"""Child entrypoint for N-up PDF imposition. PyMuPDF stays inside this process."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.nup.engine import nup_pdf
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    out_path = output_dir / "nup.pdf"
    meta = nup_pdf(
        str(request["input_path"]),
        pages_per_sheet=int(request.get("pages_per_sheet", 4)),
        paper_size=str(request.get("paper_size", "a4")),
        orientation=str(request.get("orientation", "auto")),
        order=str(request.get("order", "ltr")),
        margin=float(request.get("margin", 18.0)),
        spacing=float(request.get("spacing", 12.0)),
        border=bool(request.get("border", False)),
        border_color=str(request.get("border_color", "gray")),
        pages=str(request.get("pages", "all")),
        max_pages=int(request.get("max_pages", 300) or 0),
        output_path=str(out_path),
    )
    signatures_invalidated = (
        bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
    )
    return {
        "artifacts": {"pdf": "nup.pdf"},
        "signatures_invalidated": signatures_invalidated,
    }


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
