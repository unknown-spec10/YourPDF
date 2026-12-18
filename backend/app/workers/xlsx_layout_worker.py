"""Child entrypoint for isolated XLSX worksheet print-settings patching."""

from __future__ import annotations

from pathlib import Path

from app.limits import (
    MAX_XLSX_LAYOUT_CELLS,
    MAX_XLSX_LAYOUT_FRAGMENT_MB,
    MAX_XLSX_LAYOUT_WORKSHEET_MB,
)
from app.tasks.xlsx_layout import patch_xlsx_print_settings
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    out_path = output_dir / "prepared.xlsx"
    patch_xlsx_print_settings(
        str(request["input_path"]),
        str(out_path),
        orientation=str(request.get("orientation") or "auto"),
        fit_to_page=str(request.get("fit_to_page") or "none"),
        max_worksheet_mb=int(request.get("max_worksheet_mb", MAX_XLSX_LAYOUT_WORKSHEET_MB)),
        max_fragment_mb=int(request.get("max_fragment_mb", MAX_XLSX_LAYOUT_FRAGMENT_MB)),
        max_cells=int(request.get("max_cells", MAX_XLSX_LAYOUT_CELLS)),
    )
    return {"artifacts": {"xlsx": "prepared.xlsx"}}


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
