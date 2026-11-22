"""Child entrypoint for PDF comparison. PyMuPDF and NumPy stay inside this process."""

from __future__ import annotations

from pathlib import Path

from app.errors import DomainError
from app.tasks.pdf.compare.engine import compare_text
from app.tasks.pdf.compare.visual import visual_diff
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    mode = request.get("mode")

    if mode == "text":
        return compare_text(
            str(request["input_path_a"]),
            str(request["input_path_b"]),
            page_offset=int(request.get("page_offset", 0) or 0),
            page_limit=int(request.get("page_limit", 50) or 50),
            max_pages=int(request.get("max_pages", 300) or 0),
            time_budget_sec=float(request.get("time_budget_sec", 50) or 0),
        )

    if mode == "visual":
        data, percent = visual_diff(
            str(request["input_path_a"]),
            str(request["input_path_b"]),
            page_a=int(request["page_a"]),
            page_b=int(request["page_b"]),
        )
        (output_dir / "diff.png").write_bytes(data)
        return {"artifacts": {"png": "diff.png"}, "changed_percent": percent}

    raise DomainError("Unknown comparison worker mode.")


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
