"""PDF tasks, split by the concern each one owns.

``pdf_tasks.py`` used to be one 1570-line module; it is now eight small ones. The public names
are re-exported here, so ``from app.tasks.pdf import compress_pdf_task`` is the stable import
surface and callers never need to know which module a task lives in.

Layout:

- ``pages_spec`` — page/selection parsing (merge plans, ``"1-3, 5"``, ``"3-"``)
- ``compress``   — Ghostscript compression and binary resolution
- ``merge_split`` — merge and split
- ``rasterise``  — PDF→images, images→PDF (the render budget lives here)
- ``text``       — text extraction, PDF→Word (with auto-OCR), Word→PDF
- ``annotate``   — watermark, page numbers, signatures
- ``transform``  — rotate, organise
- ``ocr``        — ocrmypdf wrapper and error translation
"""

from __future__ import annotations

from importlib import import_module

# Import on first use. A worker that only needs one task must not pay for the rest: before this
# was lazy, `import app.tasks.pdf.markdown.engine` executed this package's __init__, which loaded
# every PDF task — including pdf2docx and OpenCV (~1 s and ~100 MB per worker start).
_LAZY = {
    "BookmarkApplyResult": "app.tasks.pdf.bookmarks",
    "BookmarkInspectResult": "app.tasks.pdf.bookmarks",
    "CompareTextResult": "app.tasks.pdf.compare",
    "CompareVisualResult": "app.tasks.pdf.compare",
    "EditPdfResult": "app.tasks.pdf.edit",
    "ExtractPdfImagesResult": "app.tasks.pdf.extract_images",
    "InspectFormsResult": "app.tasks.pdf.edit",
    "MetadataApplyResult": "app.tasks.pdf.metadata",
    "MetadataInspectResult": "app.tasks.pdf.metadata",
    "FlattenResult": "app.tasks.pdf.flatten",
    "PdfToDocxResult": "app.tasks.pdf.text",
    "PdfToMarkdownResult": "app.tasks.pdf.markdown",
    "PdfToPptxResult": "app.tasks.pdf.presentation",
    "PdfToXlsxResult": "app.tasks.pdf.spreadsheet",
    "PiiDetectionResult": "app.tasks.pdf.redact",
    "PreprocessedOcrResult": "app.tasks.pdf.ocr",
    "RedactionResult": "app.tasks.pdf.redact",
    "RepairResult": "app.tasks.pdf.repair",
    "WATERMARK_FONTS": "app.tasks.pdf.annotate",
    "WebToPdfResult": "app.tasks.pdf.web_to_pdf",
    "WorkflowResult": "app.tasks.pdf.workflow",
    "_docx_has_text": "app.tasks.pdf.text",
    "_parse_merge_pages_spec": "app.tasks.pdf.pages_spec",
    "_parse_merge_plan": "app.tasks.pdf.pages_spec",
    "_parse_watermark_pages": "app.tasks.pdf.pages_spec",
    "_pdf_text_layout": "app.tasks.pdf.text",
    "_run_ocrmypdf": "app.tasks.pdf.ocr",
    "add_page_numbers_task": "app.tasks.pdf.annotate",
    "apply_bookmarks_task": "app.tasks.pdf.bookmarks",
    "apply_metadata_task": "app.tasks.pdf.metadata",
    "apply_pdf_edits_task": "app.tasks.pdf.edit",
    "apply_redaction_task": "app.tasks.pdf.redact",
    "compare_text_task": "app.tasks.pdf.compare",
    "compare_visual_task": "app.tasks.pdf.compare",
    "compress_pdf_task": "app.tasks.pdf.compress",
    "create_page_number_pdf": "app.tasks.pdf.annotate",
    "create_watermark_pdf": "app.tasks.pdf.annotate",
    "crop_pdf_task": "app.tasks.pdf.transform",
    "detect_pii_task": "app.tasks.pdf.redact",
    "docx_to_pdf_task": "app.tasks.pdf.text",
    "extract_pdf_images_task": "app.tasks.pdf.extract_images",
    "extract_text_task": "app.tasks.pdf.text",
    "flatten_pdf_task": "app.tasks.pdf.flatten",
    "html_to_pdf_task": "app.tasks.pdf.web_to_pdf",
    "images_to_pdf_task": "app.tasks.pdf.rasterise",
    "inspect_bookmarks_task": "app.tasks.pdf.bookmarks",
    "inspect_forms_task": "app.tasks.pdf.edit",
    "inspect_metadata_task": "app.tasks.pdf.metadata",
    "markdown_to_pdf_task": "app.tasks.pdf.web_to_pdf",
    "merge_pdfs_task": "app.tasks.pdf.merge_split",
    "nup_pdf_task": "app.tasks.pdf.nup",
    "ocr_pdf_task": "app.tasks.pdf.ocr",
    "preprocess_ocr_task": "app.tasks.pdf.ocr",
    "organize_pdf_task": "app.tasks.pdf.transform",
    "page_is_scanned": "app.tasks.pdf.text",
    "pdf_to_docx_task": "app.tasks.pdf.text",
    "pdf_to_images_task": "app.tasks.pdf.rasterise",
    "pdf_to_markdown_task": "app.tasks.pdf.markdown",
    "repair_pdf_task": "app.tasks.pdf.repair",
    "resize_pdf_task": "app.tasks.pdf.resize",
    "pdf_to_pptx_task": "app.tasks.pdf.presentation",
    "pdf_to_xlsx_task": "app.tasks.pdf.spreadsheet",
    "resolve_watermark_color": "app.tasks.pdf.annotate_spec",
    "rotate_pdf_task": "app.tasks.pdf.transform",
    "sign_pdf_task": "app.tasks.pdf.annotate",
    "split_pdf_task": "app.tasks.pdf.merge_split",
    "validate_crop_bounds": "app.tasks.pdf.transform",
    "validate_nup_options": "app.tasks.pdf.nup",
    "validate_page_number_options": "app.tasks.pdf.annotate",
    "validate_resize_options": "app.tasks.pdf.resize",
    "validate_watermark_font": "app.tasks.pdf.annotate",
    "watermark_pdf_task": "app.tasks.pdf.annotate",
    "workflow_task": "app.tasks.pdf.workflow",
}

