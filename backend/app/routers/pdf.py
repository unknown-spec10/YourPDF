"""PDF route handlers (synchronous in-request processing)."""

import json
import logging

from fastapi import APIRouter, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse

from app import notices, rate_limit
from app.errors import DomainError, InvalidRequest
from app.http_io import file_response
from app.limits import (
    TARGET_KB_MAX,
    TARGET_KB_MIN,
    WEB_CONTENT_MAX_LINE_CHARS,
    WEB_CONTENT_MAX_MB,
    UploadTooLarge,
    validate_total_size,
)
from app.pdf_security import (
    PdfAlreadyEncryptedError,
    permissions_flag_restricts,
    protect_pdf_bytes_with_signature_status,
    unlock_pdf_bytes,
    validate_permissions_flag,
)
from app.pdf_signatures import signature_headers_for
from app.tasks import (
    MAX_SIGN_ASSETS,
    add_page_numbers_task,
    apply_bookmarks_task,
    apply_metadata_task,
    apply_pdf_edits_task,
    apply_redaction_task,
    compare_text_task,
    compare_visual_task,
    compress_pdf_task,
    crop_pdf_task,
    detect_pii_task,
    docx_to_pdf_task,
    extract_pdf_images_task,
    extract_text_task,
    flatten_pdf_task,
    html_to_pdf_task,
    images_to_pdf_task,
    inspect_bookmarks_task,
    inspect_forms_task,
    inspect_metadata_task,
    markdown_to_pdf_task,
    merge_pdfs_task,
    nup_pdf_task,
    ocr_pdf_task,
    organize_pdf_task,
    pdf_to_docx_task,
    pdf_to_images_task,
    pdf_to_markdown_task,
    pdf_to_pptx_task,
    pdf_to_xlsx_task,
    preprocess_ocr_task,
    repair_pdf_task,
    resize_pdf_task,
    resolve_watermark_color,
    rotate_pdf_task,
    sign_pdf_task,
    split_pdf_task,
    validate_crop_bounds,
    validate_nup_options,
    validate_page_number_options,
    validate_resize_options,
    validate_sign_placements,
    validate_watermark_font,
    watermark_pdf_task,
    workflow_task,
)
from app.tasks.common import FileArtifact, cleanup_paths, output_filename, resolve_path
from app.tasks.pdf.bookmarks.spec import parse_bookmarks_payload
from app.tasks.pdf.edit.spec import MAX_EDIT_ASSETS, parse_annotations, parse_form_updates
from app.tasks.pdf.enhance_scan.spec import parse_bool, parse_options
from app.tasks.pdf.inline_ocr import InlineOcrResultBase, validate_doc_ocr_options
from app.tasks.pdf.markdown.warnings import details_for, notice_for
from app.tasks.pdf.metadata.spec import parse_metadata_request
from app.tasks.pdf.ocr_languages import (
    list_ocr_languages_payload,
    validate_ocr_language,
    validate_ocr_mode,
    validate_ocr_output_format,
    validate_ocr_preprocess_mode,
)
from app.tasks.pdf.redact.pii import parse_hex_color
from app.tasks.pdf.redact.spec import parse_categories, parse_redactions
from app.tasks.pdf.web_to_pdf import presets as web_presets
from app.tasks.pdf.workflow_spec import (
    MAX_STEPS,
    validate_files_for_steps as validate_workflow_files,
    validate_steps as validate_workflow_steps,
)
from app.tasks.watermark_spec import WATERMARK_POSITIONS
from app.uploads import save_multi_upload, save_upload_file, save_uploaded_image
from app.validation import (
    validate_choice,
    validate_extension,
    validate_file_size,
    validate_image_content,
    validate_image_output_options,
    validate_office_content,
    validate_opacity,
    validate_pdf_pair,
    validate_pdf_upload,
)

logger = logging.getLogger(__name__)

router = APIRouter()


def _artifact_sig_headers(artifact: object) -> dict[str, str]:
    metadata = getattr(artifact, "metadata", None)
    if isinstance(metadata, dict):
        return signature_headers_for(bool(metadata.get("signatures_invalidated")))
    return {}


@router.post("/flatten")
def flatten_pdf(
    file: UploadFile = File(...),
    flatten_forms: bool = Form(True),
    flatten_annotations: bool = Form(True),
):
    if not flatten_forms and not flatten_annotations:
        raise InvalidRequest("Select at least one option to flatten (form fields or annotations).")

    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = flatten_pdf_task(
        relative_path,
        flatten_forms=flatten_forms,
        flatten_annotations=flatten_annotations,
        original_filename=file.filename,
    )
    headers = signature_headers_for(result.signatures_invalidated)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/nup")
