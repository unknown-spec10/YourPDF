"""Upload validation: allowed types, plus the per-tool shape checks.

Size caps and the render budget live in :mod:`app.limits`, because they are also enforced from
inside tasks where importing FastAPI would be wrong. Extension allowlists stay here: they are
per-endpoint validation, called only from routers.
"""

import os
import posixpath
import re
import struct
import zipfile
import zlib
from urllib.parse import urlsplit

from fastapi import UploadFile
from lxml import etree
from PIL import Image

from app.errors import InvalidRequest
from app.image_formats import register_image_formats
from app.limits import (
    MAX_COMPRESS_IMAGE_DIMENSION,
    MAX_IMAGE_DIMENSION,
    MAX_OFFICE_ENTRIES,
    MAX_OFFICE_PART_MB,
    MAX_OFFICE_TOTAL_MB,
    UploadTooLarge,
    validate_animated_image_budget,
    validate_file_size,
    validate_total_size,
)
from app.svg_security import validate_svg_security
from app.svg_size import svg_intrinsic_size

__all__ = [
    "MAX_COMPRESS_IMAGE_DIMENSION",
    "MAX_IMAGE_DIMENSION",
    "validate_extension",
    "validate_image_file",
    "validate_image_content",
    "validate_office_batch",
    "validate_office_content",
    "validate_dimension",
    "validate_opacity",
    "validate_choice",
    "validate_file_size",
    "validate_pdf_magic",
    "validate_pdf_pair",
    "validate_pdf_upload",
    "validate_dpi",
    "validate_image_output_options",
    "UploadTooLarge",
]

register_image_formats()

IMAGE_CONTENT_DETAIL = (
    "This image could not be read — upload a valid PNG, JPG, JPEG, WEBP, HEIC, HEIF, AVIF, "
    "BMP, TIFF or GIF file."
)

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


def validate_image_output_options(
    img_format: str,
    quality: int,
    dpi: int | None = None,
) -> str:
    """Validate and normalize image export options shared by PDF and Office routes.

    Accepts PNG, JPG, JPEG (normalized to ``jpg``), and WebP, enforces quality 1–100,
    and validates ``dpi`` when provided. Returns the normalized format string.
    """
    fmt_raw = img_format.strip().lower()
    validate_choice(
        fmt_raw,
        {"png", "jpg", "jpeg", "webp"},
        "Invalid format preference. Choose PNG, JPG, or WebP.",
    )
    fmt_norm = "jpg" if fmt_raw == "jpeg" else fmt_raw

    if not (1 <= quality <= 100):
        raise InvalidRequest("Quality must be between 1 and 100.")

    if dpi is not None:
        validate_dpi(dpi)

    return fmt_norm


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
    if ext not in [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".avif"]:
        raise InvalidRequest(
            "Only JPG, JPEG, PNG, WEBP, HEIC, HEIF, and AVIF image files are supported."
        )


_JPEG_EOI_MARKER = b"\xff\xd9"
_PNG_IEND_CHUNK = b"\x00\x00\x00\x00IEND\xaeB`\x82"
_TRAILER_TAIL_BYTES = 64
# HEIC/HEIF/AVIF tasks always select only frame 0 (primary image) and ignore Live Photo
# auxiliary frames, so multi-frame containers in these formats do not multiply decode work.
_SINGLE_FRAME_FORMATS = frozenset({"HEIF", "HEIC", "AVIF"})


def _has_valid_image_trailer(stream, fmt: str) -> bool:
    """O(1) end-of-stream check for JPEG/PNG payloads.

    ``img.load()`` is not a reliable truncation oracle: depending on the Pillow/libjpeg
    build, a half-truncated JPEG or PNG decodes with filled-in missing data instead of
    raising. The EOI/IEND markers, by contrast, are absent from every truncated stream
    on every build.
    """
    markers = {"JPEG": _JPEG_EOI_MARKER, "PNG": _PNG_IEND_CHUNK}
    marker = markers.get(fmt)
    if marker is None:
        return True
    stream.seek(0, os.SEEK_END)
    size = stream.tell()
    if size <= 0:
        return False
    stream.seek(max(0, size - _TRAILER_TAIL_BYTES))
    tail = stream.read(_TRAILER_TAIL_BYTES).rstrip(b"\x00")
    return tail.endswith(marker)


