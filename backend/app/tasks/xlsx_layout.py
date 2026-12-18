"""Streaming OOXML print-settings patcher for XLSX workbooks.

Updates worksheet ``<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>`` and
``<pageSetup orientation="..." fitToWidth="..." fitToHeight="..."/>`` without
loading ``<sheetData>`` cells into Python objects. Non-worksheet ZIP entries
(charts, images, drawings, styles, shared strings, themes, pivot tables) are
stream-copied unchanged.
"""

from __future__ import annotations

import posixpath
import re
import shutil
import zipfile
import zlib
from typing import BinaryIO

from lxml import etree

from app.errors import InvalidRequest
from app.limits import (
    MAX_XLSX_LAYOUT_CELLS,
    MAX_XLSX_LAYOUT_FRAGMENT_MB,
    MAX_XLSX_LAYOUT_WORKSHEET_MB,
)

_CORRUPT_SPREADSHEET_DETAIL = "This spreadsheet could not be opened. It may be corrupt."
_METADATA_LIMIT_DETAIL = "This spreadsheet's workbook metadata exceeds the layout processing limit."

_STREAM_CHUNK_SIZE = 64 * 1024
_UTF8_BOM = b"\xef\xbb\xbf"

_WORKSHEET_REL_TYPES = frozenset(
    {
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
        "http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet",
    }
)
_OFFICE_REL_ID_ATTRS = (
    "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id",
    "{http://purl.oclc.org/ooxml/officeDocument/relationships}id",
)

# ECMA-376 Part 1 §18.3.1.82 CT_SheetPr child ordering before pageSetUpPr.
_BEFORE_PAGE_SETUP_PR = frozenset({"tabColor", "outlinePr"})

# ECMA-376 Part 1 §18.3.1.99 CT_Worksheet children that MUST follow pageSetup.
_AFTER_PAGE_SETUP = frozenset(
    {
        "headerFooter",
        "rowBreaks",
        "colBreaks",
        "customProperties",
        "cellWatches",
        "ignoredErrors",
        "smartTags",
        "drawing",
        "legacyDrawing",
        "legacyDrawingHF",
        "drawingHF",
        "picture",
        "oleObjects",
        "controls",
        "webPublishItems",
        "tableParts",
        "extLst",
    }
)


def _xml_localname(tag: str) -> str:
    if tag.startswith("{"):
        return tag.rsplit("}", 1)[1]
    return tag


def _xml_namespace(tag: str) -> str:
    if tag.startswith("{"):
        return tag.split("}", 1)[0] + "}"
    return ""


def _make_safe_parser() -> etree.XMLParser:
    return etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        huge_tree=False,
    )


def _parse_xml_strict(raw: bytes, *, parser: etree.XMLParser) -> etree._Element:
    try:
        root = etree.fromstring(raw, parser=parser)
    except etree.XMLSyntaxError as exc:
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL) from exc
    if root.getroottree().docinfo.doctype:
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
    return root


def _read_bounded(stream: BinaryIO, max_bytes: int, error_detail: str) -> bytes:
    buf = bytearray()
    while True:
        chunk = stream.read(_STREAM_CHUNK_SIZE)
        if not chunk:
            break
        buf.extend(chunk)
        if max_bytes > 0 and len(buf) > max_bytes:
            raise InvalidRequest(error_detail)
    return bytes(buf)


