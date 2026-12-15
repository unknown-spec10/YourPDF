"""Tests for bounded raw-stream ZIP verification in validate_office_content."""

from __future__ import annotations

import io
import struct
import zipfile
import zlib

import pytest
from fastapi import UploadFile

import app.validation as validation
from app.errors import InvalidRequest
from app.validation import validate_office_content

DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"


def _make_valid_docx() -> bytes:
    from docx import Document

    buf = io.BytesIO()
    doc = Document()
    doc.add_paragraph("Hello world")
    doc.save(buf)
    return buf.getvalue()


def _make_valid_pptx() -> bytes:
    from pptx import Presentation

    buf = io.BytesIO()
    prs = Presentation()
    prs.slides.add_slide(prs.slide_layouts[6])
    prs.save(buf)
    return buf.getvalue()


def _build_ooxml_zip(
    extra_entries: list[tuple[str, bytes, int]],
    *,
    kind: str = "docx",
) -> bytes:
    """Build a minimal OOXML archive with explicit per-entry compression methods."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
            compress_type=zipfile.ZIP_DEFLATED,
        )
        main_part = "word/document.xml" if kind == "docx" else "ppt/presentation.xml"
        zf.writestr(main_part, "<root/>", compress_type=zipfile.ZIP_DEFLATED)
        for name, data, comp_type in extra_entries:
            zf.writestr(name, data, compress_type=comp_type)
    return buf.getvalue()


def _find_cd_entry_offset(data: bytes, target_name: str) -> int:
    """Return the byte offset of the central directory header for ``target_name``."""
    eocd_pos = data.rfind(b"PK\x05\x06")
    assert eocd_pos != -1
    cd_offset = struct.unpack_from("<I", data, eocd_pos + 16)[0]
    pos = cd_offset
    target_bytes = target_name.encode("utf-8")
    while pos < eocd_pos:
        assert data[pos : pos + 4] == b"PK\x01\x02"
        fname_len, extra_len, comment_len = struct.unpack_from("<HHH", data, pos + 28)
        fname = data[pos + 46 : pos + 46 + fname_len]
        if fname == target_bytes:
            return pos
        pos += 46 + fname_len + extra_len + comment_len
    raise AssertionError(f"Entry {target_name!r} not found in central directory")


def _spoof_entry_headers(
    archive_bytes: bytes,
    target_name: str,
    *,
    fake_size: int,
    fake_crc: int,
    patch_local_header: bool = False,
) -> bytes:
    """Patch central directory (and optionally local header) file_size and CRC-32."""
    data = bytearray(archive_bytes)
    cd_pos = _find_cd_entry_offset(bytes(data), target_name)
    struct.pack_into("<I", data, cd_pos + 16, fake_crc & 0xFFFFFFFF)
    struct.pack_into("<I", data, cd_pos + 24, fake_size)
    if patch_local_header:
        lfh_pos = struct.unpack_from("<I", data, cd_pos + 42)[0]
        assert data[lfh_pos : lfh_pos + 4] == b"PK\x03\x04"
        struct.pack_into("<I", data, lfh_pos + 14, fake_crc & 0xFFFFFFFF)
        struct.pack_into("<I", data, lfh_pos + 22, fake_size)
    return bytes(data)


def _docx_with_deflated_zero_entry(
    size_bytes: int,
    *,
    entry_name: str = "custom/pad.bin",
    kind: str = "docx",
) -> bytes:
    """Build a valid DOCX/PPTX containing a deflated all-zero entry without buffering it all at once."""
    base = _make_valid_docx() if kind == "docx" else _make_valid_pptx()
    buf = io.BytesIO(base)
    with zipfile.ZipFile(buf, "a", compression=zipfile.ZIP_DEFLATED) as zf:
        with zf.open(entry_name, "w") as dest:
            chunk = b"\x00" * (1024 * 1024)
            remaining = size_bytes
            while remaining > 0:
                to_write = min(len(chunk), remaining)
                dest.write(chunk[:to_write])
                remaining -= to_write
    return buf.getvalue()


def _upload(payload: bytes, filename: str = "doc.docx") -> UploadFile:
    return UploadFile(file=io.BytesIO(payload), filename=filename)


def test_valid_docx_and_pptx_pass_and_restore_stream_offset():
    docx_upload = _upload(_make_valid_docx(), "valid.docx")
    validate_office_content(docx_upload, "docx")
    assert docx_upload.file.tell() == 0

    pptx_upload = _upload(_make_valid_pptx(), "valid.pptx")
    validate_office_content(pptx_upload, "pptx")
    assert pptx_upload.file.tell() == 0


def test_stored_empty_and_data_descriptor_entries_pass():
    # Build an archive containing a stored entry, a 0-byte deflated entry, and a data-descriptor entry.
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("[Content_Types].xml", "<Types/>", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
            compress_type=zipfile.ZIP_DEFLATED,
        )
        zf.writestr("custom/empty.bin", b"", compress_type=zipfile.ZIP_DEFLATED)
        # Writing via zf.open(..., "w") sets the data-descriptor flag (bit 3) with LFH sizes/CRC = 0.
        with zf.open("custom/streamed.txt", "w") as handle:
            handle.write(b"streamed payload with data descriptor")

    upload = _upload(buf.getvalue(), "mixed.docx")
    validate_office_content(upload, "docx")
    assert upload.file.tell() == 0


def test_valid_merge_docx_and_merge_pptx_succeed(client):
    docx_a = _make_valid_docx()
    docx_b = _make_valid_docx()
    resp = client.post(
        "/api/v1/office/merge-docx",
        files=[
            ("files", ("a.docx", docx_a, DOCX_MIME)),
            ("files", ("b.docx", docx_b, DOCX_MIME)),
        ],
    )
    assert resp.status_code == 200
    assert zipfile.is_zipfile(io.BytesIO(resp.content))

    pptx_a = _make_valid_pptx()
    pptx_b = _make_valid_pptx()
    resp = client.post(
        "/api/v1/office/merge-pptx",
        files=[
            ("files", ("a.pptx", pptx_a, PPTX_MIME)),
            ("files", ("b.pptx", pptx_b, PPTX_MIME)),
        ],
    )
    assert resp.status_code == 200
    assert zipfile.is_zipfile(io.BytesIO(resp.content))


def test_spoofed_201mb_deflate_bomb_rejected_on_merge_docx(client):
    """Acceptance criterion PoC: 201 MiB deflated entry with spoofed CD file_size=16 and CRC-32."""
    raw_bomb = _docx_with_deflated_zero_entry(201 * 1024 * 1024, entry_name="custom/pad.bin")
    fake_size = 16
    fake_crc = zlib.crc32(b"\x00" * fake_size) & 0xFFFFFFFF

    # Variant 1: central directory patched (exact PoC from spec).
    spoofed_cd_only = _spoof_entry_headers(
        raw_bomb,
        "custom/pad.bin",
        fake_size=fake_size,
        fake_crc=fake_crc,
        patch_local_header=False,
    )
    resp = client.post(
        "/api/v1/office/merge-docx",
        files=[
            ("files", ("normal.docx", _make_valid_docx(), DOCX_MIME)),
            ("files", ("bomb.docx", spoofed_cd_only, DOCX_MIME)),
        ],
    )
    assert resp.status_code == 400

    # Variant 2: both central directory and local header patched (or bit 3 data descriptor) —
    # forces the streaming decompressor to abort as soon as real output exceeds 200 MB.
    spoofed_both = _spoof_entry_headers(
        raw_bomb,
        "custom/pad.bin",
        fake_size=fake_size,
        fake_crc=fake_crc,
        patch_local_header=True,
    )
    resp = client.post(
        "/api/v1/office/merge-docx",
        files=[
            ("files", ("normal.docx", _make_valid_docx(), DOCX_MIME)),
            ("files", ("bomb2.docx", spoofed_both, DOCX_MIME)),
        ],
    )
    assert resp.status_code == 400
    assert "200 MB" in resp.json()["detail"]


def test_spoofed_total_size_bomb_across_multiple_entries_is_rejected(monkeypatch):
    """Cumulative decompressed byte cap aborts even when each part stays under MAX_OFFICE_PART_MB."""
    monkeypatch.setattr(validation, "MAX_OFFICE_PART_MB", 2)
    monkeypatch.setattr(validation, "MAX_OFFICE_TOTAL_MB", 3)

    # One honest 2 MiB entry + one spoofed 2 MiB entry (declared 16 bytes in CD + LFH):
    # declared total is ~2 MiB (< 3 MiB), so the pre-check passes, and streaming decompression
    # must abort on custom/b.bin as soon as cumulative output crosses 3 MiB.
    part = b"\x00" * (2 * 1024 * 1024)
    raw = _build_ooxml_zip(
        [
            ("custom/a.bin", part, zipfile.ZIP_DEFLATED),
            ("custom/b.bin", part, zipfile.ZIP_DEFLATED),
        ]
    )
    fake_size = 16
    fake_crc = zlib.crc32(b"\x00" * fake_size) & 0xFFFFFFFF
    spoofed = _spoof_entry_headers(
        raw,
        "custom/b.bin",
        fake_size=fake_size,
        fake_crc=fake_crc,
        patch_local_header=True,
    )

    upload = _upload(spoofed, "total_bomb.docx")
    with pytest.raises(InvalidRequest, match="exceed the 3 MB unpack limit"):
        validate_office_content(upload, "docx")
    assert upload.file.tell() == 0


def test_deflate_stream_longer_than_declared_file_size_under_cap_is_rejected(client):
    """Even under 200 MB, a deflate stream longer than info.file_size must return HTTP 400."""
    raw = _build_ooxml_zip([("custom/extra.bin", b"\x00" * (128 * 1024), zipfile.ZIP_DEFLATED)])
    fake_size = 16
    fake_crc = zlib.crc32(b"\x00" * fake_size) & 0xFFFFFFFF
    spoofed = _spoof_entry_headers(
        raw,
        "custom/extra.bin",
        fake_size=fake_size,
        fake_crc=fake_crc,
        patch_local_header=True,
    )

    resp = client.post(
        "/api/v1/office/merge-docx",
        files=[
            ("files", ("normal.docx", _make_valid_docx(), DOCX_MIME)),
            ("files", ("longer.docx", spoofed, DOCX_MIME)),
        ],
    )
    assert resp.status_code == 400
    assert "not a valid DOCX" in resp.json()["detail"]


def test_unsupported_compression_method_is_rejected():
    raw = _build_ooxml_zip([("custom/lzma.bin", b"hello" * 100, zipfile.ZIP_LZMA)])
    with pytest.raises(InvalidRequest, match="not a valid DOCX"):
        validate_office_content(_upload(raw), "docx")


def test_duplicate_member_names_are_rejected():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("word/document.xml", "<w:document/>")
        zf.writestr("word/document.xml", "<w:document>duplicate</w:document>")

    with pytest.raises(InvalidRequest, match="not a valid DOCX"):
        validate_office_content(_upload(buf.getvalue()), "docx")


def test_inconsistent_local_header_filename_is_rejected():
    raw = _build_ooxml_zip([("custom/ok.bin", b"payload", zipfile.ZIP_DEFLATED)])
    data = bytearray(raw)
    cd_pos = _find_cd_entry_offset(bytes(data), "custom/ok.bin")
    lfh_pos = struct.unpack_from("<I", data, cd_pos + 42)[0]
    # Mutate filename byte in local header only (same length).
    fname_start = lfh_pos + 30
    assert data[fname_start : fname_start + 13] == b"custom/ok.bin"
    data[fname_start : fname_start + 13] = b"custom/no.bin"

    with pytest.raises(InvalidRequest, match="not a valid DOCX"):
        validate_office_content(_upload(bytes(data)), "docx")


def test_crc_mismatch_is_rejected():
    raw = _build_ooxml_zip([("custom/data.bin", b"hello world", zipfile.ZIP_DEFLATED)])
    spoofed = _spoof_entry_headers(
        raw,
        "custom/data.bin",
        fake_size=len(b"hello world"),
        fake_crc=0xDEADBEEF,
        patch_local_header=True,
    )
    with pytest.raises(InvalidRequest, match="not a valid DOCX"):
        validate_office_content(_upload(spoofed), "docx")


def test_trailing_bytes_after_deflate_eof_are_rejected():
    """Appending extra compressed bytes after deflate EOF inside compress_size must be rejected."""
    raw = _build_ooxml_zip([("custom/tail.bin", b"abc", zipfile.ZIP_DEFLATED)])
    # Rebuild the archive manually with 4 trailing garbage bytes inside compress_size.
    data = bytearray(raw)
    cd_pos = _find_cd_entry_offset(bytes(data), "custom/tail.bin")
    lfh_pos = struct.unpack_from("<I", data, cd_pos + 42)[0]
    comp_size = struct.unpack_from("<I", data, cd_pos + 20)[0]
    fname_len, extra_len = struct.unpack_from("<HH", data, lfh_pos + 26)
    data_end = lfh_pos + 30 + fname_len + extra_len + comp_size

    # Insert 4 trailing bytes right after the deflate stream, and update compress_size + CD offset.
    trailer = b"\x00\x00\x00\x00"
    new_data = bytearray(data[:data_end] + trailer + data[data_end:])
    new_cd_pos = cd_pos + len(trailer)
    new_eocd_pos = new_data.rfind(b"PK\x05\x06")
    old_cd_offset = struct.unpack_from("<I", new_data, new_eocd_pos + 16)[0]

    struct.pack_into("<I", new_data, lfh_pos + 18, comp_size + len(trailer))
    struct.pack_into("<I", new_data, new_cd_pos + 20, comp_size + len(trailer))
    struct.pack_into("<I", new_data, new_eocd_pos + 16, old_cd_offset + len(trailer))

    with pytest.raises(InvalidRequest, match="not a valid DOCX"):
        validate_office_content(_upload(bytes(new_data)), "docx")


@pytest.mark.parametrize(
    ("path", "kind", "field"),
    [
        ("/api/v1/docx-to-pdf", "docx", "file"),
        ("/api/v1/office/docx-to-images", "docx", "file"),
        ("/api/v1/office/merge-docx", "docx", "files"),
        ("/api/v1/office/pptx-to-pdf", "pptx", "file"),
        ("/api/v1/office/pptx-to-images", "pptx", "file"),
        ("/api/v1/office/merge-pptx", "pptx", "files"),
    ],
)
def test_all_six_office_routes_reject_spoofed_bomb(client, monkeypatch, path, kind, field):
    monkeypatch.setattr(validation, "MAX_OFFICE_PART_MB", 1)
    bomb = _docx_with_deflated_zero_entry(2 * 1024 * 1024, entry_name="custom/pad.bin", kind=kind)
    fake_size = 16
    fake_crc = zlib.crc32(b"\x00" * fake_size) & 0xFFFFFFFF
    spoofed = _spoof_entry_headers(
        bomb,
        "custom/pad.bin",
        fake_size=fake_size,
        fake_crc=fake_crc,
        patch_local_header=True,
    )
    mime = DOCX_MIME if kind == "docx" else PPTX_MIME
    ext = f".{kind}"
    if field == "files":
        good = _make_valid_docx() if kind == "docx" else _make_valid_pptx()
        files = [
            ("files", (f"ok{ext}", good, mime)),
            ("files", (f"bomb{ext}", spoofed, mime)),
        ]
    else:
        files = [("file", (f"bomb{ext}", spoofed, mime))]

    resp = client.post(path, files=files)
    assert resp.status_code == 400
    assert "1 MB" in resp.json()["detail"]


def test_validate_office_batch_returns_verified_totals_and_resets_offsets():
    docx_a = _upload(_make_valid_docx(), "a.docx")
    docx_b = _upload(_make_valid_docx(), "b.docx")

    total_bytes, total_entries = validation.validate_office_batch([docx_a, docx_b], "docx")
    assert total_bytes > 0
    assert total_entries > 0
    assert docx_a.file.tell() == 0
    assert docx_b.file.tell() == 0


@pytest.mark.parametrize(
    ("path", "kind", "mime"),
    [
        ("/api/v1/office/merge-docx", "docx", DOCX_MIME),
        ("/api/v1/office/merge-pptx", "pptx", PPTX_MIME),
    ],
)
def test_merge_rejects_aggregate_uncompressed_size_over_budget(
    client, monkeypatch, path, kind, mime
):
    monkeypatch.setattr(validation, "MAX_OFFICE_PART_MB", 2)
    monkeypatch.setattr(validation, "MAX_OFFICE_TOTAL_MB", 3)

    # Each file is ~2 MiB uncompressed (individually under the 3 MB cap), but 2 files exceed 3 MB.
    big_file = _docx_with_deflated_zero_entry(
        2 * 1024 * 1024, entry_name="custom/pad.bin", kind=kind
    )
    resp = client.post(
        path,
        files=[
            ("files", (f"a.{kind}", big_file, mime)),
            ("files", (f"b.{kind}", big_file, mime)),
        ],
    )
    assert resp.status_code == 400
    assert "3 MB" in resp.json()["detail"]


def test_merge_rejects_spoofed_aggregate_uncompressed_size_across_files(monkeypatch):
    monkeypatch.setattr(validation, "MAX_OFFICE_PART_MB", 2)
    monkeypatch.setattr(validation, "MAX_OFFICE_TOTAL_MB", 3)

    part = b"\x00" * (2 * 1024 * 1024)
    honest = _build_ooxml_zip([("custom/a.bin", part, zipfile.ZIP_DEFLATED)])
    raw_second = _build_ooxml_zip([("custom/b.bin", part, zipfile.ZIP_DEFLATED)])
    fake_size = 16
    fake_crc = zlib.crc32(b"\x00" * fake_size) & 0xFFFFFFFF
    spoofed = _spoof_entry_headers(
        raw_second,
        "custom/b.bin",
        fake_size=fake_size,
        fake_crc=fake_crc,
        patch_local_header=True,
    )

    first_upload = _upload(honest, "honest.docx")
    second_upload = _upload(spoofed, "spoofed.docx")
    with pytest.raises(InvalidRequest, match="exceed the 3 MB unpack limit"):
        validation.validate_office_batch([first_upload, second_upload], "docx")
    assert first_upload.file.tell() == 0
    assert second_upload.file.tell() == 0


@pytest.mark.parametrize(
    ("path", "kind", "mime"),
    [
        ("/api/v1/office/merge-docx", "docx", DOCX_MIME),
        ("/api/v1/office/merge-pptx", "pptx", PPTX_MIME),
    ],
)
def test_merge_rejects_aggregate_entry_count_over_budget(client, monkeypatch, path, kind, mime):
    base = _make_valid_docx() if kind == "docx" else _make_valid_pptx()
    with zipfile.ZipFile(io.BytesIO(base)) as zf:
        single_entries = len(zf.infolist())

    # Allow one file comfortably, but disallow two files combined.
    monkeypatch.setattr(validation, "MAX_OFFICE_ENTRIES", single_entries + 1)

    resp = client.post(
        path,
        files=[
            ("files", (f"a.{kind}", base, mime)),
            ("files", (f"b.{kind}", base, mime)),
        ],
    )
    assert resp.status_code == 400
    assert "too many parts" in resp.json()["detail"].lower()


@pytest.mark.parametrize(
    ("path", "kind", "mime"),
    [
        ("/api/v1/office/merge-docx", "docx", DOCX_MIME),
        ("/api/v1/office/merge-pptx", "pptx", PPTX_MIME),
    ],
)
def test_merge_rejects_file_count_over_cap(client, monkeypatch, path, kind, mime):
    from app.routers import office as office_router

    monkeypatch.setattr(office_router, "MAX_OFFICE_MERGE_FILES", 3)
    sample = _make_valid_docx() if kind == "docx" else _make_valid_pptx()
    files = [("files", (f"f_{i}.{kind}", sample, mime)) for i in range(4)]

    resp = client.post(path, files=files)
    assert resp.status_code == 400
    assert "At most 3" in resp.json()["detail"]


def test_merge_docx_rejects_nine_50mb_docs_exceeding_default_400mb_budget(client):
    """Regression PoC: 9 valid ~50 MiB uncompressed DOCX files (~0.81 MiB compressed) -> HTTP 400."""
    from docx import Document

    doc = Document()
    chunk = "A" * 102400
    for _ in range(500):
        doc.add_paragraph(chunk)
    buf = io.BytesIO()
    doc.save(buf)
    single_docx = buf.getvalue()

    files = [("files", (f"doc_{i}.docx", single_docx, DOCX_MIME)) for i in range(9)]
    resp = client.post("/api/v1/office/merge-docx", files=files)
    assert resp.status_code == 400
    assert "400 MB" in resp.json()["detail"]


@pytest.mark.parametrize(
    ("kind", "factory"),
    [("docx", _make_valid_docx), ("pptx", _make_valid_pptx)],
)
def test_validate_office_content_opens_zip_once_and_reuses_one_xml_parser(
    monkeypatch, kind, factory
):
    payload = factory()
    real_zipfile = zipfile.ZipFile
    real_xml_parser = validation.etree.XMLParser
    zip_opens = 0
    member_opens = 0
    parser_creations = 0

    class SpyZipFile(real_zipfile):
        def __init__(self, *args, **kwargs):
            nonlocal zip_opens
            zip_opens += 1
            super().__init__(*args, **kwargs)

        def open(self, *args, **kwargs):
            nonlocal member_opens
            member_opens += 1
            return super().open(*args, **kwargs)

    def spy_xml_parser(*args, **kwargs):
        nonlocal parser_creations
        parser_creations += 1
        return real_xml_parser(*args, **kwargs)

    monkeypatch.setattr(validation.zipfile, "ZipFile", SpyZipFile)
    monkeypatch.setattr(validation.etree, "XMLParser", spy_xml_parser)

    upload = _upload(payload, f"sample.{kind}")
    verified_bytes, entry_count = validate_office_content(upload, kind)

    assert verified_bytes > 0
    assert entry_count > 1
    assert upload.file.tell() == 0
    assert zip_opens == 1
    assert member_opens == 0
    assert parser_creations == 1


def test_validate_office_batch_opens_each_zip_once_and_shares_one_xml_parser(monkeypatch):
    payload = _make_valid_docx()
    real_zipfile = zipfile.ZipFile
    real_xml_parser = validation.etree.XMLParser
    zip_opens = 0
    parser_creations = 0

    class SpyZipFile(real_zipfile):
        def __init__(self, *args, **kwargs):
            nonlocal zip_opens
            zip_opens += 1
            super().__init__(*args, **kwargs)

    def spy_xml_parser(*args, **kwargs):
        nonlocal parser_creations
        parser_creations += 1
        return real_xml_parser(*args, **kwargs)

    monkeypatch.setattr(validation.zipfile, "ZipFile", SpyZipFile)
    monkeypatch.setattr(validation.etree, "XMLParser", spy_xml_parser)

    uploads = [_upload(payload, f"doc_{i}.docx") for i in range(3)]
    total_bytes, total_entries = validation.validate_office_batch(uploads, "docx")

    assert total_bytes > 0
    assert total_entries > 0
    assert all(u.file.tell() == 0 for u in uploads)
    assert zip_opens == 3
    assert parser_creations == 1


def test_corrupt_crc_xml_part_is_never_passed_to_lxml(monkeypatch):
    raw = _build_ooxml_zip([])
    spoofed = _spoof_entry_headers(
        raw,
        "word/document.xml",
        fake_size=len(b"<root/>"),
        fake_crc=0xDEADBEEF,
        patch_local_header=True,
    )
    parsed_buffers: list[bytes] = []
    real_fromstring = validation.etree.fromstring

    def spy_fromstring(*args, **kwargs):
        parsed_buffers.append(bytes(args[0]))
        return real_fromstring(*args, **kwargs)

    monkeypatch.setattr(validation.etree, "fromstring", spy_fromstring)

    upload = _upload(spoofed, "bad_crc.docx")
    with pytest.raises(InvalidRequest, match="not a valid DOCX"):
        validate_office_content(upload, "docx")
    assert upload.file.tell() == 0
    # Other XML parts (e.g. [Content_Types].xml) may legitimately parse first,
    # but the CRC-corrupt word/document.xml buffer ("<root/>") must never reach lxml.
    assert b"<root/>" not in parsed_buffers
