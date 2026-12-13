"""PyMuPDF embedded image extraction engine. Imported only by the worker process and tests."""

from __future__ import annotations

import io
from dataclasses import dataclass
from pathlib import Path

import pymupdf
from PIL import Image

from app.errors import InvalidRequest
from app.limits import (
    MAX_EXTRACTED_BYTES,
    MAX_EXTRACTED_IMAGES,
    MAX_IMAGE_DIMENSION,
    validate_source_pages,
)
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.pages_spec import _parse_watermark_pages

_ALPHA_MODES = frozenset({"RGBA", "LA", "PA"})
_DIRECT_DECODE_EXTS = frozenset({"png", "jpg", "webp", "bmp", "tiff", "tif", "gif"})


@dataclass
class ExtractionResult:
    image_files: list[tuple[str, Path]]
    images_truncated: bool
    ext: str
    size_truncated: bool = False


def _check_dimensions(width: int, height: int) -> None:
    if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION:
        raise InvalidRequest(
            f"Embedded image dimensions must be at most {MAX_IMAGE_DIMENSION} pixels on each side."
        )


def _xref_within_dimension_limits(doc: pymupdf.Document, xref: int) -> bool:
    """Pre-check an XObject's /Width and /Height from its dictionary, before any Pixmap
    allocation. Non-integer/indirect values skip the pre-check (the post-decode check stands)."""
    for key in ("Width", "Height"):
        key_type, key_val = doc.xref_get_key(xref, key)
        if key_type in ("int", "float"):
            try:
                if int(float(key_val)) > MAX_IMAGE_DIMENSION:
                    return False
            except ValueError:
                continue
    return True


def _pixmap_to_pil(doc: pymupdf.Document, xref: int, smask: int) -> Image.Image:
    pix = pymupdf.Pixmap(doc, xref)
    _check_dimensions(pix.width, pix.height)

    if pix.n - int(bool(pix.alpha)) >= 4:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)

    if smask:
        if not _xref_within_dimension_limits(doc, smask):
            raise InvalidRequest(
                f"Embedded image dimensions must be at most {MAX_IMAGE_DIMENSION} pixels on each side."
            )
        mask_pix = pymupdf.Pixmap(doc, smask)
        _check_dimensions(mask_pix.width, mask_pix.height)
        if pix.alpha:
            pix = pymupdf.Pixmap(pix, 0)
        if pix.width == mask_pix.width and pix.height == mask_pix.height:
            pix = pymupdf.Pixmap(pix, mask_pix)

    if pix.colorspace is not None and pix.colorspace.n == 1:
        mode = "LA" if pix.alpha else "L"
    else:
        if pix.n - int(bool(pix.alpha)) != 3:
            pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
        mode = "RGBA" if pix.alpha else "RGB"

    return Image.frombytes(mode, (pix.width, pix.height), pix.samples)


def _save_pil_image(img: Image.Image, out_path: Path, target_ext: str, quality: int) -> None:
    owned: list[Image.Image] = []
    working = img
    try:
        has_alpha = working.mode in _ALPHA_MODES or (
            working.mode == "P" and "transparency" in working.info
        )
        if target_ext == "jpg":
            if has_alpha:
                rgba = working.convert("RGBA")
                owned.append(rgba)
                bg = Image.new("RGB", rgba.size, (255, 255, 255))
                owned.append(bg)
                bg.paste(rgba, mask=rgba.getchannel("A"))
                working = bg
            elif working.mode not in {"RGB", "L"}:
                converted = working.convert("RGB")
                owned.append(converted)
                working = converted
            working.save(out_path, format="JPEG", quality=quality, optimize=True)
        elif target_ext == "webp":
            if has_alpha:
                if working.mode != "RGBA":
                    converted = working.convert("RGBA")
                    owned.append(converted)
                    working = converted
            elif working.mode != "RGB":
                converted = working.convert("RGB")
                owned.append(converted)
                working = converted
            working.save(out_path, format="WEBP", quality=quality)
        else:
            if working.mode == "CMYK":
                converted = working.convert("RGB")
                owned.append(converted)
                working = converted
            working.save(out_path, format="PNG")
    finally:
        for extra in owned:
            extra.close()


