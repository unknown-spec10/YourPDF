"""Security tests for OOXML external-link rejection and hardened LibreOffice profiles."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlparse
from urllib.request import url2pathname

import pytest
from fastapi import UploadFile

from app.errors import InvalidRequest
from app.tasks import libreoffice as lo_helper, office_tasks
from app.tasks.pdf import text as pdf_text
from app.validation import validate_office_content

DOCX_CT = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX_CT = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
XLSX_CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _png_bytes() -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (20, 120, 220)).save(buf, format="PNG")
    return buf.getvalue()


def _make_upload(data: bytes, filename: str) -> UploadFile:
    return UploadFile(filename=filename, file=io.BytesIO(data))


def _base_docx_bytes() -> bytes:
    from docx import Document

    buf = io.BytesIO()
    doc = Document()
    doc.add_paragraph("Normal local paragraph")
    doc.save(buf)
    return buf.getvalue()


def _base_pptx_bytes() -> bytes:
    from pptx import Presentation

    buf = io.BytesIO()
    prs = Presentation()
    prs.slides.add_slide(prs.slide_layouts[6])
    prs.save(buf)
    return buf.getvalue()


def _base_xlsx_bytes() -> bytes:
    from openpyxl import Workbook

    buf = io.BytesIO()
    wb = Workbook()
    ws = wb.active
    ws["A1"] = "Normal cell"
    wb.save(buf)
    return buf.getvalue()


def _patch_zip(raw: bytes, replacements: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(raw), "r") as zin,
        zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zout,
    ):
        written = set()
        for info in zin.infolist():
            if info.filename in replacements:
                zout.writestr(info.filename, replacements[info.filename])
                written.add(info.filename)
            else:
                zout.writestr(info, zin.read(info.filename))
        for name, content in replacements.items():
            if name not in written:
                zout.writestr(name, content)
    return out.getvalue()


def _append_rel(raw_zip: bytes, rels_path: str, rel_xml: str) -> bytes:
    with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zin:
        if rels_path in zin.namelist():
            existing = zin.read(rels_path).decode("utf-8")
            updated = existing.replace("</Relationships>", f"{rel_xml}</Relationships>")
        else:
            updated = (
                f'<?xml version="1.0" encoding="UTF-8"?>'
                f'<Relationships xmlns="{REL_NS}">{rel_xml}</Relationships>'
            )
    return _patch_zip(raw_zip, {rels_path: updated.encode("utf-8")})


def _append_word_body(
    raw_zip: bytes, body_snippet: str, *, part: str = "word/document.xml"
) -> bytes:
    with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zin:
        if part in zin.namelist():
            existing = zin.read(part).decode("utf-8")
            updated = existing.replace("</w:body>", f"{body_snippet}</w:body>")
        else:
            updated = (
                f'<?xml version="1.0" encoding="UTF-8"?>'
                f'<w:hdr xmlns:w="{W_NS}" xmlns:r="{R_NS}" xmlns:a="{A_NS}">'
                f"{body_snippet}</w:hdr>"
            )
    return _patch_zip(raw_zip, {part: updated.encode("utf-8")})


# --- Valid documents still pass --------------------------------------------------------


def test_valid_docx_with_embedded_image_and_hyperlinks_passes():
    from docx import Document

    buf = io.BytesIO()
    doc = Document()
    doc.add_paragraph("Hello world")
    doc.add_picture(io.BytesIO(_png_bytes()))
    doc.save(buf)

    data = _append_rel(
        buf.getvalue(),
        "word/_rels/document.xml.rels",
        (
            f'<Relationship Id="rId901" Type="{R_NS}/hyperlink" '
            'Target="https://example.com/docs" TargetMode="External"/>'
            f'<Relationship Id="rId902" Type="{R_NS}/hyperlink" '
            'Target="http://example.org" TargetMode="External"/>'
            f'<Relationship Id="rId903" Type="{R_NS}/hyperlink" '
            'Target="mailto:user@example.com" TargetMode="External"/>'
            f'<Relationship Id="rId904" Type="{R_NS}/hyperlink" '
            'Target="#section-1" TargetMode="External"/>'
        ),
    )
    data = _append_word_body(
        data,
        '<w:p><w:fldSimple w:instr=" PAGE "/></w:p>'
        '<w:p><w:fldSimple w:instr=" HYPERLINK &quot;https://example.com&quot; "/></w:p>',
    )

    validate_office_content(_make_upload(data, "valid.docx"), "docx")


def test_valid_pptx_with_embedded_image_and_hyperlink_passes():
    from pptx import Presentation
    from pptx.util import Inches

    buf = io.BytesIO()
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    slide.shapes.add_picture(io.BytesIO(_png_bytes()), Inches(1), Inches(1))
    tx_box = slide.shapes.add_textbox(Inches(1), Inches(2), Inches(3), Inches(1))
    run = tx_box.text_frame.paragraphs[0].add_run()
    run.text = "Example"
    run.hyperlink.address = "https://example.com"
    prs.save(buf)

    validate_office_content(_make_upload(buf.getvalue(), "valid.pptx"), "pptx")


_SAFE_INLINE_SVG = (
    b'<?xml version="1.0" encoding="UTF-8"?>'
    b'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" '
    b'"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">'
    b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
    b'width="16" height="16">'
    b'<defs><rect id="box" width="8" height="8" fill="#123456"/></defs>'
    b'<use href="#box"/>'
    b'<image xlink:href="data:image/png;base64,iVBORw0KGgo=" width="4" height="4"/>'
    b"</svg>"
)


def test_valid_docx_and_pptx_with_safe_embedded_svg_pass():
    docx_data = _patch_zip(_base_docx_bytes(), {"word/media/icon.svg": _SAFE_INLINE_SVG})
    validate_office_content(_make_upload(docx_data, "safe-svg.docx"), "docx")

    pptx_data = _patch_zip(_base_pptx_bytes(), {"ppt/media/icon.svg": _SAFE_INLINE_SVG})
    validate_office_content(_make_upload(pptx_data, "safe-svg.pptx"), "pptx")


# --- External non-hyperlink relationships are rejected ---------------------------------


@pytest.mark.parametrize(
    "rel_type",
    [
        f"{R_NS}/image",
        f"{R_NS}/oleObject",
        f"{R_NS}/externalLink",
        f"{R_NS}/frame",
        f"{R_NS}/subDocument",
        f"{R_NS}/theme",
        f"{R_NS}/attachedTemplate",
    ],
)
def test_docx_external_resource_relationship_rejected(rel_type):
    data = _append_rel(
        _base_docx_bytes(),
        "word/_rels/document.xml.rels",
        (
            f'<Relationship Id="rId999" Type="{rel_type}" '
            'Target="http://127.0.0.1:8000/ssrf" TargetMode="External"/>'
        ),
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "evil.docx"), "docx")


@pytest.mark.parametrize(
    "rel_type",
    [
        f"{R_NS}/image",
        f"{R_NS}/oleObject",
        f"{R_NS}/externalLink",
        f"{R_NS}/theme",
    ],
)
def test_pptx_external_resource_relationship_rejected(rel_type):
    data = _append_rel(
        _base_pptx_bytes(),
        "ppt/slides/_rels/slide1.xml.rels",
        (
            f'<Relationship Id="rId999" Type="{rel_type}" '
            'Target="http://127.0.0.1:8000/ssrf" TargetMode="External"/>'
        ),
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "evil.pptx"), "pptx")


@pytest.mark.parametrize(
    "target",
    [
        "file:///etc/passwd",
        "ftp://127.0.0.1/secret",
        "smb://10.0.0.1/share/a.png",
        "gopher://127.0.0.1:70/",
        "javascript:alert(1)",
        "data:text/html,hi",
        "//127.0.0.1/probe.png",
        "\\\\127.0.0.1\\share\\probe.png",
        "/etc/passwd",
        "C:\\Windows\\win.ini",
    ],
)
def test_unsafe_hyperlink_target_schemes_rejected(target):
    data = _append_rel(
        _base_docx_bytes(),
        "word/_rels/document.xml.rels",
        (
            f'<Relationship Id="rId999" Type="{R_NS}/hyperlink" '
            f'Target="{target}" TargetMode="External"/>'
        ),
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "bad-link.docx"), "docx")


@pytest.mark.parametrize(
    "target",
    [
        "http://169.254.169.254/latest/meta-data/",
        "file:///etc/passwd",
        "\\\\127.0.0.1\\share\\img.png",
    ],
)
def test_internal_relationship_with_external_target_rejected(target):
    data = _append_rel(
        _base_docx_bytes(),
        "word/_rels/document.xml.rels",
        f'<Relationship Id="rId999" Type="{R_NS}/image" Target="{target}"/>',
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "sneaky.docx"), "docx")


# --- External r:link attributes and dangerous fields are rejected ----------------------


def test_docx_external_r_link_attribute_rejected():
    data = _append_word_body(
        _base_docx_bytes(),
        f'<w:p><w:r><a:blip xmlns:a="{A_NS}" xmlns:r="{R_NS}" r:link="rId5"/></w:r></w:p>',
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "rlink.docx"), "docx")


def test_docx_header_external_r_link_attribute_rejected():
    data = _append_word_body(
        _base_docx_bytes(),
        f'<w:p><w:r><a:blip xmlns:a="{A_NS}" xmlns:r="{R_NS}" r:link="rId5"/></w:r></w:p>',
        part="word/header1.xml",
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "hdr-rlink.docx"), "docx")


def test_pptx_slide_external_r_link_attribute_rejected():
    base = _base_pptx_bytes()
    with zipfile.ZipFile(io.BytesIO(base), "r") as zin:
        slide_xml = zin.read("ppt/slides/slide1.xml").decode("utf-8")
    injected = slide_xml.replace(
        "</p:spTree>",
        f'<a:blip xmlns:a="{A_NS}" xmlns:r="{R_NS}" r:link="rId5"/></p:spTree>',
    )
    data = _patch_zip(base, {"ppt/slides/slide1.xml": injected.encode("utf-8")})
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "rlink.pptx"), "pptx")


@pytest.mark.parametrize(
    "instr",
    [
        ' INCLUDEPICTURE "http://127.0.0.1/p.png" \\d ',
        ' INCLUDETEXT "http://127.0.0.1/secret.txt" ',
        ' LINK Excel.Sheet.12 "http://127.0.0.1/a.xlsx" ',
        ' DDE cmd "/c calc" ',
        ' DDEAUTO c:\\windows\\system32\\cmd.exe "/k calc" ',
        'includepicture "http://127.0.0.1/lower.png"',
    ],
)
def test_docx_simple_field_external_instruction_rejected(instr):
    escaped = instr.replace('"', "&quot;")
    data = _append_word_body(
        _base_docx_bytes(),
        f'<w:p><w:fldSimple w:instr="{escaped}"/></w:p>',
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "fldsimple.docx"), "docx")


@pytest.mark.parametrize(
    "parts",
    [
        [" INCLUDE", 'PICTURE "http://127.0.0.1/p.png" '],
        [" INC", "LUDETEXT ", '"http://127.0.0.1/t.txt"'],
        [" LI", 'NK Word.Document "http://127.0.0.1/d.docx"'],
        [" D", "DE ", 'cmd "/c whoami"'],
        [" DDE", "AUTO ", 'cmd "/c whoami"'],
    ],
)
def test_docx_split_complex_field_instruction_rejected(parts):
    runs = "".join(f"<w:r><w:instrText>{p}</w:instrText></w:r>" for p in parts)
    snippet = (
        "<w:p>"
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
        f"{runs}"
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
        '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
        "</w:p>"
    )
    data = _append_word_body(_base_docx_bytes(), snippet)
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "complex-field.docx"), "docx")


@pytest.mark.parametrize(
    "part",
    ["./word/header1.xml", "word/./header1.xml", "../word/header1.xml", "word//header1.xml"],
)
def test_dot_segment_xml_part_external_r_link_rejected(part):
    # Part-name normalization must not let a dotted/duplicate-segment spelling of a
    # word/*.xml part slip past the XML inspection.
    data = _append_word_body(
        _base_docx_bytes(),
        f'<w:p><w:r><a:blip xmlns:a="{A_NS}" xmlns:r="{R_NS}" r:link="rId5"/></w:r></w:p>',
        part=part,
    )
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "dotseg.docx"), "docx")


def test_xxe_doctype_in_ooxml_rejected():
    xxe_doc = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "http://127.0.0.1:9/xxe"> ]>'
        b'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        b"<w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>"
    )
    data = _patch_zip(_base_docx_bytes(), {"word/document.xml": xxe_doc})
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "xxe.docx"), "docx")


# --- altChunk, aFChunk, embedded HTML/RTF, embedded SVG, and all-XML DTD checks --------


@pytest.mark.parametrize(
    ("rel_type", "target_mode_attr"),
    [
        (f"{R_NS}/aFChunk", ""),
        (f"{R_NS}/aFChunk", ' TargetMode="External"'),
        ("http://purl.oclc.org/ooxml/officeDocument/relationships/aFChunk", ""),
        (
            "http://purl.oclc.org/ooxml/officeDocument/relationships/aFChunk",
            ' TargetMode="External"',
        ),
    ],
)
def test_docx_afchunk_relationship_rejected(rel_type, target_mode_attr):
    data = _append_rel(
        _base_docx_bytes(),
        "word/_rels/document.xml.rels",
        f'<Relationship Id="rId99" Type="{rel_type}" Target="chunk.bin"{target_mode_attr}/>',
    )
    with pytest.raises(InvalidRequest, match="external resource links"):
        validate_office_content(_make_upload(data, "afchunk.docx"), "docx")


@pytest.mark.parametrize("part", ["word/document.xml", "word/header1.xml"])
def test_docx_altchunk_element_rejected(part):
    data = _append_word_body(
        _base_docx_bytes(),
        f'<w:altChunk xmlns:r="{R_NS}" r:id="rId99"/>',
        part=part,
    )
    with pytest.raises(InvalidRequest, match="external resource links"):
        validate_office_content(_make_upload(data, "altchunk.docx"), "docx")


@pytest.mark.parametrize("kind", ["docx", "pptx"])
@pytest.mark.parametrize(
    "part_name",
    [
        "word/chunk.html",
        "word/chunk.htm",
        "word/chunk.xhtml",
        "word/chunk.mht",
        "word/chunk.mhtml",
        "word/chunk.rtf",
        "media/PAYLOAD.HTML",
        "./custom/note.RTF",
    ],
)
def test_embedded_html_or_rtf_part_rejected(kind, part_name):
    base = _base_docx_bytes() if kind == "docx" else _base_pptx_bytes()
    payload = b"<html><body><img src='http://127.0.0.1/ssrf'/></body></html>"
    data = _patch_zip(base, {part_name: payload})
    with pytest.raises(InvalidRequest, match="external resource links"):
        validate_office_content(_make_upload(data, f"embedded.{kind}"), kind)


@pytest.mark.parametrize("kind", ["docx", "pptx"])
@pytest.mark.parametrize(
    "svg_bytes",
    [
        (
            b'<svg xmlns="http://www.w3.org/2000/svg">'
            b'<image href="file:///etc/passwd" width="10" height="10"/>'
            b"</svg>"
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg">'
            b'<image href="http://127.0.0.1:8000/ssrf.png" width="10" height="10"/>'
            b"</svg>"
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
            b'<image xlink:href="file:///etc/passwd" width="10" height="10"/>'
            b"</svg>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8"?>'
            b'<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>'
            b'<svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>'
        ),
        b"<svg><unclosed>",
    ],
)
def test_embedded_svg_external_href_or_dtd_rejected(kind, svg_bytes):
    base = _base_docx_bytes() if kind == "docx" else _base_pptx_bytes()
    svg_path = "word/media/evil.svg" if kind == "docx" else "ppt/media/evil.svg"
    data = _patch_zip(base, {svg_path: svg_bytes})
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, f"evil-svg.{kind}"), kind)


@pytest.mark.parametrize("kind", ["docx", "pptx"])
@pytest.mark.parametrize(
    "xml_part", ["[Content_Types].xml", "docProps/core.xml", "customXml/item1.xml"]
)
def test_non_document_xml_part_dtd_rejected(kind, xml_part):
    base = _base_docx_bytes() if kind == "docx" else _base_pptx_bytes()
    dtd_xml = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<!DOCTYPE root [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>'
        b"<root>&xxe;</root>"
    )
    data = _patch_zip(base, {xml_part: dtd_xml})
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, f"dtd.{kind}"), kind)


def test_non_document_xml_part_malformed_rejected():
    data = _patch_zip(_base_docx_bytes(), {"customXml/item1.xml": b"<custom><unclosed>"})
    with pytest.raises(InvalidRequest):
        validate_office_content(_make_upload(data, "bad-custom.docx"), "docx")


@pytest.mark.parametrize("kind", ["docx", "pptx", "xlsx"])
def test_valid_office_documents_with_docprops_and_benign_custom_xml_pass(kind):
    base = (
        _base_docx_bytes()
        if kind == "docx"
        else _base_pptx_bytes()
        if kind == "pptx"
        else _base_xlsx_bytes()
    )
    benign_parts = {
        "docProps/core.xml": (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            b'xmlns:dc="http://purl.org/dc/elements/1.1/">'
            b"<dc:title>Quarterly Report</dc:title>"
            b"</cp:coreProperties>"
        ),
        "docProps/app.xml": (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
            b"<Application>YourPDF Test</Application>"
            b"</Properties>"
        ),
        "customXml/item1.xml": (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<customData xmlns="urn:example:custom"><note>Benign metadata</note></customData>'
        ),
    }
    data = _patch_zip(base, benign_parts)
    validate_office_content(_make_upload(data, f"benign.{kind}"), kind)


@pytest.mark.parametrize("kind", ["docx", "pptx", "xlsx"])
@pytest.mark.parametrize(
    "part_path",
    ["custom/header1.xml", "customXml/item1.xml", "alt/HEADER1.XML"],
)
@pytest.mark.parametrize(
    "xml_payload",
    [
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            b"<w:p><w:fldSimple w:instr='INCLUDEPICTURE \"http://127.0.0.1/inert-marker\"'/></w:p>"
            b"</w:hdr>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            b'<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>'
            b"<w:r><w:instrText>INCLUDE</w:instrText></w:r>"
            b'<w:r><w:instrText>PICTURE "http://127.0.0.1/inert-marker"</w:instrText></w:r>'
            b'<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
            b'<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
            b"</w:hdr>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            b'<w:altChunk r:id="rId99"/>'
            b"</w:hdr>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<x:externalLink xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            b'<x:ddeLink ddeService="cmd" ddeTopic="/c calc"/>'
            b"</x:externalLink>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<x:externalLink xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            b'<x:oleLink progId="Word.Document"/>'
            b"</x:externalLink>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<x:externalLink xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            b'<x:externalBook r:id="rId1"/>'
            b"</x:externalLink>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<x:connections xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            b'<x:webPr url="http://127.0.0.1/ssrf"/>'
            b"</x:connections>"
        ),
        (
            b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            b'<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            b'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            b'<w:p><w:r><a:blip r:link="rId5"/></w:r></w:p>'
            b"</w:hdr>"
        ),
    ],
)
def test_non_standard_xml_part_forbidden_elements_rejected(kind, part_path, xml_payload):
    base = (
        _base_docx_bytes()
        if kind == "docx"
        else _base_pptx_bytes()
        if kind == "pptx"
        else _base_xlsx_bytes()
    )
    data = _patch_zip(base, {part_path: xml_payload})
    with pytest.raises(InvalidRequest, match="external resource links or dynamic fields"):
        validate_office_content(_make_upload(data, f"bypass.{kind}"), kind)


@pytest.mark.parametrize(
    ("endpoint", "kind", "field"),
    [
        ("/api/v1/docx-to-pdf", "docx", "file"),
        ("/api/v1/office/docx-to-images", "docx", "file"),
        ("/api/v1/office/merge-docx", "docx", "files"),
        ("/api/v1/office/pptx-to-pdf", "pptx", "file"),
        ("/api/v1/office/pptx-to-images", "pptx", "file"),
        ("/api/v1/office/merge-pptx", "pptx", "files"),
        ("/api/v1/office/xlsx-to-pdf", "xlsx", "file"),
    ],
)
def test_all_seven_office_endpoints_reject_non_standard_xml_part_bypass(
    client, endpoint, kind, field
):
    header_xml = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        b"<w:p><w:fldSimple w:instr='INCLUDEPICTURE \"http://127.0.0.1/inert-marker\"'/></w:p>"
        b"</w:hdr>"
    )
    if kind == "docx":
        base = _base_docx_bytes()
        payload = _append_rel(
            _patch_zip(base, {"custom/header1.xml": header_xml}),
            "word/_rels/document.xml.rels",
            f'<Relationship Id="rId990" Type="{R_NS}/header" Target="../custom/header1.xml"/>',
        )
        ct = DOCX_CT
    elif kind == "pptx":
        base = _base_pptx_bytes()
        payload = _patch_zip(base, {"custom/header1.xml": header_xml})
        ct = PPTX_CT
    else:
        base = _base_xlsx_bytes()
        payload = _patch_zip(base, {"custom/header1.xml": header_xml})
        ct = XLSX_CT

    if field == "files":
        files = [
            ("files", (f"bypass.{kind}", payload, ct)),
            ("files", (f"base.{kind}", base, ct)),
        ]
    else:
        files = [("file", (f"bypass.{kind}", payload, ct))]

    with (
        patch("app.tasks.libreoffice.convert_office_to_pdf") as mock_convert,
        patch("app.routers.office.merge_docx_task") as mock_merge_docx,
        patch("app.routers.office.merge_pptx_task") as mock_merge_pptx,
    ):
        response = client.post(endpoint, files=files)

    assert response.status_code == 400
    assert "external resource links or dynamic fields" in response.json()["detail"].lower()
    mock_convert.assert_not_called()
    mock_merge_docx.assert_not_called()
    mock_merge_pptx.assert_not_called()


# --- All Office conversion endpoints reject external links with HTTP 400 ---------------


@pytest.mark.parametrize(
    ("endpoint", "kind"),
    [
        ("/api/v1/docx-to-pdf", "docx"),
        ("/api/v1/office/docx-to-images", "docx"),
        ("/api/v1/office/pptx-to-pdf", "pptx"),
        ("/api/v1/office/pptx-to-images", "pptx"),
    ],
)
def test_office_conversion_endpoints_reject_external_links_before_libreoffice(
    client, endpoint, kind
):
    if kind == "docx":
        payload = _append_rel(
            _base_docx_bytes(),
            "word/_rels/document.xml.rels",
            (
                f'<Relationship Id="rId999" Type="{R_NS}/image" '
                'Target="http://127.0.0.1:8000/ssrf.png" TargetMode="External"/>'
            ),
        )
        upload = ("evil.docx", payload, DOCX_CT)
    else:
        payload = _append_rel(
            _base_pptx_bytes(),
            "ppt/slides/_rels/slide1.xml.rels",
            (
                f'<Relationship Id="rId999" Type="{R_NS}/image" '
                'Target="http://127.0.0.1:8000/ssrf.png" TargetMode="External"/>'
            ),
        )
        upload = ("evil.pptx", payload, PPTX_CT)

    with patch("app.tasks.libreoffice.convert_office_to_pdf") as mock_convert:
        response = client.post(endpoint, files={"file": upload})

    assert response.status_code == 400
    assert "external resource links" in response.json()["detail"].lower()
    mock_convert.assert_not_called()


@pytest.mark.parametrize("endpoint", ["/api/v1/docx-to-pdf", "/api/v1/office/docx-to-images"])
@pytest.mark.parametrize("vector", ["altchunk_elem", "afchunk_rel", "html_part", "rtf_part"])
def test_docx_endpoints_reject_altchunk_html_and_rtf_before_libreoffice(client, endpoint, vector):
    base = _base_docx_bytes()
    if vector == "altchunk_elem":
        payload = _append_word_body(base, f'<w:altChunk xmlns:r="{R_NS}" r:id="rId99"/>')
    elif vector == "afchunk_rel":
        payload = _append_rel(
            base,
            "word/_rels/document.xml.rels",
            f'<Relationship Id="rId99" Type="{R_NS}/aFChunk" Target="chunk.bin"/>',
        )
    elif vector == "html_part":
        payload = _patch_zip(base, {"word/chunk.html": b"<html><body>hi</body></html>"})
    else:
        payload = _patch_zip(base, {"word/chunk.rtf": b"{\\rtf1 hi}"})

    with patch("app.tasks.libreoffice.convert_office_to_pdf") as mock_convert:
        response = client.post(endpoint, files={"file": ("evil.docx", payload, DOCX_CT)})

    assert response.status_code == 400
    assert "external resource links" in response.json()["detail"].lower()
    mock_convert.assert_not_called()


@pytest.mark.parametrize(
    ("endpoint", "kind"),
    [
        ("/api/v1/docx-to-pdf", "docx"),
        ("/api/v1/office/docx-to-images", "docx"),
        ("/api/v1/office/pptx-to-pdf", "pptx"),
        ("/api/v1/office/pptx-to-images", "pptx"),
    ],
)
@pytest.mark.parametrize(
    "vector",
    ["svg_file_href", "svg_http_href", "svg_dtd", "custom_xml_dtd", "content_types_dtd"],
)
def test_office_endpoints_reject_embedded_svg_and_xml_dtd_before_libreoffice(
    client, endpoint, kind, vector
):
    base = _base_docx_bytes() if kind == "docx" else _base_pptx_bytes()
    svg_path = "word/media/evil.svg" if kind == "docx" else "ppt/media/evil.svg"
    if vector == "svg_file_href":
        payload = _patch_zip(
            base,
            {
                svg_path: (
                    b'<svg xmlns="http://www.w3.org/2000/svg">'
                    b'<image href="file:///etc/passwd" width="10" height="10"/></svg>'
                )
            },
        )
    elif vector == "svg_http_href":
        payload = _patch_zip(
            base,
            {
                svg_path: (
                    b'<svg xmlns="http://www.w3.org/2000/svg">'
                    b'<image href="http://127.0.0.1:8000/ssrf.png" width="10" height="10"/></svg>'
                )
            },
        )
    elif vector == "svg_dtd":
        payload = _patch_zip(
            base,
            {
                svg_path: (
                    b'<?xml version="1.0" encoding="UTF-8"?>'
                    b'<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>'
                    b'<svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>'
                )
            },
        )
    elif vector == "custom_xml_dtd":
        payload = _patch_zip(
            base,
            {
                "customXml/item1.xml": (
                    b'<?xml version="1.0" encoding="UTF-8"?>'
                    b'<!DOCTYPE custom [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>'
                    b"<custom>&xxe;</custom>"
                )
            },
        )
    else:
        payload = _patch_zip(
            base,
            {
                "[Content_Types].xml": (
                    b'<?xml version="1.0" encoding="UTF-8"?>'
                    b'<!DOCTYPE Types [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>'
                    b'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'
                )
            },
        )

    ct = DOCX_CT if kind == "docx" else PPTX_CT
    with patch("app.tasks.libreoffice.convert_office_to_pdf") as mock_convert:
        response = client.post(endpoint, files={"file": (f"evil.{kind}", payload, ct)})

    assert response.status_code == 400
    mock_convert.assert_not_called()


# --- Shared LibreOffice helper and hardened profile ------------------------------------


def test_convert_office_to_pdf_seeds_hardened_profile_and_cleans_up(tmp_path):
    input_file = tmp_path / "sample.docx"
    input_file.write_bytes(_base_docx_bytes())
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    seen: dict[str, object] = {}

    def fake_run_tool(cmd, *, timeout, check=True):
        seen["cmd"] = cmd
        user_inst = next(arg for arg in cmd if arg.startswith("-env:UserInstallation="))
        # url2pathname (not a naive split on "file://") so Windows URIs like
        # file:///D:/... resolve to D:\... instead of \D:\...
        profile_path = Path(url2pathname(urlparse(user_inst.split("=", 1)[1]).path))
        seen["profile_path"] = profile_path
        xcu = profile_path / "user" / "registrymodifications.xcu"
        assert xcu.is_file()
        xcu_text = xcu.read_text(encoding="utf-8")
        assert 'oor:name="Link"' in xcu_text
        assert "<value>0</value>" in xcu_text
        assert 'oor:name="BlockUntrustedRefererLinks"' in xcu_text
        assert 'oor:name="MacroSecurityLevel"' in xcu_text
        (out_dir / "sample.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")

    with (
        patch.object(lo_helper, "find_soffice", return_value="/usr/local/bin/soffice"),
        patch.object(lo_helper, "run_tool", side_effect=fake_run_tool),
    ):
        pdf_path = lo_helper.convert_office_to_pdf(str(input_file), str(out_dir))

    assert pdf_path == str(out_dir / "sample.pdf")
    assert not seen["profile_path"].exists()


def test_both_conversion_paths_delegate_to_shared_libreoffice_helper(tmp_path):
    docx_file = tmp_path / "doc.docx"
    docx_file.write_bytes(_base_docx_bytes())
    generated = tmp_path / "doc.pdf"
    generated.write_bytes(b"%PDF-1.4\n%%EOF\n")

    with patch.object(
        office_tasks, "convert_office_to_pdf", return_value=str(generated)
    ) as mock_office:
        result = office_tasks._convert_docx_or_pptx_to_pdf(str(docx_file), str(tmp_path))
    assert result == str(generated)
    mock_office.assert_called_once_with(str(docx_file), str(tmp_path))

    docx_file2 = tmp_path / "doc2.docx"
    docx_file2.write_bytes(_base_docx_bytes())
    generated2 = tmp_path / "doc2.pdf"
    generated2.write_bytes(b"%PDF-1.4\n%%EOF\n")

    with patch.object(pdf_text, "convert_office_to_pdf", return_value=str(generated2)) as mock_pdf:
        data, name = pdf_text.docx_to_pdf_task(str(docx_file2), original_filename="report.docx")
    assert data.startswith(b"%PDF-1.4")
    assert name == "converted_report.pdf"
    mock_pdf.assert_called_once()


def test_dockerfile_xcu_matches_python_helper():
    repo_root = Path(__file__).resolve().parents[2]
    xcu_file = repo_root / "web" / "libreoffice-registrymodifications.xcu"
    assert xcu_file.read_text(encoding="utf-8") == lo_helper.HARDENED_REGISTRY_MODIFICATIONS_XCU


# --- Bounded streaming XLSX print-settings preprocessing -------------------------------


def _build_large_xlsx_bytes(rows: int = 50_000, cols: int = 10) -> bytes:
    """Build a valid multi-hundred-thousand-cell XLSX quickly without openpyxl DOM overhead."""
    col_letters = [chr(ord("A") + i) for i in range(cols)]
    row_chunks: list[str] = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<dimension ref="A1:{col_letters[-1]}{rows}"/>'
        "<sheetData>"
    ]
    for r in range(1, rows + 1):
        cells = "".join(f'<c r="{col}{r}"><v>{r}</v></c>' for col in col_letters)
        row_chunks.append(f'<row r="{r}">{cells}</row>')
    row_chunks.append("</sheetData></worksheet>")
    sheet_xml = "".join(row_chunks).encode("utf-8")
    return _patch_zip(_base_xlsx_bytes(), {"xl/worksheets/sheet1.xml": sheet_xml})


def test_xlsx_to_pdf_500k_cell_workbook_streams_without_in_process_rss_spike(client, tmp_path):
    import os
    import time

    from app.process import process_rss_mb

    large_xlsx = _build_large_xlsx_bytes(rows=50_000, cols=10)
    captured: dict[str, bytes] = {}

    def _fake_convert(file_path: str, output_dir: str, **_kwargs) -> str:
        with zipfile.ZipFile(file_path, "r") as zf:
            with zf.open("xl/worksheets/sheet1.xml", "r") as fh:
                head = fh.read(512)
                tail = b""
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    tail = (tail + chunk)[-512:]
                captured["head"] = head
                captured["tail"] = tail
        out_path = Path(output_dir) / f"{Path(file_path).stem}.pdf"
        out_path.write_bytes(b"%PDF-1.4\n%%EOF\n")
        return str(out_path)

    # 1. Measure isolated _prepare_xlsx_with_layout directly: zero in-process DOM load.
    src_path = tmp_path / "large_500k.xlsx"
    src_path.write_bytes(large_xlsx)
    rss_before_prep = process_rss_mb(os.getpid())
    prep_started = time.monotonic()
    with patch("openpyxl.load_workbook", side_effect=AssertionError("must not call openpyxl")):
        prepared_path = office_tasks._prepare_xlsx_with_layout(
            str(src_path),
            str(tmp_path),
            orientation="landscape",
            fit_to_page="fit_columns",
        )
    prep_elapsed = time.monotonic() - prep_started
    rss_after_prep = process_rss_mb(os.getpid())
    Path(prepared_path).unlink(missing_ok=True)

    assert prep_elapsed < 5.0, f"_prepare_xlsx_with_layout took {prep_elapsed:.2f}s"
    if rss_before_prep is not None and rss_after_prep is not None:
        assert (rss_after_prep - rss_before_prep) < 20.0, (
            f"_prepare_xlsx_with_layout grew main-process RSS by "
            f"{rss_after_prep - rss_before_prep:.1f} MiB"
        )

    # 2. End-to-end HTTP check: landscape+fit_columns must add negligible time over
    #    the orientation=auto baseline and preserve patched print settings.
    with (
        patch("app.tasks.office_tasks.convert_office_to_pdf", side_effect=_fake_convert),
        patch("openpyxl.load_workbook", side_effect=AssertionError("must not call openpyxl")),
    ):
        auto_started = time.monotonic()
        auto_resp = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("large_500k.xlsx", large_xlsx, XLSX_CT)},
            data={"orientation": "auto", "fit_to_page": "none"},
        )
        auto_elapsed = time.monotonic() - auto_started

        target_started = time.monotonic()
        response = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("large_500k.xlsx", large_xlsx, XLSX_CT)},
            data={"orientation": "landscape", "fit_to_page": "fit_columns"},
        )
        target_elapsed = time.monotonic() - target_started

    assert auto_resp.status_code == 200, auto_resp.text
    assert response.status_code == 200, response.text
    assert response.content.startswith(b"%PDF-")
    assert b'fitToPage="1"' in captured["head"]
    assert b'orientation="landscape"' in captured["tail"]
    assert b'fitToWidth="1"' in captured["tail"]
    assert b'fitToHeight="0"' in captured["tail"]
    assert (target_elapsed - auto_elapsed) < 5.0, (
        f"landscape added {target_elapsed - auto_elapsed:.2f}s over orientation=auto"
    )


def test_xlsx_layout_rejects_worksheets_exceeding_processing_ceilings(tmp_path):
    from app.tasks.xlsx_layout import patch_xlsx_print_settings

    src = tmp_path / "input.xlsx"
    out = tmp_path / "output.xlsx"
    src.write_bytes(_build_large_xlsx_bytes(rows=50, cols=10))  # 500 cells

    with pytest.raises(InvalidRequest, match="cell limit"):
        patch_xlsx_print_settings(
            str(src),
            str(out),
            orientation="landscape",
            fit_to_page="none",
            max_cells=100,
        )

    huge_prefix = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + b"<!--"
        + b"x" * (2 * 1024 * 1024)
        + b"-->"
        + b"<sheetData/>"
        + b"</worksheet>"
    )
    src_frag = tmp_path / "frag.xlsx"
    src_frag.write_bytes(_patch_zip(_base_xlsx_bytes(), {"xl/worksheets/sheet1.xml": huge_prefix}))

    with pytest.raises(InvalidRequest, match="processing limit"):
        patch_xlsx_print_settings(
            str(src_frag),
            str(out),
            orientation="landscape",
            fit_to_page="none",
            max_fragment_mb=1,
        )

    with pytest.raises(InvalidRequest, match="layout processing limit"):
        patch_xlsx_print_settings(
            str(src_frag),
            str(out),
            orientation="landscape",
            fit_to_page="none",
            max_worksheet_mb=1,
        )


def test_xlsx_layout_counts_cells_under_namespace_alias(tmp_path):
    from app.tasks.xlsx_layout import patch_xlsx_print_settings

    sheet_xml = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<s:worksheet xmlns:s="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        b"<s:sheetData>"
        b'<s:row r="1"><s:c r="A1"><s:v>1</s:v></s:c><s:c r="B1"><s:v>2</s:v></s:c></s:row>'
        b"</s:sheetData>"
        b"</s:worksheet>"
    )
    src = tmp_path / "aliased.xlsx"
    out = tmp_path / "out.xlsx"
    src.write_bytes(_patch_zip(_base_xlsx_bytes(), {"xl/worksheets/sheet1.xml": sheet_xml}))

    with pytest.raises(InvalidRequest, match="cell limit"):
        patch_xlsx_print_settings(
            str(src),
            str(out),
            orientation="landscape",
            fit_to_page="none",
            max_cells=1,
        )


def test_xlsx_layout_ignores_closing_tag_text_in_comments_and_pis(tmp_path):
    from app.tasks.xlsx_layout import patch_xlsx_print_settings

    sheet_xml = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        b"<sheetData>"
        b'<row r="1"><c r="A1"><v>1</v></c></row>'
        b"<!-- literal </sheetData> comment -->"
        b"<?pi literal </sheetData> ?>"
        b"</sheetData>"
        b"</worksheet>"
    )
    src = tmp_path / "comment.xlsx"
    out = tmp_path / "out.xlsx"
    src.write_bytes(_patch_zip(_base_xlsx_bytes(), {"xl/worksheets/sheet1.xml": sheet_xml}))

    patch_xlsx_print_settings(
        str(src),
        str(out),
        orientation="landscape",
        fit_to_page="none",
    )
    with zipfile.ZipFile(out, "r") as zf:
        patched = zf.read("xl/worksheets/sheet1.xml")
    assert b'orientation="landscape"' in patched


def test_xlsx_layout_propagates_oserror_and_rejects_corrupt_archive(tmp_path):
    from app.tasks.xlsx_layout import patch_xlsx_print_settings

    src = tmp_path / "input.xlsx"
    src.write_bytes(_base_xlsx_bytes())
    missing_dir_out = tmp_path / "missing" / "out.xlsx"
    with pytest.raises(OSError):
        patch_xlsx_print_settings(
            str(src),
            str(missing_dir_out),
            orientation="landscape",
            fit_to_page="none",
        )

    corrupt = tmp_path / "corrupt.xlsx"
    corrupt.write_bytes(b"not a zip archive")
    with pytest.raises(InvalidRequest, match="could not be opened"):
        patch_xlsx_print_settings(
            str(corrupt),
            str(tmp_path / "corrupt-out.xlsx"),
            orientation="landscape",
            fit_to_page="none",
        )


def test_xlsx_prepare_propagates_worker_runtime_and_move_oserror(tmp_path, monkeypatch):
    src = tmp_path / "input.xlsx"
    src.write_bytes(_base_xlsx_bytes())
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    with patch(
        "app.tasks.office_tasks.run_json_worker",
        side_effect=RuntimeError("worker exploded"),
    ):
        with pytest.raises(RuntimeError, match="worker exploded"):
            office_tasks._prepare_xlsx_with_layout(
                str(src),
                str(out_dir),
                orientation="landscape",
                fit_to_page="none",
            )

    class _Run:
        file_paths = {"xlsx": str(tmp_path / "artifact.xlsx")}

        def cleanup(self):
            pass

    with (
        patch("app.tasks.office_tasks.run_json_worker", return_value=_Run()),
        patch("app.tasks.office_tasks.shutil.move", side_effect=OSError("disk full")),
    ):
        with pytest.raises(OSError, match="disk full"):
            office_tasks._prepare_xlsx_with_layout(
                str(src),
                str(out_dir),
                orientation="landscape",
                fit_to_page="none",
            )


def test_xlsx_to_pdf_propagates_layout_worker_timeout_as_504(client):
    from app.workers.runner import WorkerTimeout

    with patch(
        "app.tasks.office_tasks.run_json_worker",
        side_effect=WorkerTimeout(
            "Processing timed out, the file may be too complex.",
            code="PROCESSING_TIMEOUT",
        ),
    ):
        response = client.post(
            "/api/v1/office/xlsx-to-pdf",
            files={"file": ("slow.xlsx", _base_xlsx_bytes(), XLSX_CT)},
            data={"orientation": "landscape"},
        )

    assert response.status_code == 504
    assert response.json().get("code") == "PROCESSING_TIMEOUT"
