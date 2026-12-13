"""Child entrypoint for PDF embedded image extraction. Imports the PyMuPDF engine."""

from __future__ import annotations

import shutil
import zipfile
from pathlib import Path

from app.tasks.pdf.extract_images.engine import extract
from app.workers.protocol import serve


def _handler(request: dict, output_dir: Path) -> dict:
    result = extract(request)
    if len(result.image_files) == 1:
        _, src_path = result.image_files[0]
        artifact_name = f"single.{result.ext}"
        shutil.copyfile(src_path, output_dir / artifact_name)
        is_zip = False
    else:
        artifact_name = "result.zip"
        with zipfile.ZipFile(output_dir / artifact_name, "w", zipfile.ZIP_DEFLATED) as archive:
            for arcname, path in result.image_files:
                if path.is_file():
                    archive.write(path, arcname=arcname)
        is_zip = True

    return {
        "artifacts": {"file": artifact_name},
        "is_zip": is_zip,
        "ext": result.ext,
        "image_count": len(result.image_files),
        "images_truncated": result.images_truncated,
        "images_size_truncated": result.size_truncated,
    }


if __name__ == "__main__":
    raise SystemExit(serve(_handler))
