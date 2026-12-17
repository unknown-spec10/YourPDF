"""Child entrypoint for PDF repair stage 1. pikepdf/libqpdf stays inside this process."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.repair.engine import check_not_encrypted, repair_stage1
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    max_pages = int(request.get("max_pages", 300) or 0)
    if request.get("op") == "check_encrypted":
        check_not_encrypted(str(request["input_path"]), max_pages=max_pages)
        return {"artifacts": {}, "checked": True}
    out_path = output_dir / "repaired.pdf"
    page_count = repair_stage1(
        str(request["input_path"]),
        str(out_path),
        max_pages=max_pages,
    )
    return {
        "artifacts": {"pdf": "repaired.pdf"},
        "page_count": page_count,
        "stage": "pikepdf",
    }


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
