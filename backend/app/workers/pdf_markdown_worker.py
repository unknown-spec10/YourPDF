"""Child entrypoint for PDF → Markdown. The only module that imports the PyMuPDF engine."""

from __future__ import annotations

import zipfile
from pathlib import Path

from app.tasks.pdf.markdown.engine import convert
from app.workers.protocol import serve


def _write_zip(output_dir: Path, image_files: list[tuple[str, Path]]) -> None:
    with zipfile.ZipFile(output_dir / "result.zip", "w", zipfile.ZIP_DEFLATED) as archive:
        archive.write(output_dir / "output.md", arcname="output.md")
        for arcname, path in image_files:
            if path.is_file():
                archive.write(path, arcname=arcname, compress_type=zipfile.ZIP_STORED)


def _handler(request: dict, output_dir: Path) -> dict:
    conversion = convert(request)
    (output_dir / "output.md").write_text(conversion.markdown, encoding="utf-8", newline="\n")

    zip_name = None
    if request.get("include_images") and conversion.markdown:
        _write_zip(output_dir, conversion.image_files)
        zip_name = "result.zip"

    return {
        "artifacts": {"markdown": "output.md", "zip": zip_name},
        "page_count": conversion.page_count,
        "word_count": conversion.word_count,
        "scanned_pages": conversion.scanned_pages,
        "warnings": conversion.warnings,
        "images_truncated": conversion.images_truncated,
    }


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
