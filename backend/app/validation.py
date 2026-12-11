"""Upload validation: allowed types, plus the per-tool shape checks.

Size caps and the render budget live in :mod:`app.limits`, because they are also enforced from
inside tasks where importing FastAPI would be wrong. Extension allowlists stay here: they are
per-endpoint validation, called only from routers.
"""

import os
import posixpath
import re
from urllib.parse import urlsplit
import zipfile

from fastapi import UploadFile
from lxml import etree
from PIL import Image

from app.errors import InvalidRequest
from app.limits import (
    MAX_COMPRESS_IMAGE_DIMENSION,
    MAX_GATE_DECODE_PIXELS,
    MAX_IMAGE_DIMENSION,
    MAX_OFFICE_ENTRIES,
    MAX_OFFICE_PART_MB,
    MAX_OFFICE_TOTAL_MB,
    UploadTooLarge,
    validate_file_size,
    validate_total_size,
)
from app.svg_size import svg_intrinsic_size

__all__ = [
    "MAX_COMPRESS_IMAGE_DIMENSION",
    "MAX_IMAGE_DIMENSION",
    "validate_extension",
    "validate_image_file",
    "validate_image_content",
    "validate_office_content",
    "validate_dimension",
    "validate_opacity",
    "validate_choice",
    "validate_file_size",
    "validate_pdf_magic",
    "validate_pdf_pair",
    "validate_pdf_upload",
    "validate_dpi",
    "UploadTooLarge",
]

IMAGE_CONTENT_DETAIL = "This image could not be read — upload a valid PNG, JPG, JPEG or WEBP file."

IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp")

# Rasterising cost grows with the square of DPI: one A4 page at 2400 DPI is ~1 GB of pixels,
# which is a one-request OOM. The UI offers 100-300, so anything outside that is not a user.
MIN_DPI = 72
MAX_DPI = 300


def validate_dpi(dpi: int) -> int:
    """Clamp-validate the render resolution. Rejects rather than silently clamping, so a caller
    that asks for 1200 learns the limit instead of getting a different file than it requested."""
    if not (MIN_DPI <= dpi <= MAX_DPI):
        raise InvalidRequest(f"Resolution must be between {MIN_DPI} and {MAX_DPI} DPI.")
    return dpi


def validate_extension(filename: str, allowed_extensions, detail: str) -> str:
    """Case-insensitive extension check. Returns the lowered extension.

    Raises ``InvalidRequest`` so ``main.py`` maps it with every other domain refusal and the
    caller-provided ``detail`` stays byte-identical.
    """
    ext = os.path.splitext(filename.lower())[1]
    if ext not in allowed_extensions:
        raise InvalidRequest(detail)
    return ext


def validate_pdf_magic(file: UploadFile) -> None:
    """Reject a file that merely has a .pdf extension.

    The PDF header may be preceded by up to 1024 bytes of junk, which is legal enough for most
    readers, so search the first KiB rather than requiring it at offset zero. Always restore the
    read position: every caller then hands the same file to ``save_upload_file``.
    """
    stream = file.file
    try:
        head = stream.read(1024)
    finally:
        stream.seek(0)

    if b"%PDF-" not in head:
        raise InvalidRequest("This file is not a valid PDF.")


def validate_pdf_upload(
    file: UploadFile,
    *,
    max_size_mb: int | None = None,
    detail: str = "Only PDF files are supported.",
) -> None:
    """The complete upload gate for a PDF endpoint: size, extension, then magic bytes.

    Every PDF route needs all three; when each router wrote them out by hand one endpoint
    silently lost the magic check. Call this instead of the three primitives.
    """
    validate_file_size(file, max_size_mb)
    if os.path.splitext((file.filename or "").lower())[1] != ".pdf":
        raise InvalidRequest(detail)
    validate_pdf_magic(file)


