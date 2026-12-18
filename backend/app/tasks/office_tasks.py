"""Synchronous office processing functions (in-request, no queue)."""

import logging
import os
import posixpath
import shutil
import uuid
import zipfile
from typing import BinaryIO

from lxml import etree

from app.errors import DomainError, InvalidRequest
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    ensure_tmp_dir,
    output_filename as output_name,
    resolve_path,
    resolve_paths,
)
from app.tasks.libreoffice import convert_office_to_pdf, run_office_to_pdf_task
from app.tasks.pdf.rasterise import rasterise_pdf_to_images

logger = logging.getLogger(__name__)


def _convert_docx_or_pptx_to_pdf(file_path: str, output_dir: str) -> str:
    """
    Converts a document (DOCX/PPTX) to PDF using LibreOffice headless mode.
    Returns the path to the generated PDF.
    """
    return convert_office_to_pdf(file_path, output_dir)


def merge_docx_task(file_paths: list[str], original_filename: str | None = None) -> FileArtifact:
    """Combine Word documents into one file and return a FileArtifact."""
    logger.info(f"Starting DOCX merge task for files: {file_paths}")

    from docx import Document

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"merged_{uuid.uuid4()}.docx"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)

    keep_output = False
    try:
        valid_paths = [fp for fp in resolved_paths if os.path.exists(fp)]
        if not valid_paths:
            raise Exception("No valid Word documents found to merge.")

        merged_document = Document(valid_paths[0])

        for fp in valid_paths[1:]:
            merged_document.add_page_break()
            sub_doc = Document(fp)

            for element in sub_doc.element.body:
                if element.tag.endswith("sectPr"):
                    continue
                merged_document.element.body.append(element)

        merged_document.save(output_path)

        download_name = output_name("merged", original_filename, extension=".docx")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"DOCX merge task failed: {e}")
        # A package that passes the marker gate can still be unopenable by python-docx;
        # that is a property of the upload, so it answers 400, not a bare 500.
        raise InvalidRequest(
            "One of these Word documents could not be opened. It may be corrupt."
        ) from e
    finally:
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)


def _office_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    *,
    original_filename: str | None,
    pages: str,
    quality: int = 85,
    budget_unit: str,
    single_prefix: str,
    archive_prefix: str,
    entry_prefix: str,
    start_log: str,
    failure_label: str,
) -> FileArtifact:
    """Convert an Office document to PDF, rasterize pages/slides, and clean up temp files."""
    logger.info(start_log)

    resolved_path = resolve_path(file_path)
    if not os.path.exists(resolved_path):
        raise FileNotFoundError(f"Input file not found: {resolved_path}")

    tmp_dir = ensure_tmp_dir()
    pdf_path = None
    try:
        pdf_path = _convert_docx_or_pptx_to_pdf(resolved_path, tmp_dir)
        return rasterise_pdf_to_images(
            pdf_path,
            img_format,
            dpi,
            tmp_dir=tmp_dir,
            pages=pages,
            original_filename=original_filename,
            budget_unit=budget_unit,
            single_prefix=single_prefix,
            archive_prefix=archive_prefix,
            entry_prefix=entry_prefix,
            quality=quality,
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"{failure_label} conversion failed: {e}")
        raise e
    finally:
        cleanup_paths(resolved_path, pdf_path)


def docx_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    original_filename: str | None = None,
    pages: str = "all",
    quality: int = 85,
) -> FileArtifact:
    """Convert DOCX to PDF first, rasterize pages, return single image or ZIP FileArtifact."""
    return _office_to_images_task(
        file_path,
        img_format,
        dpi,
        original_filename=original_filename,
        pages=pages,
        quality=quality,
        budget_unit="pages",
        single_prefix="image",
        archive_prefix="images",
        entry_prefix="page",
        start_log=(
            f"Starting DOCX to image task. Format: {img_format}, DPI: {dpi}, "
            f"Pages: {pages}, Quality: {quality}"
        ),
        failure_label="DOCX to Image",
    )