def _resolve_worksheet_entries(
    zin: zipfile.ZipFile,
    *,
    parser: etree.XMLParser,
    max_fragment_bytes: int,
) -> set[str]:
    """Resolve archive member names for all worksheet parts via workbook.xml and its .rels."""
    infos_by_name = {info.filename: info for info in zin.infolist()}
    infos_by_norm = {
        posixpath.normpath(info.filename.replace("\\", "/").lstrip("/")): info.filename
        for info in zin.infolist()
    }

    workbook_name = infos_by_norm.get("xl/workbook.xml")
    if workbook_name is None:
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)

    with zin.open(infos_by_name[workbook_name], "r") as src:
        workbook_bytes = _read_bounded(src, max_fragment_bytes, _METADATA_LIMIT_DETAIL)
    workbook_root = _parse_xml_strict(workbook_bytes, parser=parser)

    sheet_rids: list[str] = []
    for elem in workbook_root.iter():
        if not isinstance(elem.tag, str) or _xml_localname(elem.tag) != "sheet":
            continue
        rid = None
        for attr in _OFFICE_REL_ID_ATTRS:
            val = elem.get(attr)
            if val:
                rid = val
                break
        if rid:
            sheet_rids.append(rid)

    if not sheet_rids:
        return set()

    rels_name = infos_by_norm.get("xl/_rels/workbook.xml.rels")
    if rels_name is None:
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)

    with zin.open(infos_by_name[rels_name], "r") as src:
        rels_bytes = _read_bounded(src, max_fragment_bytes, _METADATA_LIMIT_DETAIL)
    rels_root = _parse_xml_strict(rels_bytes, parser=parser)

    rels_by_id: dict[str, tuple[str, str]] = {}
    for elem in rels_root.iter():
        if not isinstance(elem.tag, str) or _xml_localname(elem.tag) != "Relationship":
            continue
        rid = (elem.get("Id") or "").strip()
        target = (elem.get("Target") or "").strip()
        rel_type = (elem.get("Type") or "").strip()
        if rid and target:
            rels_by_id[rid] = (target, rel_type)

    worksheet_entries: set[str] = set()
    for rid in sheet_rids:
        rel = rels_by_id.get(rid)
        if rel is None:
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
        target, rel_type = rel
        if rel_type and rel_type not in _WORKSHEET_REL_TYPES:
            # Skip chartsheets, dialogsheets, and other non-worksheet sheet types.
            continue
        normalized_target = target.replace("\\", "/")
        if normalized_target.startswith("/"):
            resolved = posixpath.normpath(normalized_target.lstrip("/"))
        else:
            resolved = posixpath.normpath(posixpath.join("xl", normalized_target))
        if resolved == ".." or resolved.startswith("../"):
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
        actual_name = infos_by_norm.get(resolved)
        if actual_name is None:
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
        worksheet_entries.add(actual_name)

    return worksheet_entries


def _find_tag_end(buf: bytes | bytearray, start: int) -> int:
    """Return index of closing ``>`` for an XML tag starting at ``start``, or -1 if incomplete."""
    quote = 0
    i = start + 1
    n = len(buf)
    while i < n:
        ch = buf[i]
        if quote:
            if ch == quote:
                quote = 0
        elif ch in (34, 39):  # " or '
            quote = ch
        elif ch == 62:  # >
            return i
        i += 1
    return -1


def _find_root_worksheet_tag(buf: bytes | bytearray) -> tuple[int, int, bytes, bytes] | None:
    """Locate the opening ``<[prefix:]worksheet ...>`` tag, skipping decls/comments/PIs.

    Returns ``(tag_start, tag_end, root_qname, prefix)`` or ``None`` if more bytes are needed.
    """
    pos = 0
    n = len(buf)
    while pos < n:
        lt = buf.find(b"<", pos)
        if lt == -1:
            return None
        if lt + 1 >= n:
            return None
        nxt = buf[lt + 1]
        if nxt == 63:  # <? ... ?>
            end = buf.find(b"?>", lt + 2)
            if end == -1:
                return None
            pos = end + 2
            continue
        if nxt == 33:  # <!-- ... --> or <!DOCTYPE ...>
            if buf[lt : lt + 4] == b"<!--":
                end = buf.find(b"-->", lt + 4)
                if end == -1:
                    return None
                pos = end + 3
                continue
            # Reject DOCTYPE or unexpected <! before root element.
            if n - lt < 4:
                return None
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)

        tag_end = _find_tag_end(buf, lt)
        if tag_end == -1:
            return None
        # Extract qualified name from `<qname ...>`
        name_end = lt + 1
        while name_end < tag_end and buf[name_end] not in (32, 9, 10, 13, 47, 62):
            name_end += 1
        root_qname = bytes(buf[lt + 1 : name_end])
        if b":" in root_qname:
            prefix, local = root_qname.split(b":", 1)
            prefix_bytes = prefix + b":"
        else:
            local = root_qname
            prefix_bytes = b""
        if local != b"worksheet":
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
        return lt, tag_end, root_qname, prefix_bytes
    return None