def validate_image_content(
    file: UploadFile,
    *,
    allow_svg: bool = False,
    max_dimension: int = MAX_IMAGE_DIMENSION,
    max_pixels: int | None = None,
) -> None:
    """Validate upload headers, format, and pixel dimensions at the gate without decoding pixels.

    SVG uploads run full XML security and intrinsic-size checks before resvg ever sees them.
    Raster uploads read only headers via ``Image.open()`` (which enforces Pillow's
    ``Image.MAX_IMAGE_PIXELS`` decompression-bomb guard) and check positive dimensions,
    ``max_dimension``, and ``max_pixels``, plus an O(1) JPEG/PNG trailer check (see
    ``_has_valid_image_trailer``); full pixel decoding happens once in the downstream task,
    which maps decode or truncation failures to ``InvalidRequest`` (HTTP 400).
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
        validate_svg_security(raw)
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
            fmt = getattr(image, "format", None)
            width, height = image.size
            if width <= 0 or height <= 0:
                raise InvalidRequest(IMAGE_CONTENT_DETAIL)
            if width > max_dimension or height > max_dimension:
                raise InvalidRequest(
                    f"Image dimensions must be at most {max_dimension} pixels on each side."
                )
            if max_pixels is not None and width * height > max_pixels:
                raise InvalidRequest(
                    f"Image must be at most {max_pixels // 1_000_000} megapixels for this operation."
                )
            if (fmt or "").upper() not in _SINGLE_FRAME_FORMATS:
                n_frames = int(getattr(image, "n_frames", 1) or 1)
                if n_frames > 1:
                    validate_animated_image_budget(width, height, n_frames)
        if fmt is not None and not _has_valid_image_trailer(file.file, fmt):
            raise InvalidRequest(IMAGE_CONTENT_DETAIL)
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
_FORBIDDEN_REL_TYPES = frozenset(
    {
        "http://schemas.openxmlformats.org/officedocument/2006/relationships/afchunk",
        "http://purl.oclc.org/ooxml/officedocument/relationships/afchunk",
    }
)
_FORBIDDEN_OFFICE_PART_EXTS = (".html", ".htm", ".xhtml", ".mht", ".mhtml", ".rtf")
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


def _make_ooxml_xml_parser() -> etree.XMLParser:
    return etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        huge_tree=False,
    )


def _parse_ooxml_xml(
    raw: bytes | bytearray,
    detail: str,
    *,
    parser: etree.XMLParser | None = None,
) -> etree._Element:
    active_parser = parser if parser is not None else _make_ooxml_xml_parser()
    try:
        root = etree.fromstring(raw, parser=active_parser)
    except etree.XMLSyntaxError:
        raise InvalidRequest(detail)
    docinfo = root.getroottree().docinfo
    if docinfo.doctype:
        raise InvalidRequest(detail)
    return root


def _validate_ooxml_rels(
    raw: bytes | bytearray,
    detail: str,
    *,
    parser: etree.XMLParser | None = None,
) -> None:
    root = _parse_ooxml_xml(raw, detail, parser=parser)
    for elem in root.iter():
        if not isinstance(elem.tag, str) or _xml_localname(elem.tag) != "Relationship":
            continue
        target_mode = (elem.get("TargetMode") or "").strip().lower()
        rel_type = (elem.get("Type") or "").strip().lower()
        target = (elem.get("Target") or "").strip()

        if rel_type in _FORBIDDEN_REL_TYPES:
            raise InvalidRequest(_EXTERNAL_LINK_DETAIL)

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


_FORBIDDEN_OOXML_TAGS = frozenset({"altChunk", "ddeLink", "oleLink", "externalBook", "webPr"})


def _validate_ooxml_xml_part(
    raw: bytes | bytearray,
    detail: str,
    *,
    parser: etree.XMLParser | None = None,
) -> None:
    root = _parse_ooxml_xml(raw, detail, parser=parser)
    field_stack: list[list[str]] = []

    for elem in root.iter():
        if not isinstance(elem.tag, str):
            continue

        for attr_name in elem.attrib:
            if attr_name in _EXTERNAL_LINK_ATTRS:
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)

        local = _xml_localname(elem.tag)
        if local in _FORBIDDEN_OOXML_TAGS:
            raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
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


_ZIP_STREAM_CHUNK_SIZE = 64 * 1024
_LOCAL_FILE_HEADER_STRUCT = struct.Struct("<4sHHHHHIIIHH")
_ZIP_ENCRYPTED_FLAG = 0x1
_ZIP_DATA_DESCRIPTOR_FLAG = 0x8
_ZIP_UTF8_FLAG = 0x800
_ZIP64_SENTINEL_32 = 0xFFFFFFFF


def _read_exact(stream, length: int, detail: str) -> bytes:
    data = stream.read(length)
    if len(data) != length:
        raise InvalidRequest(detail)
    return data


def _verify_office_zip_entries(
    stream,
    infos: list[zipfile.ZipInfo],
    *,
    kind: str,
    detail: str,
    max_total_bytes: int | None = None,
    max_entries: int | None = None,
    xml_parser: etree.XMLParser | None = None,
) -> tuple[int, int]:
    """Verify every ZIP entry by streaming its raw compressed data in bounded chunks.

    ``ZipFile.testzip()`` relies on ``ZipExtFile._read1()``, which in CPython 3.12 stops at
    ``info.file_size`` without checking deflate EOF. A spoofed central directory header can
    therefore hide a >200 MB deflate stream behind a tiny declared size and matching prefix
    CRC-32. Reading from each local file header directly and decompressing with a bounded
    ``zlib.decompressobj`` enforces the real byte caps, deflate EOF, size, and CRC-32 in
    O(chunk size) memory for non-XML entries, while buffering only verified OOXML ``.rels``
    and ``word/*.xml``/``ppt/*.xml``/``xl/*.xml`` parts one at a time for immediate XML inspection.
    """
    max_part_bytes = MAX_OFFICE_PART_MB * 1024 * 1024
    effective_max_total_bytes = (
        MAX_OFFICE_TOTAL_MB * 1024 * 1024 if max_total_bytes is None else max_total_bytes
    )
    effective_max_entries = MAX_OFFICE_ENTRIES if max_entries is None else max_entries
    if len(infos) > effective_max_entries:
        raise InvalidRequest(f"This {kind.upper()} has too many parts to process.")
    seen_names: set[str] = set()
    total_bytes = 0

    for info in infos:
        if info.filename in seen_names or info.orig_filename != info.filename:
            raise InvalidRequest(detail)
        seen_names.add(info.filename)

        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise InvalidRequest(detail)
        if (
            (info.flag_bits & _ZIP_ENCRYPTED_FLAG)
            or info.compress_size < 0
            or info.file_size < 0
            or info.header_offset < 0
        ):
            raise InvalidRequest(detail)

        stream.seek(info.header_offset)
        header_bytes = _read_exact(stream, _LOCAL_FILE_HEADER_STRUCT.size, detail)
        (
            signature,
            _version,
            lfh_flags,
            lfh_compress_type,
            _mod_time,
            _mod_date,
            lfh_crc,
            lfh_comp_size,
            lfh_uncomp_size,
            fname_len,
            extra_len,
        ) = _LOCAL_FILE_HEADER_STRUCT.unpack(header_bytes)

        if signature != zipfile.stringFileHeader:
            raise InvalidRequest(detail)
        if (lfh_flags & _ZIP_ENCRYPTED_FLAG) or lfh_compress_type != info.compress_type:
            raise InvalidRequest(detail)

        fname_bytes = _read_exact(stream, fname_len, detail)
        fname_encoding = "utf-8" if (lfh_flags & _ZIP_UTF8_FLAG) else "cp437"
        if fname_bytes.decode(fname_encoding) != info.filename:
            raise InvalidRequest(detail)

        if extra_len:
            _read_exact(stream, extra_len, detail)

        has_data_descriptor = bool(lfh_flags & _ZIP_DATA_DESCRIPTOR_FLAG)
        if not has_data_descriptor:
            if lfh_crc != info.CRC:
                raise InvalidRequest(detail)
            if lfh_comp_size != _ZIP64_SENTINEL_32 and lfh_comp_size != info.compress_size:
                raise InvalidRequest(detail)
            if lfh_uncomp_size != _ZIP64_SENTINEL_32 and lfh_uncomp_size != info.file_size:
                raise InvalidRequest(detail)
        else:
            if lfh_crc != 0 and lfh_crc != info.CRC:
                raise InvalidRequest(detail)
            if lfh_comp_size not in (0, _ZIP64_SENTINEL_32) and lfh_comp_size != info.compress_size:
                raise InvalidRequest(detail)
            if lfh_uncomp_size not in (0, _ZIP64_SENTINEL_32) and lfh_uncomp_size != info.file_size:
                raise InvalidRequest(detail)

        part_too_large = (
            f"Part '{info.filename}' of this {kind.upper()} would unpack to more "
            f"than {MAX_OFFICE_PART_MB} MB and was refused."
        )
        total_too_large = (
            f"The combined contents of this {kind.upper()} exceed the "
            f"{MAX_OFFICE_TOTAL_MB} MB unpack limit and were refused."
        )

        is_rels = False
        is_doc_xml = False
        is_xml = False
        is_svg = False
        if not info.is_dir():
            # Normalize dotted/duplicate segments so spellings like
            # "./word/header1.xml" or "word//header1.xml" cannot dodge the
            # word//ppt//xl/ prefix check after package readers resolve them.
            norm_name = posixpath.normpath(info.filename.replace("\\", "/").lstrip("/").lower())
            while norm_name.startswith("../"):
                norm_name = norm_name[3:]
            if norm_name.endswith(_FORBIDDEN_OFFICE_PART_EXTS):
                raise InvalidRequest(_EXTERNAL_LINK_DETAIL)
            is_rels = norm_name.endswith(".rels")
            is_xml = norm_name.endswith(".xml")
            is_doc_xml = is_xml and norm_name.startswith(("word/", "ppt/", "xl/"))
            is_svg = norm_name.endswith(".svg")
        part_buffer = bytearray() if (is_rels or is_xml or is_svg) else None

        entry_bytes = 0
        crc = 0
        remaining = info.compress_size

        if info.compress_type == zipfile.ZIP_STORED:
            if info.compress_size != info.file_size:
                raise InvalidRequest(detail)
            while remaining > 0:
                chunk = stream.read(min(_ZIP_STREAM_CHUNK_SIZE, remaining))
                if not chunk:
                    raise InvalidRequest(detail)
                remaining -= len(chunk)
                entry_bytes += len(chunk)
                total_bytes += len(chunk)
                if entry_bytes > max_part_bytes:
                    raise InvalidRequest(part_too_large)
                if total_bytes > effective_max_total_bytes:
                    raise InvalidRequest(total_too_large)
                crc = zlib.crc32(chunk, crc)
                if part_buffer is not None:
                    part_buffer.extend(chunk)
        else:
            decompressor = zlib.decompressobj(-zlib.MAX_WBITS)
            while remaining > 0:
                compressed_chunk = stream.read(min(_ZIP_STREAM_CHUNK_SIZE, remaining))
                if not compressed_chunk:
                    raise InvalidRequest(detail)
                remaining -= len(compressed_chunk)
                if decompressor.eof:
                    raise InvalidRequest(detail)

                pending = compressed_chunk
                while pending:
                    out = decompressor.decompress(pending, _ZIP_STREAM_CHUNK_SIZE)
                    if out:
                        entry_bytes += len(out)
                        total_bytes += len(out)
                        if entry_bytes > max_part_bytes:
                            raise InvalidRequest(part_too_large)
                        if total_bytes > effective_max_total_bytes:
                            raise InvalidRequest(total_too_large)
                        crc = zlib.crc32(out, crc)
                        if part_buffer is not None:
                            part_buffer.extend(out)
                    if decompressor.eof:
                        if decompressor.unused_data:
                            raise InvalidRequest(detail)
                        break
                    next_pending = decompressor.unconsumed_tail
                    if not out and next_pending == pending:
                        raise InvalidRequest(detail)
                    pending = next_pending

            if not decompressor.eof or decompressor.unused_data:
                raise InvalidRequest(detail)

        if entry_bytes != info.file_size:
            raise InvalidRequest(detail)
        if (crc & 0xFFFFFFFF) != info.CRC:
            raise InvalidRequest(detail)

        if part_buffer is not None:
            if xml_parser is None:
                xml_parser = _make_ooxml_xml_parser()
            if is_rels:
                _validate_ooxml_rels(part_buffer, detail, parser=xml_parser)
            elif is_doc_xml:
                _validate_ooxml_xml_part(part_buffer, detail, parser=xml_parser)
            elif is_xml:
                _parse_ooxml_xml(part_buffer, detail, parser=xml_parser)
            elif is_svg:
                validate_svg_security(bytes(part_buffer))
            part_buffer = None

    return total_bytes, len(infos)


def validate_office_content(
    file: UploadFile,
    kind: str,
    *,
    max_total_bytes: int | None = None,
    max_entries: int | None = None,
    _xml_parser: etree.XMLParser | None = None,
) -> tuple[int, int]:
    """Reject a file that merely has a .docx/.pptx/.xlsx extension before a native tool sees it.

    A plain-text file named ``.docx`` either crashes ``python-docx`` (merge) or is rendered as
    text by LibreOffice and returned as a plausible-looking PDF (single-file conversion).
    Requiring the package marker plus its main part gives one deterministic 400 for both.
    Also inspects OOXML relationships and document XML parts to reject external resource links
    and dynamic fields before LibreOffice sees the file.
    """
    main_parts = {
        "docx": "word/document.xml",
        "pptx": "ppt/presentation.xml",
        "xlsx": "xl/workbook.xml",
    }
    if kind not in main_parts:
        raise ValueError(f"Unsupported office kind: {kind!r}")
    detail = f"This file is not a valid {kind.upper()} document."
    max_part_bytes = MAX_OFFICE_PART_MB * 1024 * 1024
    effective_max_total_bytes = (
        MAX_OFFICE_TOTAL_MB * 1024 * 1024 if max_total_bytes is None else max_total_bytes
    )
    effective_max_entries = MAX_OFFICE_ENTRIES if max_entries is None else max_entries
    try:
        file.file.seek(0)
        with zipfile.ZipFile(file.file) as archive:
            infos = archive.infolist()
            if len(infos) > effective_max_entries:
                raise InvalidRequest(f"This {kind.upper()} has too many parts to process.")
            total_uncompressed = sum(info.file_size for info in infos)
            if total_uncompressed > effective_max_total_bytes:
                raise InvalidRequest(
                    f"The combined contents of this {kind.upper()} exceed the "
                    f"{MAX_OFFICE_TOTAL_MB} MB unpack limit and were refused."
                )
            for info in infos:
                if info.file_size > max_part_bytes:
                    raise InvalidRequest(
                        f"Part '{info.filename}' of this {kind.upper()} would unpack to more "
                        f"than {MAX_OFFICE_PART_MB} MB and was refused."
                    )
            main_part = main_parts[kind]
            names = {info.filename for info in infos}
            if "[Content_Types].xml" not in names or main_part not in names:
                raise InvalidRequest(detail)
        return _verify_office_zip_entries(
            file.file,
            infos,
            kind=kind,
            detail=detail,
            max_total_bytes=effective_max_total_bytes,
            max_entries=effective_max_entries,
            xml_parser=_xml_parser,
        )
    except InvalidRequest:
        raise
    except Exception:
        raise InvalidRequest(detail)
    finally:
        file.file.seek(0)


def validate_office_batch(files: list[UploadFile], kind: str) -> tuple[int, int]:
    """Validate multiple Office uploads against shared aggregate byte and entry budgets."""
    remaining_bytes = MAX_OFFICE_TOTAL_MB * 1024 * 1024
    remaining_entries = MAX_OFFICE_ENTRIES
    total_bytes = 0
    total_entries = 0
    xml_parser = _make_ooxml_xml_parser() if files else None

    for file in files:
        file_bytes, file_entries = validate_office_content(
            file,
            kind,
            max_total_bytes=remaining_bytes,
            max_entries=remaining_entries,
            _xml_parser=xml_parser,
        )
        total_bytes += file_bytes
        total_entries += file_entries
        remaining_bytes -= file_bytes
        remaining_entries -= file_entries

    return total_bytes, total_entries


def validate_dimension(
    value: int | None, name: str, minimum: int = 1, maximum: int = MAX_IMAGE_DIMENSION
) -> None:
    if value is not None and not (minimum <= value <= maximum):
        raise InvalidRequest(f"{name} must be between {minimum} and {maximum}.")


def validate_opacity(value: float, name: str = "opacity") -> None:
    if not (0.0 <= value <= 1.0):
        raise InvalidRequest(f"{name} must be between 0 and 1.")


def validate_choice(value: str, allowed, detail: str) -> None:
    if value not in allowed:
        raise InvalidRequest(detail)