_XLSX_CORRUPT_DETAIL = "This spreadsheet could not be opened. It may be corrupt."

_WORKSHEET_REL_TYPES = frozenset(
    {
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
        "http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet",
    }
)
_RELATIONSHIP_ID_ATTRS = (
    "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id",
    "{http://purl.oclc.org/ooxml/officeDocument/relationships}id",
)
_PRE_PAGESETUPPR_TAGS = frozenset({"tabColor", "outlinePr"})
_POST_PAGESETUP_TAGS = frozenset(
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


def _xml_localname(tag: object) -> str | None:
    if not isinstance(tag, str):
        return None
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


def _parse_ooxml_xml_stream(stream: BinaryIO, parser: etree.XMLParser) -> etree._ElementTree:
    try:
        tree = etree.parse(stream, parser=parser)
    except etree.XMLSyntaxError as e:
        raise InvalidRequest(_XLSX_CORRUPT_DETAIL) from e
    if tree.docinfo.doctype:
        raise InvalidRequest(_XLSX_CORRUPT_DETAIL)
    return tree


def _resolve_workbook_target(target: str) -> str | None:
    cleaned = target.strip().replace("\\", "/")
    if not cleaned:
        return None
    if cleaned.startswith("/"):
        normalized = posixpath.normpath(cleaned.lstrip("/"))
    else:
        normalized = posixpath.normpath(posixpath.join("xl", cleaned))
    if normalized in ("", ".") or normalized == ".." or normalized.startswith("../"):
        return None
    return normalized


def _discover_xlsx_worksheet_paths(
    zin: zipfile.ZipFile,
    parser: etree.XMLParser,
) -> set[str]:
    """Return archive member paths for worksheet XML parts in an XLSX package."""
    zip_names = set(zin.namelist())
    discovered: set[str] = set()

    if "xl/workbook.xml" in zip_names and "xl/_rels/workbook.xml.rels" in zip_names:
        with zin.open("xl/workbook.xml", "r") as wb_fh:
            wb_root = _parse_ooxml_xml_stream(wb_fh, parser).getroot()
        with zin.open("xl/_rels/workbook.xml.rels", "r") as rels_fh:
            rels_root = _parse_ooxml_xml_stream(rels_fh, parser).getroot()

        rels_by_id: dict[str, tuple[str, str]] = {}
        for elem in rels_root.iter():
            if _xml_localname(elem.tag) != "Relationship":
                continue
            rel_id = elem.get("Id")
            rel_type = (elem.get("Type") or "").strip()
            target = (elem.get("Target") or "").strip()
            if rel_id and target:
                rels_by_id[rel_id] = (rel_type, target)

        for elem in wb_root.iter():
            if _xml_localname(elem.tag) != "sheet":
                continue
            rel_id = None
            for attr in _RELATIONSHIP_ID_ATTRS:
                rel_id = elem.get(attr)
                if rel_id:
                    break
            if not rel_id or rel_id not in rels_by_id:
                continue
            rel_type, target = rels_by_id[rel_id]
            if rel_type not in _WORKSHEET_REL_TYPES:
                continue
            resolved = _resolve_workbook_target(target)
            if resolved and resolved in zip_names:
                discovered.add(resolved)

    if discovered:
        return discovered

    return {
        name
        for name in zip_names
        if name.startswith("xl/worksheets/")
        and name.endswith(".xml")
        and "/" not in name[len("xl/worksheets/") :]
    }


def _find_direct_child(parent: etree._Element, localname: str) -> etree._Element | None:
    for child in parent:
        if _xml_localname(child.tag) == localname:
            return child
    return None


def _patch_worksheet_print_xml(
    src_stream: BinaryIO,
    dst_stream: BinaryIO,
    *,
    orientation: str,
    fit_to_page: str,
    parser: etree.XMLParser,
) -> None:
    """Patch only <sheetPr>/<pageSetUpPr> and <pageSetup> in a worksheet XML stream."""
    tree = _parse_ooxml_xml_stream(src_stream, parser)
    root = tree.getroot()
    if _xml_localname(root.tag) != "worksheet":
        raise InvalidRequest(_XLSX_CORRUPT_DETAIL)

    ns = etree.QName(root.tag).namespace

    def _q(local: str) -> str:
        return f"{{{ns}}}{local}" if ns else local

    wants_fit = fit_to_page in ("fit_columns", "fit_sheet")
    wants_orientation = orientation in ("portrait", "landscape")

    if wants_fit:
        sheet_pr = _find_direct_child(root, "sheetPr")
        if sheet_pr is None:
            sheet_pr = etree.Element(_q("sheetPr"))
            root.insert(0, sheet_pr)

        page_setup_pr = _find_direct_child(sheet_pr, "pageSetUpPr")
        if page_setup_pr is None:
            insert_idx = 0
            for idx, child in enumerate(sheet_pr):
                if _xml_localname(child.tag) in _PRE_PAGESETUPPR_TAGS:
                    insert_idx = idx + 1
            page_setup_pr = etree.Element(_q("pageSetUpPr"))
            sheet_pr.insert(insert_idx, page_setup_pr)
        page_setup_pr.set("fitToPage", "1")

    if wants_orientation or wants_fit:
        page_setup = _find_direct_child(root, "pageSetup")
        if page_setup is None:
            insert_idx = len(root)
            for idx, child in enumerate(root):
                if _xml_localname(child.tag) in _POST_PAGESETUP_TAGS:
                    insert_idx = idx
                    break
            page_setup = etree.Element(_q("pageSetup"))
            root.insert(insert_idx, page_setup)

        if wants_orientation:
            page_setup.set("orientation", orientation)
        if fit_to_page == "fit_columns":
            page_setup.set("fitToWidth", "1")
            page_setup.set("fitToHeight", "0")
        elif fit_to_page == "fit_sheet":
            page_setup.set("fitToWidth", "1")
            page_setup.set("fitToHeight", "1")

    tree.write(dst_stream, xml_declaration=True, encoding="UTF-8", standalone=True)


def _prepare_xlsx_with_layout(
    file_path: str,
    output_dir: str,
    *,
    orientation: str,
    fit_to_page: str,
) -> str:
    """Write a temporary XLSX copy with updated worksheet print settings.

    Only used when non-default orientation/scaling is requested; the default path converts the
    original upload directly. Patches only worksheet print-setup XML inside the ZIP archive
    with lxml and copies all other parts verbatim so charts, images, drawings, and pivot tables
    remain intact without deserializing cells into Python objects.
    """
    prepared_path = os.path.join(output_dir, f"prepared_{uuid.uuid4()}.xlsx")
    parser = _make_ooxml_xml_parser()
    try:
        with (
            zipfile.ZipFile(file_path, "r") as zin,
            zipfile.ZipFile(prepared_path, "w", compression=zipfile.ZIP_DEFLATED) as zout,
        ):
            worksheet_paths = _discover_xlsx_worksheet_paths(zin, parser)
            for info in zin.infolist():
                out_info = zipfile.ZipInfo(
                    filename=info.filename,
                    date_time=info.date_time,
                )
                if info.filename in worksheet_paths:
                    out_info.compress_type = zipfile.ZIP_DEFLATED
                    with zin.open(info, "r") as src_fh, zout.open(out_info, "w") as dst_fh:
                        _patch_worksheet_print_xml(
                            src_fh,
                            dst_fh,
                            orientation=orientation,
                            fit_to_page=fit_to_page,
                            parser=parser,
                        )
                elif info.is_dir():
                    out_info.compress_type = info.compress_type
                    out_info.external_attr = info.external_attr
                    zout.writestr(out_info, b"")
                else:
                    out_info.compress_type = info.compress_type
                    out_info.external_attr = info.external_attr
                    out_info.comment = info.comment
                    out_info.extra = info.extra
                    with zin.open(info, "r") as src_fh, zout.open(out_info, "w") as dst_fh:
                        shutil.copyfileobj(src_fh, dst_fh, length=64 * 1024)
        return prepared_path
    except DomainError:
        cleanup_paths(prepared_path)
        raise
    except Exception as e:
        cleanup_paths(prepared_path)
        logger.error("XLSX layout preprocessing failed: %s", e)
        raise InvalidRequest(_XLSX_CORRUPT_DETAIL) from e


def xlsx_to_pdf_task(
    file_path: str,
    original_filename: str | None = None,
    orientation: str = "auto",
    fit_to_page: str = "none",
) -> FileArtifact:
    """Convert an XLSX workbook to PDF via headless LibreOffice Calc and return a FileArtifact."""
    if orientation == "auto" and fit_to_page == "none":
        converter = convert_office_to_pdf
    else:

        def converter(resolved_path: str, output_dir: str, **kwargs: str) -> str:
            prepared_path = _prepare_xlsx_with_layout(
                resolved_path,
                output_dir,
                orientation=orientation,
                fit_to_page=fit_to_page,
            )
            try:
                return convert_office_to_pdf(prepared_path, output_dir, **kwargs)
            finally:
                cleanup_paths(prepared_path)

    return run_office_to_pdf_task(
        file_path,
        original_filename=original_filename,
        format_label="XLSX",
        document_label="spreadsheet",
        converter=converter,
    )


def pptx_to_pdf_task(file_path: str, original_filename: str | None = None) -> FileArtifact:
    """Convert a PPTX to PDF and return a FileArtifact."""
    return run_office_to_pdf_task(
        file_path,
        original_filename=original_filename,
        format_label="PPTX",
        converter=_convert_docx_or_pptx_to_pdf,
    )


def pptx_to_images_task(
    file_path: str,
    img_format: str,
    dpi: int,
    original_filename: str | None = None,
    pages: str = "all",
    quality: int = 85,
) -> FileArtifact:
    """Convert PPTX to PDF first, rasterize slides, return single image or ZIP FileArtifact."""
    return _office_to_images_task(
        file_path,
        img_format,
        dpi,
        original_filename=original_filename,
        pages=pages,
        quality=quality,
        budget_unit="slides",
        single_prefix="slide",
        archive_prefix="slides",
        entry_prefix="slide",
        start_log=(
            f"Starting PPTX to images task for {file_path}. Format: {img_format}, "
            f"Pages: {pages}, Quality: {quality}"
        ),
        failure_label="PPTX to images",
    )


def merge_pptx_task(file_paths: list[str], original_filename: str | None = None) -> FileArtifact:
    """Combine PowerPoint files into one deck and return a FileArtifact."""
    logger.info(f"Starting PPTX merge task for files: {file_paths}")

    import copy

    from pptx import Presentation

    resolved_paths = resolve_paths(file_paths)

    output_filename = f"merged_{uuid.uuid4()}.pptx"
    tmp_dir = ensure_tmp_dir()
    output_path = os.path.join(tmp_dir, output_filename)
    keep_output = False

    try:
        valid_paths = [fp for fp in resolved_paths if os.path.exists(fp)]
        if not valid_paths:
            raise Exception("No valid PowerPoint files found to merge.")

        prs1 = Presentation(valid_paths[0])

        for fp in valid_paths[1:]:
            prs2 = Presentation(fp)

            for slide in prs2.slides:
                blank_layout = prs1.slide_layouts[6]
                new_slide = prs1.slides.add_slide(blank_layout)

                for shape in slide.shapes:
                    shape_el = copy.deepcopy(shape.element)
                    new_slide.shapes._spTree.append(shape_el)

        prs1.save(output_path)

        download_name = output_name("merged", original_filename, extension=".pptx")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
        )
    except DomainError:
        raise
    except Exception as e:
        logger.error(f"PPTX merge task failed: {e}")
        raise InvalidRequest(
            "One of these presentations could not be opened. It may be corrupt."
        ) from e
    finally:
        cleanup_paths(*resolved_paths)
        if not keep_output:
            cleanup_paths(output_path)