def _find_sheet_data_start(buf: bytes | bytearray, search_from: int, prefix: bytes) -> int:
    """Find the start index of ``<[prefix]sheetData`` outside comments/PIs, or -1 if incomplete."""
    needle = b"<" + prefix + b"sheetData"
    needle_len = len(needle)
    pos = search_from
    n = len(buf)
    while pos < n:
        lt = buf.find(b"<", pos)
        if lt == -1:
            return -1
        if lt + 1 >= n:
            return -1
        nxt = buf[lt + 1]
        if nxt == 33:  # <!-- comment -->
            if buf[lt : lt + 4] == b"<!--":
                end = buf.find(b"-->", lt + 4)
                if end == -1:
                    return -1
                pos = end + 3
                continue
            if n - lt < 4:
                return -1
        elif nxt == 63:  # <?PI?>
            end = buf.find(b"?>", lt + 2)
            if end == -1:
                return -1
            pos = end + 2
            continue

        if lt + needle_len >= n:
            # Could be a partial match at the end of the buffer; need more bytes.
            if needle.startswith(bytes(buf[lt:])):
                return -1
            pos = lt + 1
            continue

        if buf[lt : lt + needle_len] == needle and buf[lt + needle_len] in (32, 9, 10, 13, 47, 62):
            return lt
        pos = lt + 1
    return -1


def _patch_prefix(
    prefix_bytes: bytes,
    *,
    root_qname: bytes,
    fit_to_page: str,
    parser: etree.XMLParser,
) -> bytes:
    """Validate prefix XML and patch ``<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>``."""
    root = _parse_xml_strict(prefix_bytes + b"</" + root_qname + b">", parser=parser)
    if _xml_localname(root.tag) != "worksheet":
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)

    if fit_to_page == "none":
        return prefix_bytes

    ns = _xml_namespace(root.tag)
    sheet_pr_tag = f"{ns}sheetPr"
    page_setup_pr_tag = f"{ns}pageSetUpPr"

    sheet_pr = root.find(sheet_pr_tag)
    if sheet_pr is None:
        sheet_pr = etree.Element(sheet_pr_tag)
        # ECMA-376 CT_Worksheet: sheetPr MUST be the first child of worksheet.
        root.insert(0, sheet_pr)

    page_setup_pr = sheet_pr.find(page_setup_pr_tag)
    if page_setup_pr is None:
        page_setup_pr = etree.Element(page_setup_pr_tag)
        insert_idx = 0
        for idx, child in enumerate(sheet_pr):
            if isinstance(child.tag, str) and _xml_localname(child.tag) in _BEFORE_PAGE_SETUP_PR:
                insert_idx = idx + 1
        sheet_pr.insert(insert_idx, page_setup_pr)

    page_setup_pr.set("fitToPage", "1")

    serialized = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
    closing = b"</" + root_qname + b">"
    if serialized.endswith(closing):
        return serialized[: -len(closing)]
    if serialized.endswith(b"/>"):
        return serialized[:-2] + b">"
    raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)


