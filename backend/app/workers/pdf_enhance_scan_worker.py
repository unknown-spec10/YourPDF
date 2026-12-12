"""Child entrypoint for OCR scan cleanup.

Thread caps are set before NumPy/OpenCV import: Cloud Run runs this service with one request at
a time, and OpenCV's default worker pool otherwise oversubscribes a 2-vCPU instance.
"""

from __future__ import annotations

import os

for _name in (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_name, "1")

from pathlib import Path  # noqa: E402

import cv2  # noqa: E402

from app.tasks.pdf.enhance_scan.engine import enhance_scan_path  # noqa: E402
from app.tasks.pdf.enhance_scan.spec import (  # noqa: E402
    MAX_ENHANCE_PIXELS,
    MAX_SCANNED_PAGES,
    parse_options,
)
from app.workers.protocol import serve  # noqa: E402

cv2.setNumThreads(1)


def _handler(request: dict, output_dir: Path) -> dict:
    raw_options = request.get("options")
    if not isinstance(raw_options, dict):
        raw_options = {}
    options = parse_options(
        mode=raw_options.get("mode"),
        deskew=raw_options.get("deskew"),
        remove_shadows=raw_options.get("remove_shadows"),
        only_scanned_pages=raw_options.get("only_scanned_pages"),
        dpi=raw_options.get("dpi"),
        lossless_pdf=bool(raw_options.get("lossless_pdf", True)),
    )
    output_path = output_dir / "result.pdf"
    payload = enhance_scan_path(
        str(request["input_path"]),
        str(output_path),
        options=options,
        time_budget_sec=int(request.get("time_budget_sec") or 45),
        max_scanned_pages=int(request.get("max_scanned_pages") or MAX_SCANNED_PAGES),
        max_page_pixels=int(request.get("max_page_pixels") or MAX_ENHANCE_PIXELS),
    )
    return {"artifacts": {"file": output_path.name}, **payload}


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