def nup_pdf(
    file: UploadFile = File(...),
    pages_per_sheet: int = Form(4),
    paper_size: str = Form("a4"),
    orientation: str = Form("auto"),
    order: str = Form("ltr"),
    margin: float = Form(18.0),
    spacing: float = Form(12.0),
    border: bool = Form(False),
    border_color: str = Form("gray"),
    pages: str = Form("all"),
):
    validate_pdf_upload(file)
    opts = validate_nup_options(
        pages_per_sheet=pages_per_sheet,
        paper_size=paper_size,
        orientation=orientation,
        order=order,
        margin=margin,
        spacing=spacing,
        border=border,
        border_color=border_color,
        pages=pages,
    )

    relative_path = save_upload_file(file, ".pdf")
    artifact = nup_pdf_task(
        relative_path,
        pages_per_sheet=opts.pages_per_sheet,
        paper_size=opts.paper_size,
        orientation=opts.orientation,
        order=opts.order,
        margin=opts.margin,
        spacing=opts.spacing,
        border=opts.border,
        border_color=opts.border_color,
        pages=opts.pages,
        original_filename=file.filename,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/resize-pdf")
def resize_pdf(
    file: UploadFile = File(...),
    paper_size: str = Form("a4"),
    width: float | None = Form(None),
    height: float | None = Form(None),
    unit: str = Form("mm"),
    orientation: str = Form("auto"),
    scale_mode: str = Form("fit"),
    margin: float = Form(0.0),
    pages: str = Form("all"),
):
    validate_pdf_upload(file)
    opts = validate_resize_options(
        paper_size=paper_size,
        width=width,
        height=height,
        unit=unit,
        orientation=orientation,
        scale_mode=scale_mode,
        margin=margin,
        pages=pages,
    )

    relative_path = save_upload_file(file, ".pdf")
    artifact = resize_pdf_task(
        relative_path,
        paper_size=opts.paper_size,
        width=opts.width,
        height=opts.height,
        unit=opts.unit,
        orientation=opts.orientation,
        scale_mode=opts.scale_mode,
        margin=opts.margin,
        pages=opts.pages,
        original_filename=file.filename,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/edit/inspect-forms")
def edit_inspect_forms(file: UploadFile = File(...)):
    validate_pdf_upload(file)
    relative_path = save_upload_file(file, ".pdf")
    result = inspect_forms_task(relative_path)
    return JSONResponse(
        content={
            "page_count": result.page_count,
            "fields": result.fields,
            "has_signatures": result.has_signatures,
        }
    )


@router.post("/edit/apply")
def edit_apply(
    file: UploadFile = File(...),
    assets: list[UploadFile] | None = File(None),
    annotations: str = Form("[]"),
    form_updates: str = Form("[]"),
    flatten_output: bool = Form(False),
):
    validate_pdf_upload(file)
    asset_files = list(assets or [])
    if len(asset_files) > MAX_EDIT_ASSETS:
        raise InvalidRequest(
            f"Too many image assets ({len(asset_files)}). Maximum is {MAX_EDIT_ASSETS}."
        )

    for asset in asset_files:
        validate_file_size(asset, 5)
        validate_extension(
            asset.filename or "",
            (".png", ".jpg", ".jpeg"),
            "Only PNG, JPG, and JPEG images are supported.",
        )
        validate_image_content(asset)

    # Enforce the 30 MB aggregate limit across the PDF and every uploaded image asset.
    validate_total_size([file, *asset_files])

    parsed_annotations = parse_annotations(annotations, asset_count=len(asset_files))
    parsed_form_updates = parse_form_updates(form_updates)
    if not parsed_annotations and not parsed_form_updates and not flatten_output:
        raise InvalidRequest("Add at least one annotation or form field update before applying.")

    relative_path = save_upload_file(file, ".pdf")
    saved_asset_paths: list[str] = []
    try:
        for asset in asset_files:
            _, asset_rel = save_uploaded_image(asset, "edit")
            saved_asset_paths.append(asset_rel)
    except Exception:
        cleanup_paths(
            resolve_path(relative_path),
            *[resolve_path(p) for p in saved_asset_paths],
        )
        raise

    result = apply_pdf_edits_task(
        relative_path,
        annotations=parsed_annotations,
        form_updates=parsed_form_updates,
        asset_paths=saved_asset_paths,
        flatten_output=flatten_output,
        original_filename=file.filename,
    )
    headers = signature_headers_for(result.signatures_invalidated)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/redact/detect-pii")
def redact_detect_pii(
    file: UploadFile = File(...),
    categories: str = Form("[]"),
    custom_terms: str = Form("[]"),
    whole_word: bool = Form(False),
    case_sensitive: bool = Form(False),
    use_regex: bool = Form(False),
):
    categories, custom_terms = parse_categories(
        categories,
        custom_terms,
        whole_word=whole_word,
        case_sensitive=case_sensitive,
        use_regex=use_regex,
    )
    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = detect_pii_task(
        relative_path,
        categories=categories,
        custom_terms=custom_terms,
        whole_word=whole_word,
        case_sensitive=case_sensitive,
        use_regex=use_regex,
    )
    headers = {}
    if result.timed_out:
        headers = notices.headers(notices.PII_SCAN_TIMED_OUT)
    elif result.truncated:
        headers = notices.headers(notices.PII_TRUNCATED)
    return JSONResponse(
        content={
            "page_count": result.page_count,
            "scanned_pages": result.scanned_pages,
            "matches": result.matches,
            "truncated": result.truncated,
            "timed_out": result.timed_out,
        },
        headers=headers,
    )


@router.post("/redact/apply")
def redact_apply(
    file: UploadFile = File(...),
    redactions: str = Form(...),
    strip_metadata: bool = Form(True),
    fill_color: str = Form("#000000"),
):
    parsed_redactions = parse_redactions(redactions)
    try:
        parse_hex_color(fill_color)
    except ValueError as exc:
        raise InvalidRequest(str(exc)) from exc

    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = apply_redaction_task(
        relative_path,
        redactions=parsed_redactions,
        strip_metadata=strip_metadata,
        fill_color=fill_color,
        original_filename=file.filename,
    )
    headers = signature_headers_for(result.signatures_invalidated)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/metadata/inspect")
def metadata_inspect(file: UploadFile = File(...)):
    validate_pdf_upload(file)
    relative_path = save_upload_file(file, ".pdf")
    result = inspect_metadata_task(relative_path)
    return JSONResponse(
        content={
            "num_pages": result.num_pages,
            "pdf_version": result.pdf_version,
            "title": result.title,
            "author": result.author,
            "subject": result.subject,
            "keywords": result.keywords,
            "creator": result.creator,
            "producer": result.producer,
            "creation_date": result.creation_date,
            "mod_date": result.mod_date,
            "custom": result.custom,
            "has_xmp": result.has_xmp,
            "javascript": result.javascript,
            "embedded_files": result.embedded_files,
            "thumbnails": result.thumbnails,
            "has_signatures": result.has_signatures,
        }
    )


@router.post("/metadata/apply")
def metadata_apply(
    file: UploadFile = File(...),
    mode: str = Form("edit"),
    standard_fields: str = Form("{}"),
    custom_fields: str = Form("{}"),
    clear_xmp: bool = Form(False),
):
    spec = parse_metadata_request(
        mode=mode,
        standard_fields=standard_fields,
        custom_fields=custom_fields,
        clear_xmp=clear_xmp,
    )
    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = apply_metadata_task(
        relative_path,
        mode=spec.mode,
        standard_fields=spec.standard_fields,
        custom_fields=spec.custom_fields,
        clear_xmp=spec.clear_xmp,
        original_filename=file.filename,
    )
    headers = signature_headers_for(result.signatures_invalidated)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/bookmarks/inspect")
def bookmarks_inspect(file: UploadFile = File(...)):
    validate_pdf_upload(file)
    relative_path = save_upload_file(file, ".pdf")
    result = inspect_bookmarks_task(relative_path)
    return JSONResponse(
        content={
            "num_pages": result.num_pages,
            "has_signatures": result.has_signatures,
            "bookmarks": result.bookmarks,
            "detected_headings": result.detected_headings,
        }
    )


@router.post("/bookmarks/apply")
def bookmarks_apply(
    file: UploadFile = File(...),
    bookmarks: str = Form(...),
):
    parsed_bookmarks = parse_bookmarks_payload(bookmarks)
    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = apply_bookmarks_task(
        relative_path,
        bookmarks=parsed_bookmarks,
        original_filename=file.filename,
    )
    headers = signature_headers_for(result.signatures_invalidated)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/compare/text")
def compare_text(
    file_a: UploadFile = File(...),
    file_b: UploadFile = File(...),
    page_offset: int = Form(0),
    page_limit: int = Form(50),
):
    validate_pdf_pair(file_a, file_b)

    if page_offset < 0:
        raise InvalidRequest("page_offset must be 0 or greater.")
    if not (1 <= page_limit <= 50):
        raise InvalidRequest("page_limit must be between 1 and 50.")

    saved_paths = save_multi_upload([file_a, file_b], ".pdf", prefix="compare")
    result = compare_text_task(
        saved_paths[0],
        saved_paths[1],
        page_offset=page_offset,
        page_limit=page_limit,
    )

    headers = {}
    if result.timed_out:
        headers = notices.headers(notices.COMPARE_TIMED_OUT)
    elif result.body.get("truncated"):
        headers = notices.headers(notices.COMPARE_TRUNCATED)

    return JSONResponse(content=result.body, headers=headers)


@router.post("/compare/visual")
def compare_visual(
    file_a: UploadFile = File(...),
    file_b: UploadFile = File(...),
    page_a: int = Form(...),
    page_b: int = Form(...),
):
    validate_pdf_pair(file_a, file_b)

    if page_a < 0 or page_b < 0:
        raise InvalidRequest("Page numbers must be 0 or greater.")

    saved_paths = save_multi_upload([file_a, file_b], ".pdf", prefix="compare")
    result = compare_visual_task(
        saved_paths[0],
        saved_paths[1],
        page_a=page_a,
        page_b=page_b,
        original_filename=file_a.filename,
    )
    # `X-Changed-Percent` is exposed globally by `main.py`'s CORS config; a per-response copy
    # was a no-op that implied the global list was not authoritative.
    headers = {"X-Changed-Percent": f"{result.changed_percent:.2f}"}
    return file_response(result.output, result.download_name, headers=headers)


_WEB_CONTENT_EXTENSIONS = (".md", ".markdown", ".txt", ".html", ".htm")


def _web_content(content: str | None, file: UploadFile | None) -> tuple[str, str | None]:
    """Resolve the text-or-upload input contract and enforce the 5 MB cap."""
    if file is not None:
        if content and content.strip():
            raise InvalidRequest("Provide either content or a file, not both.")
        validate_file_size(file, WEB_CONTENT_MAX_MB)
        validate_extension(
            file.filename or "",
            _WEB_CONTENT_EXTENSIONS,
            "Only Markdown, text, HTML, and HTM files are supported.",
        )
        try:
            data = file.file.read()
        finally:
            file.file.seek(0)
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise InvalidRequest("The uploaded file must be UTF-8 text.") from exc
        text = text.lstrip("\ufeff")
        original_filename = file.filename
    else:
        text = content or ""
        original_filename = None

    if not text.strip():
        raise InvalidRequest("Enter some content or upload a text file.")
    if len(text.encode("utf-8")) > WEB_CONTENT_MAX_MB * 1024 * 1024:
        raise UploadTooLarge(f"Content exceeds the maximum limit of {WEB_CONTENT_MAX_MB}MB.")
    if any(len(line) > WEB_CONTENT_MAX_LINE_CHARS for line in text.splitlines()):
        raise InvalidRequest(
            f"A single line is longer than {WEB_CONTENT_MAX_LINE_CHARS:,} characters. "
            "Break long lines into paragraphs before rendering."
        )
    return text, original_filename


@router.post("/markdown-to-pdf")
def markdown_to_pdf(
    content: str | None = Form(None),
    file: UploadFile | None = File(None),
    page_size: str = Form("A4"),
    orientation: str = Form("portrait"),
    margins: str = Form("normal"),
    preset: str = Form("github"),
    allow_remote_images: bool = Form(False),
    header_text: str | None = Form(None),
    footer_text: str | None = Form(None),
    show_page_numbers: bool = Form(False),
):
    text, original_filename = _web_content(content, file)
    result = markdown_to_pdf_task(
        text,
        page_size=web_presets.page_size(page_size),
        orientation=web_presets.orientation(orientation),
        margins=web_presets.margin(margins),
        preset=web_presets.preset(preset),
        allow_remote_images=allow_remote_images,
        original_filename=original_filename,
        header_text=web_presets.header_footer_text(header_text, "header_text"),
        footer_text=web_presets.header_footer_text(footer_text, "footer_text"),
        show_page_numbers=show_page_numbers,
    )
    return file_response(result.output, result.download_name)


@router.post("/html-to-pdf")
def html_to_pdf(
    content: str | None = Form(None),
    file: UploadFile | None = File(None),
    url: str | None = Form(None),
    page_size: str = Form("A4"),
    orientation: str = Form("portrait"),
    margins: str = Form("normal"),
    allow_remote_images: bool = Form(False),
    header_text: str | None = Form(None),
    footer_text: str | None = Form(None),
    show_page_numbers: bool = Form(False),
):
    from app.tasks.pdf.web_to_pdf.ssrf import validate_public_http_url

    clean_url = (url or "").strip()
    has_url = bool(clean_url)
    has_content = bool(content and content.strip())
    has_file = file is not None

    if has_url and (has_content or has_file):
        raise InvalidRequest("Provide only one of url, content, or file.")

    validated_page_size = web_presets.page_size(page_size)
    validated_orientation = web_presets.orientation(orientation)
    validated_margins = web_presets.margin(margins)
    validated_header = web_presets.header_footer_text(header_text, "header_text")
    validated_footer = web_presets.header_footer_text(footer_text, "footer_text")

    if has_url:
        parsed_url = validate_public_http_url(clean_url)
        result = html_to_pdf_task(
            "",
            url=clean_url,
            page_size=validated_page_size,
            orientation=validated_orientation,
            margins=validated_margins,
            allow_remote_images=allow_remote_images,
            original_filename=f"{parsed_url.host}.html",
            header_text=validated_header,
            footer_text=validated_footer,
            show_page_numbers=show_page_numbers,
        )
        return file_response(result.output, result.download_name)

    text, original_filename = _web_content(content, file)
    result = html_to_pdf_task(
        text,
        page_size=validated_page_size,
        orientation=validated_orientation,
        margins=validated_margins,
        allow_remote_images=allow_remote_images,
        original_filename=original_filename,
        header_text=validated_header,
        footer_text=validated_footer,
        show_page_numbers=show_page_numbers,
    )
    return file_response(result.output, result.download_name)


@router.post("/workflow/run")
def run_workflow(
    request: Request,
    files: list[UploadFile] = File(...),
    steps: str | None = Form(None),
    assets: list[UploadFile] | None = File(None),
    asset_keys: list[str] | None = Form(None),
):
    normalized_steps = validate_workflow_steps(steps)
    has_unlock = any(step["tool"] == "unlock" for step in normalized_steps)
    key = rate_limit.client_key(request) if has_unlock else None
    if key is not None and rate_limit.is_limited(key):
        raise InvalidRequest(
            "Too many incorrect passwords. Wait a minute and try again.",
            status_code=429,
        )

    attached_assets = [asset for asset in (assets or []) if asset is not None and asset.filename]
    if len(attached_assets) > MAX_STEPS:
        raise InvalidRequest(f"A workflow can attach at most {MAX_STEPS} watermark images.")
    asset_map: dict[str, UploadFile] = {}
    if attached_assets:
        if asset_keys is not None:
            if len(asset_keys) != len(attached_assets):
                raise InvalidRequest(
                    "Each uploaded watermark asset must have a matching asset_keys entry."
                )
            keys_to_bind = [k.strip() for k in asset_keys]
        else:
            keys_to_bind = [(asset.filename or "").strip() for asset in attached_assets]

        for asset_key, asset_upload in zip(keys_to_bind, attached_assets, strict=True):
            if not asset_key:
                raise InvalidRequest("Watermark asset key must not be empty.")
            if asset_key in asset_map:
                raise InvalidRequest(f"Duplicate watermark asset key '{asset_key}'.")
            validate_file_size(asset_upload, 5)
            validate_extension(
                asset_upload.filename,
                (".png", ".jpg", ".jpeg", ".webp"),
                "Only PNG, JPG, JPEG, and WEBP watermark images are supported.",
            )
            validate_image_content(asset_upload)
            asset_map[asset_key] = asset_upload

    required_asset_keys = {
        str(step["options"]["asset_key"])
        for step in normalized_steps
        if step["tool"] == "watermark" and step["options"].get("asset_key")
    }
    missing_assets = sorted(required_asset_keys - set(asset_map))
    if missing_assets:
        raise InvalidRequest(f"Missing watermark image for asset_key: {', '.join(missing_assets)}.")
    unreferenced_assets = sorted(set(asset_map) - required_asset_keys)
    if unreferenced_assets:
        raise InvalidRequest(
            f"Unreferenced watermark asset key(s): {', '.join(unreferenced_assets)}."
        )

    for file in files:
        validate_file_size(file)
    validate_total_size([*files, *attached_assets])
    for file in files:
        validate_pdf_upload(file)

    validate_workflow_files(normalized_steps, len(files))

    saved_paths = save_multi_upload(files, ".pdf", prefix="workflow")
    saved_asset_paths: dict[str, str] = {}
    try:
        for asset_key, asset_upload in asset_map.items():
            _, asset_rel_path = save_uploaded_image(asset_upload, "workflow_asset")
            saved_asset_paths[asset_key] = asset_rel_path
    except Exception:
        cleanup_paths(
            *(resolve_path(p) for p in saved_paths),
            *(resolve_path(p) for p in saved_asset_paths.values()),
        )
        raise

    try:
        workflow_kwargs: dict[str, object] = {}
        if saved_asset_paths:
            workflow_kwargs["asset_paths"] = saved_asset_paths
        result = workflow_task(
            saved_paths,
            steps=normalized_steps,
            original_filename=files[0].filename if files else None,
            **workflow_kwargs,
        )
    except InvalidRequest as exc:
        if key is not None and exc.code == "UNLOCK_FAILED":
            rate_limit.record_failure(key)
        raise
    return file_response(result.output, result.download_name)


@router.post("/compress")
def compress_pdf(
    file: UploadFile = File(...),
    quality: str = Form("medium"),
    target_kb: int | None = Form(None),
    grayscale: bool = Form(False),
    linearize: bool = Form(False),
):
    validate_pdf_upload(file)
    # quality is validated in both modes: the target path ignores it, but a silently
    # swallowed invalid enum is a contract lie (and the UI keeps sending it).
    validate_choice(
        quality.lower(),
        {"low", "medium", "high"},
        "Invalid compression quality. Choose low, medium or high.",
    )
    if target_kb is not None:
        if not (TARGET_KB_MIN <= target_kb <= TARGET_KB_MAX):
            raise InvalidRequest(
                f"Target size must be between {TARGET_KB_MIN} KB and {TARGET_KB_MAX} KB."
            )

    relative_path = save_upload_file(file, ".pdf")

    result = compress_pdf_task(
        relative_path,
        quality,
        original_filename=file.filename,
        target_kb=target_kb,
        grayscale=grayscale,
        linearize=linearize,
    )
    sig_headers = signature_headers_for(result.signatures_invalidated)
    # Notice precedence: when the bytes handed back are a rewrite of a signed input, the
    # signature advisory outranks the compression notice (a TARGET_NOT_REACHED rewrite really
    # did invalidate the signature). When the original is returned unchanged the compression
    # notice is the honest one and the signature advisory is suppressed, as before.
    if result.returned_original:
        headers = {**sig_headers, **notices.headers(result.notice_code)}
    else:
        headers = {**notices.headers(result.notice_code), **sig_headers}
    if result.target_bytes is not None:
        headers.update(
            {
                "X-Original-Bytes": str(result.original_size),
                "X-Compressed-Bytes": str(result.output_size),
                "X-Target-Bytes": str(result.target_bytes),
                "X-Target-Reached": "true" if result.target_reached else "false",
            }
        )
    if result.strategy:
        headers["X-Compression-Strategy"] = result.strategy
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/merge")
def merge_pdfs(
    files: list[UploadFile] = File(...),
    plan: str | None = Form(None),
    add_bookmarks: bool = Form(False),
):
    if len(files) < 2:
        raise InvalidRequest("At least 2 PDF files are required to merge.")

    for file in files:
        validate_file_size(file)

    validate_total_size(files)

    for file in files:
        validate_pdf_upload(file, detail=f"File {file.filename} is not a valid PDF document.")

    saved_paths = save_multi_upload(files, ".pdf")
    source_filenames = [file.filename for file in files]

    artifact = merge_pdfs_task(
        saved_paths,
        original_filename=files[0].filename,
        plan=plan,
        add_bookmarks=add_bookmarks,
        source_filenames=source_filenames,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/split")
def split_pdf(
    file: UploadFile = File(...),
    mode: str = Form("custom"),
    pages_spec: str = Form(""),
    ranges_json: str = Form(""),
    merge_ranges: bool = Form(False),
    fixed_interval: int | None = Form(None),
    max_size_kb: int | None = Form(None),
):
    validate_pdf_upload(file)

    # An unrecognised mode used to fall through to the custom branch with an empty spec and
    # answer 200 with a zero-page PDF. Be explicit instead.
    mode_norm = mode.lower()
    if mode_norm not in {"custom", "all", "ranges", "fixed", "size"}:
        raise InvalidRequest("Split mode must be 'custom', 'all', 'ranges', 'fixed', or 'size'.")

    if mode_norm == "custom" and not pages_spec.strip():
        raise InvalidRequest("Custom pages range specification is required (e.g. 1-3, 5).")
    if mode_norm == "ranges" and not ranges_json.strip():
        raise InvalidRequest("At least one page range is required.")
    if mode_norm == "fixed" and (fixed_interval is None or fixed_interval < 1):
        raise InvalidRequest("Fixed interval must be a positive integer (>= 1).")
    if mode_norm == "size" and (
        max_size_kb is None or max_size_kb < TARGET_KB_MIN or max_size_kb > TARGET_KB_MAX
    ):
        raise InvalidRequest(
            f"Maximum file size must be between {TARGET_KB_MIN} and {TARGET_KB_MAX} KB."
        )

    relative_path = save_upload_file(file, ".pdf")

    artifact = split_pdf_task(
        relative_path,
        mode_norm,
        pages_spec,
        original_filename=file.filename,
        ranges_json=ranges_json,
        merge_ranges=merge_ranges,
        fixed_interval=fixed_interval,
        max_size_kb=max_size_kb,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/pdf-to-images")
def pdf_to_images(
    file: UploadFile = File(...),
    mode: str = Form("pages"),
    format: str = Form("png"),
    dpi: int = Form(150),
    pages: str = Form("all"),
    quality: int = Form(85),
):
    validate_pdf_upload(file)

    mode_norm = mode.strip().lower()
    validate_choice(
        mode_norm,
        {"pages", "extract"},
        "Invalid mode. Choose pages or extract.",
    )

    fmt_norm = validate_image_output_options(
        format,
        quality,
        dpi=dpi if mode_norm == "pages" else None,
    )

    relative_path = save_upload_file(file, ".pdf")
    if mode_norm == "extract":
        result = extract_pdf_images_task(
            relative_path,
            fmt_norm,
            pages=pages,
            quality=quality,
            original_filename=file.filename,
        )
        notice_headers = (
            notices.headers(notices.IMAGES_SIZE_TRUNCATED)
            if result.images_size_truncated
            else notices.headers(notices.IMAGES_TRUNCATED)
            if result.images_truncated
            else None
        )
        return file_response(result.output, result.download_name, headers=notice_headers)

    artifact = pdf_to_images_task(
        relative_path,
        fmt_norm,
        dpi,
        original_filename=file.filename,
        pages=pages,
        quality=quality,
    )
    return file_response(artifact)


def _parse_image_rotations(rotations: str | None, expected_count: int) -> list[int]:
    if rotations is None:
        return [0] * expected_count
    try:
        parsed = json.loads(rotations)
    except json.JSONDecodeError as exc:
        raise InvalidRequest(
            "Invalid rotations. Provide a JSON array of clockwise degrees (0, 90, 180, or 270)."
        ) from exc
    if not isinstance(parsed, list):
        raise InvalidRequest(
            "Invalid rotations. Provide a JSON array of clockwise degrees (0, 90, 180, or 270)."
        )
    if len(parsed) != expected_count:
        raise InvalidRequest(
            f"Rotations length ({len(parsed)}) must match the number of uploaded files ({expected_count})."
        )
    from app.tasks.pdf.rasterise import validate_image_rotation

    return [validate_image_rotation(angle) for angle in parsed]


@router.post("/images-to-pdf")
def images_to_pdf(
    files: list[UploadFile] = File(...),
    page_size: str = Form("fit"),
    orientation: str = Form("auto"),
    margin: str = Form("none"),
    rotations: str | None = Form(None),
):
    page_size_norm = page_size.strip().lower()
    validate_choice(
        page_size_norm,
        {"fit", "a4", "letter"},
        "Invalid page size. Choose fit, a4, or letter.",
    )
    orientation_norm = orientation.strip().lower()
    validate_choice(
        orientation_norm,
        {"auto", "portrait", "landscape"},
        "Invalid orientation. Choose auto, portrait, or landscape.",
    )
    margin_norm = margin.strip().lower()
    validate_choice(
        margin_norm,
        {"none", "small", "large"},
        "Invalid margin. Choose none, small, or large.",
    )
    parsed_rotations = _parse_image_rotations(rotations, len(files))

    for file in files:
        validate_file_size(file)

    validate_total_size(files)

    valid_exts = [
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".bmp",
        ".tif",
        ".tiff",
        ".gif",
        ".heic",
        ".heif",
        ".avif",
    ]
    for file in files:
        validate_extension(
            file.filename,
            valid_exts,
            f"File {file.filename} is not a supported image format "
            "(PNG, JPG, WebP, HEIC, HEIF, AVIF, BMP, TIFF, or GIF).",
        )
    for file in files:
        validate_image_content(file)

    saved_paths = save_multi_upload(
        files, preserve_extension=True, error_prefix="Failed to save image uploads"
    )
    artifact = images_to_pdf_task(
        saved_paths,
        original_filename=files[0].filename,
        page_size=page_size_norm,
        orientation=orientation_norm,
        margin=margin_norm,
        rotations=parsed_rotations,
    )
    return file_response(artifact)


@router.post("/extract-text")
def extract_text(
    file: UploadFile = File(...),
    export_txt: bool = Form(False),
    pages: str = Form("all"),
    preprocess: str | None = Form(None),
    language: str = Form("eng"),
    ocr_mode: str | None = Form(None),
):
    validate_pdf_upload(file)
    preprocess_scans, resolved_ocr_mode, resolved_language = _parse_doc_ocr_params(
        preprocess, ocr_mode, language
    )

    relative_path = save_upload_file(file, ".pdf")
    result = extract_text_task(
        relative_path,
        export_txt,
        original_filename=file.filename,
        pages=pages,
        preprocess=preprocess_scans,
        language=resolved_language,
        ocr_mode=resolved_ocr_mode,
    )
    headers = _doc_ocr_headers(
        result,
        notice=result.notice,
        notice_code=result.notice_code,
    )
    if export_txt:
        assert isinstance(result.data, bytes) and result.download_name
        return file_response(result.data, result.download_name, headers=headers)
    return JSONResponse(
        content={
            "text": result.text,
            "ocr_applied": result.ocr_applied,
            "notice": result.notice,
            "notice_code": result.notice_code,
            "pages_extracted": result.pages_extracted,
        },
        headers=headers,
    )


@router.post("/pdf-to-markdown")
def pdf_to_markdown(
    file: UploadFile = File(...),
    pages: str = Form("all"),
    include_images: bool = Form(False),
    page_separators: bool = Form(True),
):
    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = pdf_to_markdown_task(
        relative_path,
        pages=pages,
        include_images=include_images,
        page_separators=page_separators,
        original_filename=file.filename,
    )

    headers = {}
    notice = notice_for(result.warnings)
    if notice:
        headers[notices.NOTICE_HEADER] = notice
        if len(result.warnings) == 1:
            headers[notices.CODE_HEADER] = result.warnings[0]

    if result.content_type == "application/zip":
        output = result.output
        if not isinstance(output, (bytes, FileArtifact)):
            raise DomainError("This job did not produce a downloadable file.")
        return file_response(output, result.download_name, headers=headers)

    payload = {
        "markdown": result.markdown or "",
        "page_count": result.page_count,
        "word_count": result.word_count,
        "scanned_pages": result.scanned_pages,
        "warnings": result.warnings,
        "warning_details": details_for(result.warnings),
    }
    if "SCANNED_PAGES" in result.warnings and not result.markdown:
        payload["message"] = "No selectable text found. Run OCR PDF first."
    return JSONResponse(content=payload, headers=headers)


def _parse_doc_ocr_params(
    preprocess: str | None, ocr_mode: str | None, language: str
) -> tuple[bool, str, str]:
    preprocess_scans = parse_bool(preprocess, "Scan cleanup", True)
    mode, lang = validate_doc_ocr_options(preprocess_scans, ocr_mode, language)
    return preprocess_scans, mode, lang


def _doc_ocr_headers(
    result: InlineOcrResultBase,
    *,
    extra: dict[str, str] | None = None,
    notice: str | None = None,
    notice_code: str | None = None,
) -> dict[str, str]:
    headers: dict[str, str] = {**(extra or {}), "X-OCR-Applied": "1" if result.ocr_applied else "0"}
    if result.cleanup_applied:
        headers.update(
            {
                "X-Enhance-Mode": result.enhance_mode or "",
                "X-Pages-Processed": str(result.pages_processed),
                "X-Pages-Skipped-Digital": str(result.pages_skipped_digital),
                "X-Max-Deskew-Deg": f"{result.max_deskew_deg:.2f}",
            }
        )
    if result.cleanup_skipped:
        headers.update(notices.headers(notices.CLEANUP_SKIPPED))
    elif result.signatures_invalidated:
        headers.update(notices.headers(notices.SIGNATURES_INVALIDATED))
    elif notice_code:
        if notice_code == notices.OCR_APPLIED and notice:
            headers[notices.NOTICE_HEADER] = notice
            headers[notices.CODE_HEADER] = notice_code
        else:
            headers.update(notices.headers(notice_code))
    elif notice:
        headers[notices.NOTICE_HEADER] = notice
        if result.ocr_applied:
            headers[notices.CODE_HEADER] = notices.OCR_APPLIED
    return headers


@router.post("/pdf-to-docx")
def pdf_to_docx(
    file: UploadFile = File(...),
    pages: str = Form("all"),
    preprocess: str | None = Form(None),
    language: str = Form("eng"),
    ocr_mode: str | None = Form(None),
):
    validate_pdf_upload(file)
    preprocess_scans, resolved_ocr_mode, resolved_language = _parse_doc_ocr_params(
        preprocess, ocr_mode, language
    )

    relative_path = save_upload_file(file, ".pdf")
    result = pdf_to_docx_task(
        relative_path,
        original_filename=file.filename,
        pages=pages,
        preprocess=preprocess_scans,
        language=resolved_language,
        ocr_mode=resolved_ocr_mode,
    )
    headers = _doc_ocr_headers(result, notice=result.notice)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/pdf-to-xlsx")
def pdf_to_xlsx(
    file: UploadFile = File(...),
    pages: str = Form("all"),
    sheet_mode: str = Form("per_page"),
    preprocess: str | None = Form(None),
    language: str = Form("eng"),
    ocr_mode: str | None = Form(None),
):
    validate_pdf_upload(file)
    resolved_mode = sheet_mode.strip().lower()
    validate_choice(
        resolved_mode,
        {"per_page", "single_sheet"},
        "Invalid sheet mode. Choose per_page or single_sheet.",
    )
    preprocess_scans, resolved_ocr_mode, resolved_language = _parse_doc_ocr_params(
        preprocess, ocr_mode, language
    )

    relative_path = save_upload_file(file, ".pdf")
    result = pdf_to_xlsx_task(
        relative_path,
        original_filename=file.filename,
        pages=pages,
        sheet_mode=resolved_mode,
        preprocess=preprocess_scans,
        language=resolved_language,
        ocr_mode=resolved_ocr_mode,
    )
    headers = _doc_ocr_headers(
        result,
        extra={"X-Tables-Found": str(result.tables_found)},
        notice=result.notice_message if result.notice_code == notices.OCR_APPLIED else None,
        notice_code=result.notice_code,
    )
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/pdf-to-pptx")
def pdf_to_pptx(
    file: UploadFile = File(...),
    pages: str = Form("all"),
    mode: str = Form("editable"),
    preprocess: str | None = Form(None),
    language: str = Form("eng"),
    ocr_mode: str | None = Form(None),
):
    validate_pdf_upload(file)
    resolved_mode = mode.strip().lower()
    validate_choice(
        resolved_mode,
        {"editable", "images"},
        "Invalid conversion mode. Choose editable or images.",
    )
    parsed_preprocess, parsed_ocr_mode, parsed_language = _parse_doc_ocr_params(
        preprocess, ocr_mode, language
    )
    if resolved_mode == "editable":
        preprocess_scans, resolved_ocr_mode, resolved_language = (
            parsed_preprocess,
            parsed_ocr_mode,
            parsed_language,
        )
    else:
        preprocess_scans, resolved_ocr_mode, resolved_language = False, "off", "eng"

    relative_path = save_upload_file(file, ".pdf")
    result = pdf_to_pptx_task(
        relative_path,
        original_filename=file.filename,
        pages=pages,
        mode=resolved_mode,
        preprocess=preprocess_scans,
        language=resolved_language,
        ocr_mode=resolved_ocr_mode,
    )
    headers = _doc_ocr_headers(
        result,
        notice=result.notice_message if result.notice_code == notices.OCR_APPLIED else None,
        notice_code=result.notice_code,
    )
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/docx-to-pdf")
def docx_to_pdf(file: UploadFile = File(...)):
    validate_file_size(file)
    validate_extension(file.filename, (".docx",), "Only DOCX files are supported.")
    validate_office_content(file, "docx")

    relative_path = save_upload_file(file, ".docx")
    artifact = docx_to_pdf_task(relative_path, original_filename=file.filename)
    return file_response(artifact)


@router.post("/protect")
def protect_pdf(
    file: UploadFile = File(...),
    password: str | None = Form(None),
    owner_password: str | None = Form(None),
    permissions_flag: str | None = Form(None),
):
    validate_pdf_upload(file)

    user_pw = password or ""
    owner_pw = owner_password or None

    parsed_flag: int | None = None
    if permissions_flag is not None and permissions_flag != "":
        try:
            parsed_flag = int(permissions_flag.strip())
        except ValueError as e:
            raise InvalidRequest("Permissions settings must be a valid whole number.") from e
        try:
            validate_permissions_flag(parsed_flag)
        except ValueError as e:
            raise InvalidRequest(str(e)) from e

    if not user_pw and not owner_pw:
        raise InvalidRequest("Enter an open password or a permissions password.")

    if parsed_flag is not None and permissions_flag_restricts(parsed_flag) and not owner_pw:
        raise InvalidRequest("A permissions password is required when restricting permissions.")

    data = file.file.read()

    try:
        if owner_pw is not None or parsed_flag is not None:
            result, signatures_invalidated = protect_pdf_bytes_with_signature_status(
                data,
                user_pw,
                owner_password=owner_pw,
                permissions_flag=parsed_flag,
            )
        else:
            result, signatures_invalidated = protect_pdf_bytes_with_signature_status(data, user_pw)
    except PdfAlreadyEncryptedError as e:
        raise InvalidRequest(str(e), status_code=422, code="ENCRYPTED_PDF") from e
    except DomainError:
        raise
    except ValueError as e:
        raise InvalidRequest(str(e)) from e
    except Exception:
        # The library message is a stack detail, not a user-facing reason; log it and answer
        # with something actionable. `main.py` reports the request id.
        logger.exception("protect failed")
        raise InvalidRequest("Failed to protect PDF: the file could not be encrypted.")
    finally:
        data = b""

    download_name = output_filename("protected", file.filename, extension=".pdf")
    return file_response(
        result,
        download_name,
        headers=signature_headers_for(signatures_invalidated),
    )


@router.post("/unlock")
def unlock_pdf(
    request: Request,
    file: UploadFile = File(...),
    # Optional: restriction-only files (owner password, no open password) open with an
    # empty user password, and an empty form field is unrepresentable over multipart, so
    # omitting the password tries the empty one before refusing.
    password: str | None = Form(None),
):
    validate_pdf_upload(file)

    # Only failed attempts count: this endpoint decrypts with a user-supplied password, so
    # it is also a cracking oracle. A legitimate user unlocking files is never throttled.
    key = rate_limit.client_key(request)
    if rate_limit.is_limited(key):
        raise InvalidRequest(
            "Too many incorrect passwords. Wait a minute and try again.",
            status_code=429,
        )

    data = file.file.read()

    try:
        result = unlock_pdf_bytes(data, password)
    except DomainError:
        raise
    except ValueError as e:
        # A wrong password or an unencrypted file: the message is written for the user.
        rate_limit.record_failure(key)
        raise InvalidRequest(str(e))
    except Exception:
        logger.exception("unlock failed")
        raise InvalidRequest("Failed to unlock PDF: the file could not be decrypted.")

    download_name = output_filename("unlocked", file.filename, extension=".pdf")
    return file_response(result, download_name)


@router.post("/rotate")
def rotate_pdf(
    file: UploadFile = File(...),
    rotation: float | None = Form(None),
    page_rotations: str | None = Form(None),
):
    validate_pdf_upload(file)

    has_page_rotations = bool(page_rotations and page_rotations.strip())
    if rotation is None and not has_page_rotations:
        raise InvalidRequest("Provide a rotation angle or per-page rotations.")

    if rotation is not None:
        # FastAPI's float parser accepts 'nan'/'inf', and `abs(nan) > 360` is False, so NaN
        # used to reach pypdf and surface as a 500 ("cannot convert float NaN to integer").
        if rotation != rotation or rotation in (float("inf"), float("-inf")):
            raise InvalidRequest("Rotation angle must be a finite number.")
        if abs(rotation) > 360:
            raise InvalidRequest(
                "Invalid rotation angle. Must be between -360 and 360 degrees, excluding 0."
            )
        if rotation == 0 or rotation % 360 == 0:
            raise InvalidRequest("Rotation angle must be non-zero (360° and -360° are no-ops).")

    relative_path = save_upload_file(file, ".pdf")

    artifact = rotate_pdf_task(
        relative_path,
        rotation,
        original_filename=file.filename,
        page_rotations=page_rotations,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/crop")
def crop_pdf(
    file: UploadFile = File(...),
    x0: float = Form(...),
    y0: float = Form(...),
    x1: float = Form(...),
    y1: float = Form(...),
    pages: str = Form("all"),
):
    validate_pdf_upload(file)
    fx0, fy0, fx1, fy1 = validate_crop_bounds(x0, y0, x1, y1)
    if not pages or not pages.strip():
        raise InvalidRequest("Page selection must not be empty.")

    relative_path = save_upload_file(file, ".pdf")

    artifact = crop_pdf_task(
        relative_path,
        fx0,
        fy0,
        fx1,
        fy1,
        pages=pages,
        original_filename=file.filename,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/organize")
def organize_pdf(
    file: UploadFile | None = File(None),
    files: list[UploadFile] | None = File(None),
    page_order: str | None = Form(None),
    plan: str | None = Form(None),
):
    if file is not None and files:
        raise InvalidRequest("Provide either 'file' or 'files', not both.")

    uploads: list[UploadFile] = list(files) if files else ([file] if file is not None else [])
    if not uploads:
        raise InvalidRequest("At least one PDF file is required.", status_code=422)

    validate_total_size(uploads)
    for upload in uploads:
        validate_pdf_upload(
            upload,
            detail=f"File {upload.filename} is not a valid PDF document."
            if len(uploads) > 1
            else None,
        )

    has_plan = plan is not None and plan.strip() != ""
    has_order = page_order is not None and page_order.strip() != ""
    if not has_plan and not has_order:
        raise InvalidRequest("Page order specification or plan is required.", status_code=422)

    if has_plan:
        saved_paths = save_multi_upload(uploads, ".pdf")
        artifact = organize_pdf_task(
            saved_paths,
            original_filename=uploads[0].filename,
            plan=plan,
        )
        return file_response(artifact, headers=_artifact_sig_headers(artifact))

    if len(uploads) != 1:
        raise InvalidRequest(
            "Legacy page_order supports a single PDF file. Use 'plan' when organizing multiple files."
        )

    relative_path = save_upload_file(uploads[0], ".pdf")
    artifact = organize_pdf_task(relative_path, page_order, original_filename=uploads[0].filename)
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/watermark")
def watermark_pdf(
    file: UploadFile = File(...),
    text: str | None = Form(None),
    image: UploadFile | None = File(None),
    color: str = Form("gray"),
    opacity: float = Form(0.3),
    rotation: int = Form(45),
    font_size: int = Form(48),
    font_name: str = Form("Helvetica"),
    pages: str = Form("all"),
    position: str = Form("center"),
    tile: bool = Form(False),
    layer: str = Form("over"),
    image_scale: float = Form(0.25),
):
    """Apply a text or image watermark to selected PDF pages.

    Either ``text`` or ``image`` must be provided. When both are supplied,
    ``image`` takes precedence over ``text`` (``color``, ``font_size``, and
    ``font_name`` apply only in text mode; ``image_scale`` applies only in image mode).
    """
    validate_pdf_upload(file)

    clean_text = (text or "").strip()
    has_image = image is not None and bool(image.filename)
    if has_image:
        validate_file_size(image, 5)
        validate_extension(
            image.filename,
            (".png", ".jpg", ".jpeg", ".webp"),
            "Only PNG, JPG, JPEG, and WEBP watermark images are supported.",
        )
        validate_image_content(image)
        validate_total_size([file, image])
    elif not clean_text:
        raise InvalidRequest("Provide either watermark text or a watermark image.")

    validate_opacity(opacity)
    if rotation < -360 or rotation > 360:
        raise InvalidRequest("Invalid rotation angle. Must be between -360 and 360 degrees.")
    validate_choice(
        position,
        WATERMARK_POSITIONS,
        "Invalid watermark position.",
    )
    validate_choice(
        layer,
        {"over", "below"},
        "Invalid watermark layer. Choose 'over' or 'below'.",
    )
    if has_image:
        if not (0.05 <= image_scale <= 1.0):
            raise InvalidRequest("Invalid image scale. Must be between 0.05 and 1.0.")
    else:
        resolve_watermark_color(color)
        validate_watermark_font(font_name)
        if font_size < 12 or font_size > 200:
            raise InvalidRequest("Invalid font size. Must be between 12 and 200.")

    relative_path = save_upload_file(file, ".pdf")
    image_relative_path = None
    if has_image:
        _, image_relative_path = save_uploaded_image(image, "watermark")

    artifact = watermark_pdf_task(
        relative_path,
        clean_text,
        color,
        opacity,
        rotation,
        font_size,
        pages,
        original_filename=file.filename,
        font_name=font_name,
        image_path=image_relative_path,
        position=position,
        tile=tile,
        layer=layer,
        image_scale=image_scale,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/add-page-numbers")
def add_page_numbers(
    file: UploadFile = File(...),
    position: str = Form("bottom-center"),
    pages: str = Form("all"),
    skip_first: int = Form(0),
    start_number: int = Form(1),
    format_template: str = Form("Page {n} of {total}"),
    slots: str | None = Form(None),
    bates_prefix: str = Form(""),
    bates_suffix: str = Form(""),
    bates_digits: int = Form(6),
    date_format: str = Form("%Y-%m-%d"),
    file_n: int = Form(1),
    total_number: int | None = Form(None),
    font_name: str = Form("Helvetica"),
    font_size: int = Form(10),
    color: str = Form("gray"),
    margin: float = Form(36.0),
    page_mode: str = Form("single"),
):
    validate_pdf_upload(file)
    color_key, template = validate_page_number_options(
        position=position,
        skip_first=skip_first,
        start_number=start_number,
        format_template=format_template,
        font_name=font_name,
        font_size=font_size,
        color=color,
        margin=margin,
        page_mode=page_mode,
        slots=slots,
        bates_prefix=bates_prefix,
        bates_suffix=bates_suffix,
        bates_digits=bates_digits,
        date_format=date_format,
        file_start_number=file_n,
        total_number=total_number,
    )

    relative_path = save_upload_file(file, ".pdf")

    artifact = add_page_numbers_task(
        relative_path,
        position=position,
        pages=pages,
        skip_first=skip_first,
        start_number=start_number,
        format_template=template,
        font_name=font_name,
        font_size=font_size,
        color=color_key,
        margin=margin,
        original_filename=file.filename,
        page_mode=page_mode,
        slots=slots,
        bates_prefix=bates_prefix,
        bates_suffix=bates_suffix,
        bates_digits=bates_digits,
        date_format=date_format,
        file_n=file_n,
        total_number=total_number,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.post("/sign")
def sign_pdf(
    file: UploadFile = File(...),
    signature: UploadFile | None = File(None),
    assets: list[UploadFile] | None = File(None),
    placements: str | None = Form(None),
    pages: str = Form("all"),
    cx: float = Form(50.0),
    cy: float = Form(50.0),
    width: float = Form(25.0),
    rotation: float = Form(0.0),
    add_date: bool = Form(False),
    date_text: str = Form(""),
    date_size: float = Form(12.0),
    date_position: str = Form("below"),
):
    validate_pdf_upload(file)

    if placements is not None and placements.strip() != "":
        if signature is not None:
            # Defined precedence: exactly one signing mode per request. Silently
            # ignoring the legacy signature (and excluding it from the total-size
            # check) was the previous behavior.
            raise InvalidRequest(
                "Send either the legacy signature image or a placements manifest, not both."
            )
        if len(placements) > 262_144:
            raise InvalidRequest("Placements manifest is too large.")
        try:
            raw_placements = json.loads(placements)
        except json.JSONDecodeError:
            raise InvalidRequest("Invalid placements JSON.")

        asset_files = list(assets or [])
        if len(asset_files) > MAX_SIGN_ASSETS:
            raise InvalidRequest(
                f"Too many signature assets ({len(asset_files)}). Maximum is {MAX_SIGN_ASSETS}."
            )

        for asset in asset_files:
            validate_file_size(asset, 5)
            validate_extension(
                asset.filename or "",
                (".png", ".jpg", ".jpeg"),
                "Only PNG, JPG, and JPEG signature images are supported.",
            )
            validate_image_content(asset)

        # Enforce the 30 MB aggregate limit across the PDF and every uploaded image asset.
        validate_total_size([file, *asset_files])

        validated_placements = validate_sign_placements(
            raw_placements, asset_count=len(asset_files)
        )

        relative_path = save_upload_file(file, ".pdf")
        saved_asset_paths: list[str] = []
        try:
            for asset in asset_files:
                _, asset_rel = save_uploaded_image(asset, "sign")
                saved_asset_paths.append(asset_rel)
        except Exception:
            cleanup_paths(
                resolve_path(relative_path),
                *[resolve_path(p) for p in saved_asset_paths],
            )
            raise

        artifact = sign_pdf_task(
            relative_path,
            original_filename=file.filename,
            placements=validated_placements,
            asset_paths=saved_asset_paths,
        )
        return file_response(artifact, headers=_artifact_sig_headers(artifact))

    if signature is None:
        raise InvalidRequest("A signature image or placements manifest is required.")

    validate_file_size(signature, 5)
    validate_extension(
        signature.filename,
        (".png", ".jpg", ".jpeg"),
        "Only PNG, JPG, and JPEG signature images are supported.",
    )
    # Decode it like every other image upload: a bomb or a text file named .png would
    # otherwise be decoded uncapped inside the task.
    validate_image_content(signature)

    # Both files travel in one multipart body, so the aggregate matters here too: a 30 MB PDF
    # plus a 5 MB signature would pass the per-file checks and then be rejected by the host.
    validate_total_size([file, signature])

    if not (0 <= cx <= 100):
        raise InvalidRequest("Invalid cx. Must be between 0 and 100.")
    if not (0 <= cy <= 100):
        raise InvalidRequest("Invalid cy. Must be between 0 and 100.")
    if not (0 < width <= 100):
        raise InvalidRequest("Invalid width. Must be between 0 and 100, excluding 0.")
    if not (-360 <= rotation <= 360):
        raise InvalidRequest("Invalid rotation angle. Must be between -360 and 360 degrees.")
    if not (6 <= date_size <= 40):
        raise InvalidRequest("Invalid date_size. Must be between 6 and 40.")
    if date_position not in ("below", "above"):
        raise InvalidRequest("Invalid date_position. Must be 'below' or 'above'.")
    if len((date_text or "").strip()) > 100:
        raise InvalidRequest("Date text is too long (max 100 characters).")

    relative_path = save_upload_file(file, ".pdf")

    _, sig_relative_path = save_uploaded_image(signature, "sign")
    artifact = sign_pdf_task(
        relative_path,
        sig_relative_path,
        pages=pages,
        cx=cx,
        cy=cy,
        width=width,
        rotation=rotation,
        add_date=add_date,
        date_text=date_text,
        date_size=date_size,
        date_position=date_position,
        original_filename=file.filename,
    )
    return file_response(artifact, headers=_artifact_sig_headers(artifact))


@router.get("/ocr/languages")
def get_ocr_languages():
    return JSONResponse(
        content=list_ocr_languages_payload(),
        headers={"Cache-Control": "private, max-age=3600"},
    )


@router.post("/ocr")
def ocr_pdf(
    file: UploadFile = File(...),
    language: str = Form("eng"),
    preprocess: str | None = Form(None),
    mode: str | None = Form(None),
    deskew: str | None = Form(None),
    remove_shadows: str | None = Form(None),
    only_scanned_pages: str | None = Form(None),
    dpi: str | None = Form(None),
    ocr_mode: str | None = Form(None),
    auto_rotate: str | None = Form(None),
    output_format: str | None = Form(None),
):
    language = validate_ocr_language(language)
    resolved_ocr_mode = validate_ocr_mode(ocr_mode)
    resolved_auto_rotate = parse_bool(auto_rotate, "Auto-rotate", False)
    resolved_output_format = validate_ocr_output_format(output_format)
    preprocess_scans = parse_bool(preprocess, "Scan cleanup", False)
    validate_ocr_preprocess_mode(preprocess_scans, resolved_ocr_mode)
    validate_pdf_upload(file)

    ocr_kwargs: dict[str, object] = {}
    if resolved_ocr_mode != "skip":
        ocr_kwargs["ocr_mode"] = resolved_ocr_mode
    if resolved_auto_rotate:
        ocr_kwargs["auto_rotate"] = resolved_auto_rotate
    if resolved_output_format != "pdf":
        ocr_kwargs["output_format"] = resolved_output_format

    relative_path = save_upload_file(file, ".pdf")
    if not preprocess_scans:
        artifact = ocr_pdf_task(
            relative_path,
            language,
            original_filename=file.filename,
            **ocr_kwargs,
        )
        return file_response(artifact)

    cleanup_options = parse_options(
        mode=mode,
        deskew=deskew,
        remove_shadows=remove_shadows,
        only_scanned_pages=only_scanned_pages,
        dpi=dpi,
    )
    result = preprocess_ocr_task(
        relative_path,
        language,
        original_filename=file.filename,
        options=cleanup_options,
        **ocr_kwargs,
    )
    headers = {}
    if result.cleanup_applied:
        headers.update(
            {
                "X-Enhance-Mode": result.mode,
                "X-Pages-Processed": str(result.pages_processed),
                "X-Pages-Skipped-Digital": str(result.pages_skipped_digital),
                "X-Max-Deskew-Deg": f"{result.max_deskew_deg:.2f}",
            }
        )
    if result.cleanup_skipped:
        headers.update(notices.headers(notices.CLEANUP_SKIPPED))
    elif result.signatures_invalidated:
        headers.update(notices.headers(notices.SIGNATURES_INVALIDATED))
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/repair")
def repair_pdf(
    file: UploadFile = File(...),
    mode: str = Form("auto"),
):
    mode_norm = mode.strip().lower()
    validate_choice(
        mode_norm,
        {"auto", "deep"},
        "Repair mode must be 'auto' or 'deep'.",
    )
    validate_pdf_upload(file)

    relative_path = save_upload_file(file, ".pdf")
    result = repair_pdf_task(
        relative_path,
        mode=mode_norm,
        original_filename=file.filename,
    )
    headers = notices.headers(result.notice_code)
    return file_response(result.output, result.download_name, headers=headers)


@router.post("/pdf-info")
def get_pdf_info(file: UploadFile = File(...)):
    validate_pdf_upload(file)
    try:
        from pypdf import PdfReader

        reader = PdfReader(file.file)
        if reader.is_encrypted:
            raise InvalidRequest(
                "This PDF is password-protected. Unlock it first.",
                status_code=422,
                code="ENCRYPTED_PDF",
            )
        num_pages = len(reader.pages)
        return {"num_pages": num_pages}
    except DomainError:
        raise
    except Exception:
        # A corrupt or encrypted PDF is bad input, not a server fault — and the library's message
        # is a stack detail, so it is logged rather than echoed back to the user.
        logger.exception("pdf-info failed to parse the upload")
        raise InvalidRequest(
            "Failed to parse PDF: the file may be corrupt or password-protected.",
            status_code=422,
            code="CORRUPT_PDF",
        )