def _patch_suffix(
    suffix_bytes: bytes,
    *,
    worksheet_open_tag: bytes,
    root_qname: bytes,
    orientation: str,
    fit_to_page: str,
    parser: etree.XMLParser,
) -> bytes:
    """Validate suffix XML and insert/update ``<pageSetup>`` in ECMA-376 element order."""
    wrapper = _parse_xml_strict(worksheet_open_tag + suffix_bytes, parser=parser)
    if _xml_localname(wrapper.tag) != "worksheet":
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)

    ns = _xml_namespace(wrapper.tag)
    page_setup_tag = f"{ns}pageSetup"
    page_setup = wrapper.find(page_setup_tag)
    if page_setup is None:
        page_setup = etree.Element(page_setup_tag)
        insert_idx = len(wrapper)
        for idx, child in enumerate(wrapper):
            if isinstance(child.tag, str) and _xml_localname(child.tag) in _AFTER_PAGE_SETUP:
                insert_idx = idx
                break
        wrapper.insert(insert_idx, page_setup)

    if orientation == "portrait":
        page_setup.set("orientation", "portrait")
    elif orientation == "landscape":
        page_setup.set("orientation", "landscape")

    if fit_to_page == "fit_columns":
        page_setup.set("fitToWidth", "1")
        page_setup.set("fitToHeight", "0")
    elif fit_to_page == "fit_sheet":
        page_setup.set("fitToWidth", "1")
        page_setup.set("fitToHeight", "1")

    serialized = etree.tostring(wrapper, encoding="UTF-8")
    open_end = _find_tag_end(serialized, 0)
    if open_end == -1:
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
    closing = b"</" + root_qname + b">"
    inner_and_close = serialized[open_end + 1 :]
    if not inner_and_close.endswith(closing):
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
    return inner_and_close