def validate_pdf_pair(file_a: UploadFile, file_b: UploadFile) -> None:
    """Two-PDF endpoints (compare) need the aggregate cap *before* the per-file gates.

    The aggregate check reads sizes only, so running it first keeps the 30 MB refusal ahead of
    any extension/magic message for a request that is refused either way.
    """
    validate_total_size([file_a, file_b])
    validate_pdf_upload(file_a)
    validate_pdf_upload(file_b)


def validate_image_file(file: UploadFile) -> None:
    # Size is enforced by the shared limit; the type check is what makes it an image upload.
    validate_file_size(file)

    ext = os.path.splitext((file.filename or "").lower())[1]
    if ext not in [".jpg", ".jpeg", ".png", ".webp"]:
        raise InvalidRequest("Only JPG, JPEG, PNG, and WEBP image files are supported.")


def validate_image_content(
    file: UploadFile,
    *,
    allow_svg: bool = False,
    max_dimension: int = MAX_IMAGE_DIMENSION,
) -> None:
    """Decode the upload once at the gate so a bad image cannot reach a task as a 500.

    Pillow is already a parent-side dependency (image_tasks imports it at module level), so
    decoding here does not cross the worker boundary. ``verify()`` only reads headers; a
    truncated payload can still fail later, so ``load()`` is used to decode the whole image.
    The dimension cap also stops a decompression bomb before the full allocation happens.
    """
    name = (file.filename or "").lower()
    if allow_svg and name.endswith(".svg"):
        file.file.seek(0)
        # The whole buffer, not a 4 KiB window: a legal SVG can carry a long DOCTYPE or
        # comment header before the root element.
        raw = file.file.read()
        file.file.seek(0)
        if b"<svg" not in raw.lower():
            raise InvalidRequest(IMAGE_CONTENT_DETAIL)
        # resvg renders at the declared intrinsic size, which the upload controls: a
        # ~120-byte SVG declaring width="120000" used to become a 14.4 Gpx allocation in
        # the request process. Refuse it here, before any raster allocation.
        intrinsic = svg_intrinsic_size(raw.decode("utf-8", errors="ignore"))
        if intrinsic is None:
            raise InvalidRequest(
                "This SVG does not declare a readable size. Set explicit width and height "
                "attributes in pixels."
            )
        if intrinsic[0] > max_dimension or intrinsic[1] > max_dimension:
            raise InvalidRequest(
                f"SVG dimensions must be at most {max_dimension} pixels on each side. "
                "Upload a smaller SVG or use a custom render width."
            )
        return
    try:
        file.file.seek(0)
        with Image.open(file.file) as image:
            width, height = image.size
            if width > max_dimension or height > max_dimension:
                raise InvalidRequest(
                    f"Image dimensions must be at most {max_dimension} pixels on each side."
                )
            if width * height <= MAX_GATE_DECODE_PIXELS:
                image.load()
            # Above the budget the header is the proof: the task is the one full decode and
            # downscales while decoding, so the gate must not allocate the raster twice.
    except InvalidRequest:
        raise
    except Exception:
        raise InvalidRequest(IMAGE_CONTENT_DETAIL)
    finally:
        file.file.seek(0)


_ALLOWED_EXTERNAL_REL_TYPES = frozenset(
    {
        "http://schemas.openxmlformats.org/officedocument/2006/relationships/hyperlink",
        "http://purl.oclc.org/ooxml/officedocument/relationships/hyperlink",
    }
)
_SAFE_HYPERLINK_SCHEMES = frozenset({"http", "https", "mailto"})
_EXTERNAL_LINK_ATTRS = frozenset(
    {
        "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}link",
        "{http://purl.oclc.org/ooxml/officeDocument/relationships}link",
    }
)
_FORBIDDEN_FIELD_INSTR_RE = re.compile(
    r"^\s*(?:INCLUDEPICTURE|INCLUDETEXT|LINK|DDE|DDEAUTO)(?:\s|$|\"|\\)",
    re.IGNORECASE,
)
_EXTERNAL_LINK_DETAIL = (
    "This document contains external resource links or dynamic fields, which are not allowed."
)


