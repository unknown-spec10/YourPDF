"""Child entrypoint for PII detection and redaction. PyMuPDF stays inside this process."""

from __future__ import annotations

from pathlib import Path

from app.errors import DomainError
from app.tasks.pdf.redact.engine import apply_redactions, detect_pii
from app.tasks.pdf.redact.pii import MAX_PII_MATCHES
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    mode = request.get("mode")
    if mode == "detect":
        return detect_pii(
            str(request["input_path"]),
            categories=list(request.get("categories") or []),
            custom_terms=list(request.get("custom_terms") or []),
            whole_word=bool(request.get("whole_word", False)),
            case_sensitive=bool(request.get("case_sensitive", False)),
            use_regex=bool(request.get("use_regex", False)),
            max_pages=int(request.get("max_pages", 300) or 0),
            max_matches=int(request.get("max_matches", MAX_PII_MATCHES) or 0),
            time_budget_sec=float(request.get("time_budget_sec", 50) or 0),
        )

    if mode == "apply":
        out_path = output_dir / "redacted.pdf"
        meta = apply_redactions(
            str(request["input_path"]),
            redactions=list(request.get("redactions") or []),
            strip_metadata=bool(request.get("strip_metadata", True)),
            fill_color=str(request.get("fill_color") or "#000000"),
            max_pages=int(request.get("max_pages", 300) or 0),
            output_path=str(out_path),
        )
        signatures_invalidated = (
            bool(meta.get("signatures_invalidated")) if isinstance(meta, dict) else False
        )
        return {
            "artifacts": {"pdf": "redacted.pdf"},
            "warnings": [],
            "signatures_invalidated": signatures_invalidated,
        }

    raise DomainError("Unknown redaction worker mode.")


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