def _stream_patch_worksheet(
    src: BinaryIO,
    dst: BinaryIO,
    *,
    sheet_name: str,
    orientation: str,
    fit_to_page: str,
    parser: etree.XMLParser,
    max_worksheet_bytes: int,
    max_worksheet_mb: int,
    max_fragment_bytes: int,
    max_fragment_mb: int,
    max_cells: int,
    cells_so_far: int,
) -> int:
    """Stream-patch one worksheet XML entry and return the updated cumulative cell count."""
    worksheet_limit_msg = (
        f"Worksheet '{sheet_name}' exceeds the {max_worksheet_mb} MB layout processing limit."
    )
    fragment_limit_msg = (
        f"Worksheet '{sheet_name}' metadata exceeds the {max_fragment_mb} MB processing limit."
    )
    cells_limit_msg = (
        f"This spreadsheet exceeds the {max_cells:,}-cell limit for custom PDF layout processing."
    )

    total_read = 0

    def _read_next() -> bytes:
        nonlocal total_read
        chunk = src.read(_STREAM_CHUNK_SIZE)
        if chunk:
            total_read += len(chunk)
            if max_worksheet_bytes > 0 and total_read > max_worksheet_bytes:
                raise InvalidRequest(worksheet_limit_msg)
        return chunk

    # Phase 1: Buffer prefix up to `<[prefix:]sheetData`.
    prefix_buf = bytearray()
    root_info: tuple[int, int, bytes, bytes] | None = None
    sd_start = -1
    eof = False

    while True:
        chunk = _read_next()
        if not chunk:
            eof = True
        else:
            if not prefix_buf and chunk.startswith(_UTF8_BOM):
                chunk = chunk[len(_UTF8_BOM) :]
            prefix_buf.extend(chunk)
            if max_fragment_bytes > 0 and len(prefix_buf) > max_fragment_bytes:
                raise InvalidRequest(fragment_limit_msg)

        if root_info is None:
            root_info = _find_root_worksheet_tag(prefix_buf)

        if root_info is not None:
            _, root_tag_end, root_qname, prefix = root_info
            sd_start = _find_sheet_data_start(prefix_buf, root_tag_end + 1, prefix)
            if sd_start != -1:
                break

        if eof:
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)

    assert root_info is not None
    root_tag_start, root_tag_end, root_qname, prefix = root_info
    worksheet_open_tag = bytes(prefix_buf[root_tag_start : root_tag_end + 1])
    prefix_bytes = bytes(prefix_buf[:sd_start])
    remainder = bytearray(prefix_buf[sd_start:])
    del prefix_buf

    # Phase 2: Validate and patch prefix (`<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>`).
    patched_prefix = _patch_prefix(
        prefix_bytes,
        root_qname=root_qname,
        fit_to_page=fit_to_page,
        parser=parser,
    )
    dst.write(patched_prefix)

    # Phase 3: Stream `<sheetData ...>...</sheetData>` (or `<sheetData .../>`) verbatim.
    while True:
        sd_open_end = _find_tag_end(remainder, 0)
        if sd_open_end != -1:
            break
        chunk = _read_next()
        if not chunk:
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
        remainder.extend(chunk)
        if max_fragment_bytes > 0 and len(remainder) > max_fragment_bytes:
            raise InvalidRequest(fragment_limit_msg)

    sd_open_tag = bytes(remainder[: sd_open_end + 1])
    dst.write(sd_open_tag)
    del remainder[: sd_open_end + 1]

    self_closing = sd_open_tag.rstrip().endswith(b"/>")
    suffix_buf = bytearray()

    if self_closing:
        suffix_buf.extend(remainder)
    else:
        close_re = re.compile(rb"</" + re.escape(prefix) + rb"sheetData[\s]*>")
        # Match `<c>` under any namespace alias (or default namespace), not just the root prefix.
        cell_re = re.compile(rb"<(?:[A-Za-z_][A-Za-z0-9_.-]*:)?c(?=[\s/>])")
        overlap = max(len(prefix) + 24, 32)
        in_cdata = False
        in_comment = False
        in_pi = False
        found_close = False

        def _process_outside_cdata(segment: bytes) -> None:
            nonlocal cells_so_far
            if max_cells > 0 and segment:
                cells_so_far += len(cell_re.findall(segment))
                if cells_so_far > max_cells:
                    raise InvalidRequest(cells_limit_msg)

        while not found_close:
            if not remainder:
                chunk = _read_next()
                if not chunk:
                    raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
                remainder.extend(chunk)

            data = bytes(remainder)
            pos = 0
            n = len(data)
            flushed = 0

            while pos < n:
                if in_cdata:
                    cd_end = data.find(b"]]>", pos)
                    if cd_end == -1:
                        safe = max(pos, n - 2)
                        dst.write(data[flushed:safe])
                        flushed = safe
                        break
                    pos = cd_end + 3
                    in_cdata = False
                    continue

                if in_comment:
                    comment_end = data.find(b"-->", pos)
                    if comment_end == -1:
                        safe = max(pos, n - 2)
                        dst.write(data[flushed:safe])
                        flushed = safe
                        break
                    pos = comment_end + 3
                    in_comment = False
                    continue

                if in_pi:
                    pi_end = data.find(b"?>", pos)
                    if pi_end == -1:
                        safe = max(pos, n - 2)
                        dst.write(data[flushed:safe])
                        flushed = safe
                        break
                    pos = pi_end + 2
                    in_pi = False
                    continue

                cd_start = data.find(b"<![CDATA[", pos)
                comment_start = data.find(b"<!--", pos)
                pi_start = data.find(b"<?", pos)
                close_match = close_re.search(data, pos)
                close_pos = close_match.start() if close_match is not None else -1

                candidates = [
                    (close_pos, 0),
                    (cd_start, 1),
                    (comment_start, 2),
                    (pi_start, 3),
                ]
                special_pos, special_kind = min(
                    (item for item in candidates if item[0] != -1), default=(-1, -1)
                )

                if special_kind == 0:
                    _process_outside_cdata(data[pos:special_pos])
                    close_end = close_match.end()
                    dst.write(data[flushed:close_end])
                    suffix_buf.extend(data[close_end:])
                    found_close = True
                    flushed = n
                    break

                if special_kind in (1, 2, 3):
                    _process_outside_cdata(data[pos:special_pos])
                    if special_kind == 1:
                        pos = special_pos + 9
                        in_cdata = True
                    elif special_kind == 2:
                        pos = special_pos + 4
                        in_comment = True
                    else:
                        pos = special_pos + 2
                        in_pi = True
                    continue

                # No special construct found; flush everything except overlap tail.
                safe = max(pos, n - overlap)
                if safe > pos:
                    _process_outside_cdata(data[pos:safe])
                if safe > flushed:
                    dst.write(data[flushed:safe])
                    flushed = safe
                break

            if found_close:
                break

            remainder = bytearray(data[flushed:])
            chunk = _read_next()
            if not chunk:
                # Reached EOF without finding `</sheetData>`.
                raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL)
            remainder.extend(chunk)

    # Phase 4: Buffer suffix after `</sheetData>` to EOF and patch `<pageSetup>`.
    if max_fragment_bytes > 0 and len(suffix_buf) > max_fragment_bytes:
        raise InvalidRequest(fragment_limit_msg)
    while True:
        chunk = _read_next()
        if not chunk:
            break
        suffix_buf.extend(chunk)
        if max_fragment_bytes > 0 and len(suffix_buf) > max_fragment_bytes:
            raise InvalidRequest(fragment_limit_msg)

    patched_suffix = _patch_suffix(
        bytes(suffix_buf),
        worksheet_open_tag=worksheet_open_tag,
        root_qname=root_qname,
        orientation=orientation,
        fit_to_page=fit_to_page,
        parser=parser,
    )
    dst.write(patched_suffix)
    return cells_so_far


