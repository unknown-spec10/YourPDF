"""Tiny worker used only by test_worker_runner.py."""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    parser.add_argument("--result", required=True)
    args = parser.parse_args()

    request = json.loads(Path(args.request).read_text(encoding="utf-8"))
    mode = request.get("mode", "ok")
    result = Path(args.result)

    if mode == "sleep":
        time.sleep(30)
    if mode == "exit":
        return 3
    if mode == "print":
        print("PYMUPDF HINT: stdout noise")
    if mode == "encrypted":
        result.write_text(
            json.dumps(
                {
                    "version": 1,
                    "ok": False,
                    "error": {"kind": "encrypted", "message": "Unlock this PDF first."},
                }
            ),
            encoding="utf-8",
        )
        return 0
    if mode == "garbage":
        result.write_text("not json at all", encoding="utf-8")
        return 0
    if mode == "version":
        result.write_text('{"version": 99, "ok": true, "artifacts": {}}', encoding="utf-8")
        return 0
    if mode == "escape":
        result.write_text(
            json.dumps(
                {
                    "version": 1,
                    "ok": True,
                    "artifacts": {"markdown": "../../escape.md"},
                }
            ),
            encoding="utf-8",
        )
        return 0

    output_dir = Path(request["output_dir"])
    (output_dir / "output.md").write_text(request.get("text", "hello"), encoding="utf-8")
    result.write_text(
        json.dumps(
            {
                "version": 1,
                "ok": True,
                "artifacts": {"markdown": "output.md"},
                "page_count": 1,
                "word_count": 1,
            }
        ),
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