def _xml_localname(tag: str) -> str:
    if tag.startswith("{"):
        return tag.rsplit("}", 1)[1]
    return tag


def _parse_ooxml_xml(raw: bytes, detail: str) -> etree._Element:
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        huge_tree=False,
    )
    try:
        root = etree.fromstring(raw, parser=parser)
    except etree.XMLSyntaxError:
        raise InvalidRequest(detail)
    docinfo = root.getroottree().docinfo
    if docinfo.doctype:
        raise InvalidRequest(detail)
    return root


def _validate_ooxml_rels(raw: bytes, detail: str) -> None:
    root = _parse_ooxml_xml(raw, detail)
    for elem in root.iter():
        if not isinstance(elem.tag, str) or _xml_localname(elem.tag) != "Relationship":
            continue
        target_mode = (elem.get("TargetMode") or "").strip().lower()
        rel_type = (elem.get("Type") or "").strip().lower()
        target = (elem.get("Target") or "").strip()

        if any(ord(ch) < 32 for ch in target):
            raise InvalidRequest(_EXTERNAL_LINK_DETAIL)

        is_hyperlink = rel_type in _ALLOWED_EXTERNAL_REL_TYPES
        if target_mode == "external":
            if not is_hyperlink:
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
            if target.startswith(("\\\\", "//", "/")):
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
            parts = urlsplit(target)
            scheme = (parts.scheme or "").lower()
            if scheme:
                if scheme not in _SAFE_HYPERLINK_SCHEMES:
                    raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
            elif target and not target.startswith("#"):
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
        else:
            if target.startswith(("\\\\", "//")):
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
            parts = urlsplit(target)
            scheme = (parts.scheme or "").lower()
            if scheme:
                if not is_hyperlink or scheme not in _SAFE_HYPERLINK_SCHEMES:
                    raise InvalidRequest(_EXTERNAL_LINK_DETAIL)


def _check_field_instruction(instruction: str) -> None:
    if _FORBIDDEN_FIELD_INSTR_RE.match(instruction):
        raise InvalidRequest(_EXTERNAL_LINK_DETAIL)


def _validate_ooxml_xml_part(raw: bytes, detail: str) -> None:
    root = _parse_ooxml_xml(raw, detail)
    field_stack: list[list[str]] = []

    for elem in root.iter():
        if not isinstance(elem.tag, str):
            continue

        for attr_name in elem.attrib:
            if attr_name in _EXTERNAL_LINK_ATTRS:
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)

        local = _xml_localname(elem.tag)
        if local == "fldSimple":
            for attr_name, attr_val in elem.attrib.items():
                if _xml_localname(attr_name) == "instr":
                    _check_field_instruction(attr_val or "")
        elif local == "fldChar":
            fld_type = ""
            for attr_name, attr_val in elem.attrib.items():
                if _xml_localname(attr_name) == "fldCharType":
                    fld_type = (attr_val or "").strip().lower()
                    break
            if fld_type == "begin":
                field_stack.append([])
            elif fld_type == "separate" and field_stack:
                _check_field_instruction("".join(field_stack[-1]))
                field_stack[-1].clear()
            elif fld_type == "end" and field_stack:
                _check_field_instruction("".join(field_stack.pop()))
        elif local == "instrText":
            text = elem.text or ""
            if field_stack:
                field_stack[-1].append(text)
            else:
                _check_field_instruction(text)

    while field_stack:
        _check_field_instruction("".join(field_stack.pop()))


def _read_zip_part_bounded(
    archive: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    *,
    max_part_bytes: int,
    remaining_total_bytes: int,
    kind: str,
) -> bytes:
    limit = min(max_part_bytes, remaining_total_bytes)
    with archive.open(info, "r") as stream:
        data = stream.read(limit + 1)
    if len(data) > max_part_bytes:
        raise InvalidRequest(
            f"Part '{info.filename}' of this {kind.upper()} would unpack to more "
            f"than {MAX_OFFICE_PART_MB} MB and was refused."
        )
    if len(data) > remaining_total_bytes:
        raise InvalidRequest(
            f"This {kind.upper()} would unpack to more than "
            f"{MAX_OFFICE_TOTAL_MB} MB and was refused."
        )
    return data


