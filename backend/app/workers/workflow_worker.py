"""Child entrypoint for custom PDF workflows. Imports the step engine and existing tasks."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.workflow_engine import run_workflow
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    raw_assets = request.get("assets") or {}
    assets = {str(k): str(v) for k, v in raw_assets.items()} if isinstance(raw_assets, dict) else {}
    run_workflow(
        [str(path) for path in request["input_paths"]],
        list(request.get("steps") or []),
        str(output_dir),
        assets=assets or None,
    )
    return {"artifacts": {"pdf": "result.pdf"}}


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