def _copy_zip_info(info: zipfile.ZipInfo) -> zipfile.ZipInfo:
    out_info = zipfile.ZipInfo(info.filename, date_time=info.date_time)
    out_info.compress_type = info.compress_type
    out_info.external_attr = info.external_attr
    return out_info


def patch_xlsx_print_settings(
    file_path: str,
    output_path: str,
    *,
    orientation: str,
    fit_to_page: str,
    max_worksheet_mb: int = MAX_XLSX_LAYOUT_WORKSHEET_MB,
    max_fragment_mb: int = MAX_XLSX_LAYOUT_FRAGMENT_MB,
    max_cells: int = MAX_XLSX_LAYOUT_CELLS,
) -> None:
    """Write a copy of ``file_path`` to ``output_path`` with updated worksheet print settings."""
    max_worksheet_bytes = max_worksheet_mb * 1024 * 1024 if max_worksheet_mb > 0 else 0
    max_fragment_bytes = max_fragment_mb * 1024 * 1024 if max_fragment_mb > 0 else 0
    parser = _make_safe_parser()

    try:
        with (
            zipfile.ZipFile(file_path, "r") as zin,
            zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zout,
        ):
            worksheet_entries = _resolve_worksheet_entries(
                zin,
                parser=parser,
                max_fragment_bytes=max_fragment_bytes,
            )

            cells_so_far = 0
            for info in zin.infolist():
                out_info = _copy_zip_info(info)
                if info.is_dir():
                    zout.writestr(out_info, b"")
                    continue

                if info.filename not in worksheet_entries:
                    with zin.open(info, "r") as src, zout.open(out_info, "w") as dst:
                        shutil.copyfileobj(src, dst, length=_STREAM_CHUNK_SIZE)
                    continue

                if max_worksheet_bytes > 0 and info.file_size > max_worksheet_bytes:
                    raise InvalidRequest(
                        f"Worksheet '{info.filename}' exceeds the {max_worksheet_mb} MB "
                        "layout processing limit."
                    )

                with zin.open(info, "r") as src, zout.open(out_info, "w") as dst:
                    cells_so_far = _stream_patch_worksheet(
                        src,
                        dst,
                        sheet_name=info.filename,
                        orientation=orientation,
                        fit_to_page=fit_to_page,
                        parser=parser,
                        max_worksheet_bytes=max_worksheet_bytes,
                        max_worksheet_mb=max_worksheet_mb,
                        max_fragment_bytes=max_fragment_bytes,
                        max_fragment_mb=max_fragment_mb,
                        max_cells=max_cells,
                        cells_so_far=cells_so_far,
                    )
    except InvalidRequest:
        raise
    except (
        zipfile.BadZipFile,
        zipfile.LargeZipFile,
        zlib.error,
        EOFError,
        etree.XMLSyntaxError,
        NotImplementedError,
    ) as exc:
        raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL) from exc
    except RuntimeError as exc:
        message = str(exc).lower()
        if "encrypted" in message or "password" in message:
            raise InvalidRequest(_CORRUPT_SPREADSHEET_DETAIL) from exc
        raise
