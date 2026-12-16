"""Child entrypoint for PDF to PowerPoint (.pptx). Imports the PyMuPDF/python-pptx engine."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.presentation.engine import convert
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    output_path = output_dir / "output.pptx"
    meta = convert(request, output_path)
    return {"artifacts": {"pptx": "output.pptx"}, "notice_code": meta.get("notice_code")}


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
