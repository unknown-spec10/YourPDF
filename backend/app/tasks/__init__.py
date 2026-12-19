"""Synchronous processing functions (no queue).

Re-exports every public function so ``from app.tasks import X`` keeps working
for routers and tests.
"""

from __future__ import annotations

from importlib import import_module

# Import on first use. A worker that only needs one task must not pay for the rest: before this
# was lazy, `import app.tasks.pdf.markdown.engine` executed this package's __init__, which loaded
# every PDF task — including pdf2docx and OpenCV (~1 s and ~100 MB per worker start).
_LAZY = {
    "add_page_numbers_task": "app.tasks.pdf",
    "apply_bookmarks_task": "app.tasks.pdf",
    "apply_metadata_task": "app.tasks.pdf",
    "apply_pdf_edits_task": "app.tasks.pdf",
    "apply_redaction_task": "app.tasks.pdf",
    "compare_text_task": "app.tasks.pdf",
    "compare_visual_task": "app.tasks.pdf",
    "compress_image_task": "app.tasks.image_tasks",
    "compress_pdf_task": "app.tasks.pdf",
    "convert_image_task": "app.tasks.image_tasks",
    "create_page_number_pdf": "app.tasks.pdf",
    "create_watermark_pdf": "app.tasks.pdf",
    "crop_image_task": "app.tasks.image_tasks",
    "crop_pdf_task": "app.tasks.pdf",
    "detect_pii_task": "app.tasks.pdf",
    "docx_to_images_task": "app.tasks.office_tasks",
    "docx_to_pdf_task": "app.tasks.pdf",
    "extract_pdf_images_task": "app.tasks.pdf",
    "extract_text_task": "app.tasks.pdf",
    "flatten_pdf_task": "app.tasks.pdf",
    "html_to_pdf_task": "app.tasks.pdf",
    "images_to_pdf_task": "app.tasks.pdf",
    "inspect_bookmarks_task": "app.tasks.pdf",
    "inspect_forms_task": "app.tasks.pdf",
    "inspect_image_metadata_task": "app.tasks.image_metadata",
    "inspect_metadata_task": "app.tasks.pdf",
    "markdown_to_pdf_task": "app.tasks.pdf",
    "merge_docx_task": "app.tasks.office_tasks",
    "merge_pdfs_task": "app.tasks.pdf",
    "MAX_SIGN_ASSETS": "app.tasks.pdf.annotate",
    "merge_pptx_task": "app.tasks.office_tasks",
    "nup_pdf_task": "app.tasks.pdf",
    "ocr_pdf_task": "app.tasks.pdf",
    "preprocess_ocr_task": "app.tasks.pdf",
    "organize_pdf_task": "app.tasks.pdf",
    "pdf_to_docx_task": "app.tasks.pdf",
    "pdf_to_images_task": "app.tasks.pdf",
    "pdf_to_markdown_task": "app.tasks.pdf",
    "pdf_to_pptx_task": "app.tasks.pdf",
    "pdf_to_xlsx_task": "app.tasks.pdf",
    "pptx_to_images_task": "app.tasks.office_tasks",
    "pptx_to_pdf_task": "app.tasks.office_tasks",
    "preview_image_task": "app.tasks.image_tasks",
    "repair_pdf_task": "app.tasks.pdf",
    "resize_image_task": "app.tasks.image_tasks",
    "resize_pdf_task": "app.tasks.pdf",
    "resolve_background_color": "app.tasks.image_tasks",
    "resolve_image_watermark_color": "app.tasks.image_tasks",
    "resolve_watermark_color": "app.tasks.pdf",
    "rotate_image_task": "app.tasks.image_tasks",
    "rotate_pdf_task": "app.tasks.pdf",
    "scrub_image_metadata_task": "app.tasks.image_metadata",
    "sign_pdf_task": "app.tasks.pdf",
    "split_pdf_task": "app.tasks.pdf",
    "validate_crop_bounds": "app.tasks.pdf",
    "validate_image_watermark_font": "app.tasks.image_tasks",
    "validate_rotate_options": "app.tasks.image_tasks",
    "validate_nup_options": "app.tasks.pdf",
    "validate_page_number_options": "app.tasks.pdf",
    "validate_resize_options": "app.tasks.pdf",
    "validate_sign_placements": "app.tasks.pdf.annotate",
    "validate_watermark_font": "app.tasks.pdf",
    "watermark_image_task": "app.tasks.image_tasks",
    "watermark_pdf_task": "app.tasks.pdf",
    "workflow_task": "app.tasks.pdf",
    "xlsx_to_pdf_task": "app.tasks.office_tasks",
}

__all__ = [
    "add_page_numbers_task",
    "apply_bookmarks_task",
    "apply_metadata_task",
    "apply_pdf_edits_task",
    "apply_redaction_task",
    "compare_text_task",
    "compare_visual_task",
    "compress_image_task",
    "compress_pdf_task",
    "convert_image_task",
    "create_page_number_pdf",
    "create_watermark_pdf",
    "crop_image_task",
    "crop_pdf_task",
    "detect_pii_task",
    "docx_to_images_task",
    "docx_to_pdf_task",
    "extract_pdf_images_task",
    "extract_text_task",
    "flatten_pdf_task",
    "html_to_pdf_task",
    "images_to_pdf_task",
    "inspect_bookmarks_task",
    "inspect_forms_task",
    "inspect_image_metadata_task",
    "inspect_metadata_task",
    "markdown_to_pdf_task",
    "merge_docx_task",
    "merge_pdfs_task",
    "MAX_SIGN_ASSETS",
    "merge_pptx_task",
    "nup_pdf_task",
    "ocr_pdf_task",
    "preprocess_ocr_task",
    "organize_pdf_task",
    "pdf_to_docx_task",
    "pdf_to_images_task",
    "pdf_to_markdown_task",
    "pdf_to_pptx_task",
    "pdf_to_xlsx_task",
    "pptx_to_images_task",
    "pptx_to_pdf_task",
    "preview_image_task",
    "repair_pdf_task",
    "resize_image_task",
    "resize_pdf_task",
    "resolve_background_color",
    "resolve_image_watermark_color",
    "resolve_watermark_color",
    "rotate_image_task",
    "rotate_pdf_task",
    "scrub_image_metadata_task",
    "sign_pdf_task",
    "split_pdf_task",
    "validate_crop_bounds",
    "validate_image_watermark_font",
    "validate_page_number_options",
    "validate_rotate_options",
    "validate_nup_options",
    "validate_resize_options",
    "validate_sign_placements",
    "validate_watermark_font",
    "watermark_image_task",
    "watermark_pdf_task",
    "workflow_task",
    "xlsx_to_pdf_task",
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