__all__ = [
    "BookmarkApplyResult",
    "BookmarkInspectResult",
    "CompareTextResult",
    "CompareVisualResult",
    "EditPdfResult",
    "ExtractPdfImagesResult",
    "InspectFormsResult",
    "MetadataApplyResult",
    "MetadataInspectResult",
    "FlattenResult",
    "PdfToDocxResult",
    "PdfToMarkdownResult",
    "PdfToPptxResult",
    "PdfToXlsxResult",
    "PiiDetectionResult",
    "PreprocessedOcrResult",
    "RedactionResult",
    "RepairResult",
    "WATERMARK_FONTS",
    "WebToPdfResult",
    "WorkflowResult",
    "_docx_has_text",
    "_parse_merge_pages_spec",
    "_parse_merge_plan",
    "_parse_watermark_pages",
    "_pdf_text_layout",
    "_run_ocrmypdf",
    "add_page_numbers_task",
    "apply_bookmarks_task",
    "apply_metadata_task",
    "apply_pdf_edits_task",
    "apply_redaction_task",
    "compare_text_task",
    "compare_visual_task",
    "compress_pdf_task",
    "create_page_number_pdf",
    "create_watermark_pdf",
    "crop_pdf_task",
    "detect_pii_task",
    "docx_to_pdf_task",
    "extract_pdf_images_task",
    "extract_text_task",
    "flatten_pdf_task",
    "html_to_pdf_task",
    "images_to_pdf_task",
    "inspect_bookmarks_task",
    "inspect_forms_task",
    "inspect_metadata_task",
    "markdown_to_pdf_task",
    "merge_pdfs_task",
    "nup_pdf_task",
    "ocr_pdf_task",
    "preprocess_ocr_task",
    "organize_pdf_task",
    "page_is_scanned",
    "pdf_to_docx_task",
    "pdf_to_images_task",
    "pdf_to_markdown_task",
    "repair_pdf_task",
    "resize_pdf_task",
    "pdf_to_pptx_task",
    "pdf_to_xlsx_task",
    "resolve_watermark_color",
    "rotate_pdf_task",
    "sign_pdf_task",
    "split_pdf_task",
    "validate_crop_bounds",
    "validate_nup_options",
    "validate_page_number_options",
    "validate_resize_options",
    "validate_watermark_font",
    "watermark_pdf_task",
    "workflow_task",
]


def __getattr__(name: str):
    try:
        module_path = _LAZY[name]
    except KeyError:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}") from None
    value = getattr(import_module(module_path), name)
    globals()[name] = value
    return value


def __dir__():
    return sorted(set(globals()) | set(__all__))
