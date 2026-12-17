"""Office + generic conversion route handlers (synchronous)."""

from fastapi import APIRouter, File, Form, HTTPException, UploadFile

from app.http_io import file_response
from app.limits import MAX_OFFICE_MERGE_FILES, validate_total_size
from app.tasks import (
    docx_to_images_task,
    merge_docx_task,
    merge_pptx_task,
    pptx_to_images_task,
    pptx_to_pdf_task,
    xlsx_to_pdf_task,
)
from app.uploads import save_multi_upload, save_upload_file
from app.validation import (
    validate_choice,
    validate_extension,
    validate_file_size,
    validate_image_output_options,
    validate_office_batch,
    validate_office_content,
)

ALLOWED_XLSX_ORIENTATIONS = ("auto", "portrait", "landscape")
ALLOWED_XLSX_FIT_MODES = ("none", "fit_columns", "fit_sheet")

router = APIRouter()


def _validate_single_office_upload(file: UploadFile, extension: str, format_label: str) -> None:
    validate_file_size(file)
    validate_extension(file.filename, (extension,), f"Only {format_label} files are supported.")


def _validate_merge_counts_and_sizes(files: list, label: str) -> None:
    if len(files) < 2:
        raise HTTPException(
            status_code=400, detail=f"At least 2 {label} files are required to merge."
        )
    if len(files) > MAX_OFFICE_MERGE_FILES:
        raise HTTPException(
            status_code=400,
            detail=f"At most {MAX_OFFICE_MERGE_FILES} {label} files can be merged at once.",
        )
    for file in files:
        validate_file_size(file)


def _validate_merge_extensions(files: list, extension: str, format_label: str) -> None:
    for file in files:
        validate_extension(
            file.filename,
            (extension,),
            f"File {file.filename} is not a valid {format_label} document.",
        )


@router.post("/office/merge-docx")
def merge_docx(files: list[UploadFile] = File(...)):
    _validate_merge_counts_and_sizes(files, "Word")
    validate_total_size(files)
    _validate_merge_extensions(files, ".docx", "DOCX")
    validate_office_batch(files, "docx")

    saved_paths = save_multi_upload(files, ".docx")

    return file_response(merge_docx_task(saved_paths, original_filename=files[0].filename))


@router.post("/office/docx-to-images")
def docx_to_images(
    file: UploadFile = File(...),
    format: str = Form("png"),
    dpi: int = Form(150),
    pages: str = Form("all"),
    quality: int = Form(85),
):
    _validate_single_office_upload(file, ".docx", "DOCX")
    validate_office_content(file, "docx")
    fmt_norm = validate_image_output_options(format, quality, dpi=dpi)

    relative_path = save_upload_file(file, ".docx")

    return file_response(
        docx_to_images_task(
            relative_path,
            fmt_norm,
            dpi,
            original_filename=file.filename,
            pages=pages,
            quality=quality,
        )
    )


@router.post("/office/xlsx-to-pdf")
def xlsx_to_pdf(
    file: UploadFile = File(...),
    orientation: str = Form("auto"),
    fit_to_page: str = Form("none"),
):
    _validate_single_office_upload(file, ".xlsx", "XLSX")
    validate_office_content(file, "xlsx")

    orientation_norm = orientation.strip().lower()
    fit_norm = fit_to_page.strip().lower()
    validate_choice(
        orientation_norm,
        ALLOWED_XLSX_ORIENTATIONS,
        "Invalid orientation. Choose auto, portrait, or landscape.",
    )
    validate_choice(
        fit_norm,
        ALLOWED_XLSX_FIT_MODES,
        "Invalid fit_to_page option. Choose none, fit_columns, or fit_sheet.",
    )

    relative_path = save_upload_file(file, ".xlsx")

    return file_response(
        xlsx_to_pdf_task(
            relative_path,
            original_filename=file.filename,
            orientation=orientation_norm,
            fit_to_page=fit_norm,
        )
    )


@router.post("/office/pptx-to-pdf")
def pptx_to_pdf(file: UploadFile = File(...)):
    _validate_single_office_upload(file, ".pptx", "PPTX")
    validate_office_content(file, "pptx")

    relative_path = save_upload_file(file, ".pptx")

    return file_response(pptx_to_pdf_task(relative_path, original_filename=file.filename))


@router.post("/office/pptx-to-images")
def pptx_to_images(
    file: UploadFile = File(...),
    format: str = Form("png"),
    dpi: int = Form(150),
    pages: str = Form("all"),
    quality: int = Form(85),
):
    _validate_single_office_upload(file, ".pptx", "PPTX")
    validate_office_content(file, "pptx")
    fmt_norm = validate_image_output_options(format, quality, dpi=dpi)

    relative_path = save_upload_file(file, ".pptx")

    return file_response(
        pptx_to_images_task(
            relative_path,
            fmt_norm,
            dpi,
            original_filename=file.filename,
            pages=pages,
            quality=quality,
        )
    )


@router.post("/office/merge-pptx")
def merge_pptx(files: list[UploadFile] = File(...)):
    _validate_merge_counts_and_sizes(files, "PowerPoint")
    validate_total_size(files)
    _validate_merge_extensions(files, ".pptx", "PPTX")
    validate_office_batch(files, "pptx")

    saved_paths = save_multi_upload(files, ".pptx")

    return file_response(merge_pptx_task(saved_paths, original_filename=files[0].filename))
