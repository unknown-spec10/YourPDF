"""Child entrypoint for Markdown/HTML → PDF. WeasyPrint stays inside this process."""

from __future__ import annotations

from pathlib import Path

from app.tasks.pdf.web_to_pdf.render import render_to_pdf
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    raw_url = request.get("url")
    url = str(raw_url) if raw_url else None
    render_to_pdf(
        str(request["mode"]),
        str(request.get("content") or ""),
        page_size=str(request.get("page_size") or "A4"),
        orientation=str(request.get("orientation") or "portrait"),
        margins=str(request.get("margins") or "normal"),
        preset=str(request.get("preset") or "github"),
        allow_remote_images=bool(request.get("allow_remote_images")),
        output_path=str(output_dir / "output.pdf"),
        url=url,
        header_text=str(request.get("header_text") or ""),
        footer_text=str(request.get("footer_text") or ""),
        show_page_numbers=bool(request.get("show_page_numbers")),
    )
    return {"artifacts": {"pdf": "output.pdf"}}


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