def validate_office_content(file: UploadFile, kind: str) -> None:
    """Reject a file that merely has a .docx/.pptx extension before a native tool sees it.

    A plain-text file named ``.docx`` either crashes ``python-docx`` (merge) or is rendered as
    text by LibreOffice and returned as a plausible-looking PDF (single-file conversion).
    Requiring the package marker plus its main part gives one deterministic 400 for both.
    Also inspects OOXML relationships and document XML parts to reject external resource links
    and dynamic fields before LibreOffice sees the file.
    """
    detail = f"This file is not a valid {kind.upper()} document."
    max_part_bytes = MAX_OFFICE_PART_MB * 1024 * 1024
    max_total_bytes = MAX_OFFICE_TOTAL_MB * 1024 * 1024
    try:
        file.file.seek(0)
        if not zipfile.is_zipfile(file.file):
            raise InvalidRequest(detail)
        file.file.seek(0)
        with zipfile.ZipFile(file.file) as archive:
            infos = archive.infolist()
            if len(infos) > MAX_OFFICE_ENTRIES:
                raise InvalidRequest(f"This {kind.upper()} has too many parts to process.")
            total_uncompressed = sum(info.file_size for info in infos)
            if total_uncompressed > max_total_bytes:
                raise InvalidRequest(
                    f"This {kind.upper()} would unpack to more than "
                    f"{MAX_OFFICE_TOTAL_MB} MB and was refused."
                )
            for info in infos:
                if info.file_size > max_part_bytes:
                    raise InvalidRequest(
                        f"Part '{info.filename}' of this {kind.upper()} would unpack to more "
                        f"than {MAX_OFFICE_PART_MB} MB and was refused."
                    )
            main_part = "word/document.xml" if kind == "docx" else "ppt/presentation.xml"
            if "[Content_Types].xml" not in archive.namelist() or main_part not in archive.namelist():
                raise InvalidRequest(detail)
            if archive.testzip() is not None:
                raise InvalidRequest(detail)

            remaining_bytes = max_total_bytes
            for info in infos:
                if info.is_dir():
                    continue
                # Normalize dotted/duplicate segments so spellings like
                # "./word/header1.xml" or "word//header1.xml" cannot dodge the
                # word//ppt/ prefix check after package readers resolve them.
                norm_name = posixpath.normpath(
                    info.filename.replace("\\", "/").lstrip("/").lower()
                )
                while norm_name.startswith("../"):
                    norm_name = norm_name[3:]
                is_rels = norm_name.endswith(".rels")
                is_doc_xml = norm_name.startswith(("word/", "ppt/")) and norm_name.endswith(".xml")
                if not is_rels and not is_doc_xml:
                    continue
                raw = _read_zip_part_bounded(
                    archive,
                    info,
                    max_part_bytes=max_part_bytes,
                    remaining_total_bytes=remaining_bytes,
                    kind=kind,
                )
                remaining_bytes -= len(raw)
                if is_rels:
                    _validate_ooxml_rels(raw, detail)
                else:
                    _validate_ooxml_xml_part(raw, detail)
    except InvalidRequest:
        raise
    except Exception:
        raise InvalidRequest(detail)
    finally:
        file.file.seek(0)


def validate_dimension(value: int | None, name: str, minimum: int = 1, maximum: int = MAX_IMAGE_DIMENSION) -> None:
    if value is not None and not (minimum <= value <= maximum):
        raise InvalidRequest(f"{name} must be between {minimum} and {maximum}.")


def validate_opacity(value: float, name: str = "opacity") -> None:
    if not (0.0 <= value <= 1.0):
        raise InvalidRequest(f"{name} must be between 0 and 1.")


def validate_choice(value: str, allowed, detail: str) -> None:
    if value not in allowed:
        raise InvalidRequest(detail)