def extract(request: dict) -> ExtractionResult:
    input_path = Path(str(request["input_path"]))
    output_dir = Path(str(request["output_dir"]))
    raw_format = str(request.get("format") or "png").strip().lower()
    target_ext = "jpg" if raw_format in {"jpg", "jpeg"} else raw_format
    quality = int(request.get("quality", 85))
    raw_pages = str(request.get("pages", "all"))
    max_pages = int(request.get("max_pages", 0) or 0)
    max_images = int(request.get("max_images", MAX_EXTRACTED_IMAGES) or MAX_EXTRACTED_IMAGES)
    if max_images <= 0:
        max_images = MAX_EXTRACTED_IMAGES
    max_bytes = int(request.get("max_bytes", MAX_EXTRACTED_BYTES) or MAX_EXTRACTED_BYTES)
    if max_bytes <= 0:
        max_bytes = MAX_EXTRACTED_BYTES

    try:
        doc = pymupdf.open(input_path)
    except Exception:
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        )

    try:
        if doc.needs_pass and not doc.authenticate(""):
            raise EncryptedPdf("Unlock this PDF before processing.")

        pages = _parse_watermark_pages(raw_pages, doc.page_count)
        validate_source_pages(len(pages), limit=max_pages)

        images_dir = output_dir / "extracted"
        images_dir.mkdir(parents=True, exist_ok=True)

        seen_xrefs: set[int] = set()
        image_files: list[tuple[str, Path]] = []
        images_truncated = False
        size_truncated = False
        total_bytes = 0

        for page_index in pages:
            page = doc[page_index]
            page_img_num = 0

            for image in page.get_images(full=True):
                xref = int(image[0])
                if xref in seen_xrefs:
                    continue
                if len(seen_xrefs) >= max_images:
                    images_truncated = True
                    break

                try:
                    data = doc.extract_image(xref)
                    if not data:
                        continue

                    width = int(data.get("width") or 0)
                    height = int(data.get("height") or 0)
                    _check_dimensions(width, height)

                    src_ext_raw = str(data.get("ext") or "").lower()
                    src_ext = "jpg" if src_ext_raw in {"jpg", "jpeg"} else src_ext_raw
                    payload = data.get("image") or b""
                    smask = int(data.get("smask") or 0)
                    colorspace = str(data.get("cs-name") or "").lower()
                    is_cmyk = "cmyk" in colorspace

                    page_img_num += 1
                    arcname = f"image_p{page_index + 1}_{page_img_num}.{target_ext}"
                    out_path = images_dir / arcname

                    can_passthrough = (
                        bool(payload)
                        and src_ext == target_ext
                        and target_ext in {"jpg", "png"}
                        and not smask
                        and not is_cmyk
                    )

                    if can_passthrough:
                        out_path.write_bytes(payload)
                    elif smask or is_cmyk or not payload or src_ext not in _DIRECT_DECODE_EXTS:
                        pil_img = _pixmap_to_pil(doc, xref, smask)
                        try:
                            _save_pil_image(pil_img, out_path, target_ext, quality)
                        finally:
                            pil_img.close()
                    else:
                        with Image.open(io.BytesIO(payload)) as pil_img:
                            _check_dimensions(*pil_img.size)
                            _save_pil_image(pil_img, out_path, target_ext, quality)
                except InvalidRequest:
                    raise
                except Exception as exc:
                    # One corrupt embedded image must answer 400, not fail the job as a 500.
                    raise InvalidRequest(
                        "An embedded image could not be decoded. It may be corrupt or truncated."
                    ) from exc

                written = out_path.stat().st_size
                if total_bytes + written > max_bytes:
                    out_path.unlink(missing_ok=True)
                    size_truncated = True
                    break
                total_bytes += written
                seen_xrefs.add(xref)
                image_files.append((arcname, out_path))

            if images_truncated or size_truncated:
                break

        if not image_files:
            if size_truncated:
                raise InvalidRequest(
                    "The embedded images exceed the extraction size limit "
                    f"({MAX_EXTRACTED_BYTES // (1024 * 1024)} MB). "
                    "Try extracting from a PDF with fewer or smaller images."
                )
            raise InvalidRequest(
                "No embedded images were found in this PDF. "
                "Try Pages to Images mode to convert full pages instead."
            )

        return ExtractionResult(
            image_files=image_files,
            images_truncated=images_truncated,
            ext=target_ext,
            size_truncated=size_truncated,
        )
    finally:
        doc.close()
