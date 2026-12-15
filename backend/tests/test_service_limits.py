"""Tests for the hosted-service limits: total upload size and render budget.

These are properties of the deployed service rather than of any single tool, so they are
tested both directly and through the endpoints that must enforce them.

Deliberately cheap: the caps are checked *before* any native tool runs, so these tests need
neither Poppler nor LibreOffice. Uploads that must be rejected never need to be valid files.
"""

from __future__ import annotations

from io import BytesIO

import pytest
from fastapi import UploadFile

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.limits import (
    MAX_RENDER_PAGE_PIXELS,
    RenderBudgetExceeded,
    UploadTooLarge,
    validate_pdf_page_pixels,
    validate_render_budget,
    validate_render_page_pixels,
    validate_total_size,
)
from app.tasks.common import SUBPROCESS_TIMEOUT, SUBPROCESS_TIMEOUT_MESSAGE
from app.tasks.pdf import pdf_to_images_task


def make_pdf(pages: int) -> bytes:
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    buf = BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    for page in range(1, pages + 1):
        c.setFont("Helvetica", 12)
        c.drawString(72, 720, f"page {page}")
        c.showPage()
    c.save()
    return buf.getvalue()


def make_png() -> bytes:
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (64, 64), (200, 30, 30)).save(buf, format="PNG")
    return buf.getvalue()


def upload(payload: bytes, name: str = "a.bin") -> UploadFile:
    """An UploadFile over an in-memory buffer, enough for the size checks."""
    return UploadFile(file=BytesIO(payload), filename=name)


# --- aggregate upload cap -------------------------------------------------------------


def test_validate_total_size_rejects_over_limit():
    files = [upload(b"x" * (11 * 1024 * 1024), f"{i}.pdf") for i in range(3)]

    with pytest.raises(UploadTooLarge) as excinfo:
        validate_total_size(files, max_size_mb=30)

    assert excinfo.value.http_status == 413
    assert "30 MB" in str(excinfo.value)


def test_validate_total_size_allows_under_limit():
    files = [upload(b"x" * (10 * 1024 * 1024), f"{i}.pdf") for i in range(2)]

    validate_total_size(files, max_size_mb=30)  # must not raise


def test_validate_total_size_zero_disables_the_cap():
    files = [upload(b"x" * (40 * 1024 * 1024), "a.pdf")]

    validate_total_size(files, max_size_mb=0)  # must not raise


def test_merge_endpoint_enforces_total_cap(client, monkeypatch):
    """The router must call the check, not just define it."""
    monkeypatch.setattr(settings, "max_total_upload_mb", 1)
    # Rejected before the file is ever parsed, so the bytes need not be a real PDF.
    payload = b"x" * (700 * 1024)

    response = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", payload, "application/pdf")),
            ("files", ("b.pdf", payload, "application/pdf")),
        ],
    )

    assert response.status_code == 413
    assert "over the 1 MB limit" in response.json()["detail"]


def test_merge_endpoint_accepts_under_cap(client):
    """A small merge still works and is not blocked by the new check."""
    pdf = make_pdf(2)

    response = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", pdf, "application/pdf")),
            ("files", ("b.pdf", pdf, "application/pdf")),
        ],
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"


# --- render budget --------------------------------------------------------------------


def test_render_budget_rejects_whole_document(client, monkeypatch):
    monkeypatch.setattr(settings, "max_render_pages", 100)
    pdf = make_pdf(150)

    response = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("big.pdf", pdf, "application/pdf")},
        data={"format": "png", "dpi": "100", "pages": "all"},
    )

    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "150" in detail and "100" in detail


def test_render_budget_counts_the_selection_not_the_document(tmp_path, monkeypatch):
    """Rendering 2 pages of a 10-page file is judged on those 2 pages, not on the document."""
    monkeypatch.setattr(settings, "max_render_pages", 1)
    path = tmp_path / "ten.pdf"
    path.write_bytes(make_pdf(10))

    # The budget rejects the 2-page selection before Poppler is ever invoked, so this test
    # needs no native tooling.
    with pytest.raises(RenderBudgetExceeded) as excinfo:
        pdf_to_images_task(str(path), "png", 100, pages="1-2")

    assert "2 pages" in str(excinfo.value) and "1" in str(excinfo.value)
    # The task deletes the upload it was given even when it rejects the job — that is the
    # existing cleanup contract, and it is why a rejected request leaves no debris behind.
    assert not path.exists()


def test_render_budget_function_boundaries():
    validate_render_budget(100, "pages")  # at the limit is fine

    with pytest.raises(RenderBudgetExceeded) as excinfo:
        validate_render_budget(101, "slides")

    assert excinfo.value.http_status == 400
    assert "slides" in str(excinfo.value)


def test_render_budget_zero_disables_it(monkeypatch):
    monkeypatch.setattr(settings, "max_render_pages", 0)

    validate_render_budget(10_000, "pages")  # must not raise


# --- dpi guard -----------------------------------------------------------------------


def test_dpi_outside_the_supported_range_is_rejected(client):
    """One A4 page at 2400 DPI is ~1 GB of pixels: a one-request OOM without this check."""
    pdf = make_pdf(1)
    files = {"file": ("a.pdf", pdf, "application/pdf")}

    too_high = client.post(
        "/api/v1/pdf-to-images", files=files, data={"format": "png", "dpi": "2400", "pages": "1"}
    )
    too_low = client.post(
        "/api/v1/pdf-to-images", files=files, data={"format": "png", "dpi": "1", "pages": "1"}
    )

    assert too_high.status_code == 400
    assert "72" in too_high.json()["detail"] and "300" in too_high.json()["detail"]
    assert too_low.status_code == 400


def test_dpi_inside_the_range_is_accepted():
    from app.validation import validate_dpi

    assert validate_dpi(72) == 72
    assert validate_dpi(300) == 300


# --- source page cap -----------------------------------------------------------------


def _make_blank_pages_pdf(pages: int) -> bytes:
    from pypdf import PdfWriter

    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=612, height=792)
    buf = BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_encrypted_pdf(
    pages: int = 1,
    *,
    user_password: str = "secret",
    owner_password: str | None = None,
) -> bytes:
    from pypdf import PdfWriter

    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=612, height=792)
    writer.encrypt(user_password, owner_password=owner_password)
    buf = BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_parse_page_selection_all_enforces_source_page_cap(monkeypatch):
    from app.errors import InvalidRequest
    from app.tasks.pdf.pages_spec import _parse_watermark_pages, parse_page_selection

    monkeypatch.setattr(settings, "max_source_pages", 300)

    assert len(parse_page_selection("all", 300)) == 300
    assert len(_parse_watermark_pages("ALL", 300)) == 300

    with pytest.raises(InvalidRequest) as exc_sel:
        parse_page_selection("all", 350)
    assert exc_sel.value.http_status == 400
    assert "limit is 300" in exc_sel.value.detail

    with pytest.raises(InvalidRequest) as exc_wm:
        _parse_watermark_pages("all", 350)
    assert exc_wm.value.http_status == 400
    assert "limit is 300" in exc_wm.value.detail


def test_parse_page_selection_all_zero_disables_cap(monkeypatch):
    from app.tasks.pdf.pages_spec import _parse_watermark_pages, parse_page_selection

    monkeypatch.setattr(settings, "max_source_pages", 0)

    assert len(parse_page_selection("all", 350)) == 350
    assert len(_parse_watermark_pages("all", 350)) == 350


# Per-task policy table: tasks that rewrite, scan, or process every page of the input
# document budget total source pages against MAX_SOURCE_PAGES (including watermark/sign
# subset requests, because both still iterate and write every page of the document).
@pytest.mark.parametrize(
    ("endpoint", "data"),
    [
        ("/api/v1/compress", {"quality": "medium"}),
        ("/api/v1/compress", {"quality": "medium", "target_kb": "100"}),
        ("/api/v1/watermark", {"text": "TEST", "pages": "all"}),
        ("/api/v1/watermark", {"text": "TEST", "pages": "1-2"}),
        ("/api/v1/add-page-numbers", {"position": "bottom-center"}),
        ("/api/v1/rotate", {"rotation": "90"}),
        ("/api/v1/split", {"mode": "all"}),
        ("/api/v1/extract-text", {"export_txt": "false"}),
        ("/api/v1/pdf-to-docx", {}),
        ("/api/v1/ocr", {"language": "eng", "preprocess": "false"}),
        ("/api/v1/ocr", {"language": "eng", "preprocess": "true"}),
    ],
)
def test_source_budgeted_endpoints_reject_over_source_page_cap(client, monkeypatch, endpoint, data):
    monkeypatch.setattr(settings, "max_source_pages", 300)
    pdf_bytes = _make_blank_pages_pdf(350)

    response = client.post(
        endpoint,
        files={"file": ("blank.pdf", pdf_bytes, "application/pdf")},
        data=data,
    )

    assert response.status_code == 400, (
        f"{endpoint} returned {response.status_code}: {response.text}"
    )
    detail = response.json()["detail"]
    assert "350" in detail and "300" in detail


@pytest.mark.parametrize("pages", ["all", "1-2"])
def test_sign_endpoint_budgets_source_pages_even_for_subset(client, monkeypatch, pages):
    monkeypatch.setattr(settings, "max_source_pages", 300)
    pdf_bytes = _make_blank_pages_pdf(350)

    response = client.post(
        "/api/v1/sign",
        files={
            "file": ("blank.pdf", pdf_bytes, "application/pdf"),
            "signature": ("sig.png", make_png(), "image/png"),
        },
        data={"pages": pages},
    )

    assert response.status_code == 400, response.text
    detail = response.json()["detail"]
    assert "350" in detail and "300" in detail


def test_sign_endpoint_placements_budgets_source_pages(client, monkeypatch):
    import json

    monkeypatch.setattr(settings, "max_source_pages", 300)
    pdf_bytes = _make_blank_pages_pdf(350)
    placements = json.dumps(
        [{"type": "text", "page": 1, "cx": 50.0, "cy": 50.0, "text": "Approved"}]
    )

    response = client.post(
        "/api/v1/sign",
        files={"file": ("blank.pdf", pdf_bytes, "application/pdf")},
        data={"placements": placements},
    )

    assert response.status_code == 400, response.text
    detail = response.json()["detail"]
    assert "350" in detail and "300" in detail


# Per-task policy table: tasks whose work and output are proportional only to the selected
# pages (split custom mode, organize) allow small subsets on a >MAX_SOURCE_PAGES document
# while rejecting selections that exceed the cap.
@pytest.mark.parametrize(
    ("endpoint", "subset_data", "oversized_data"),
    [
        (
            "/api/v1/split",
            {"mode": "custom", "pages_spec": "1-2"},
            {"mode": "custom", "pages_spec": "all"},
        ),
        (
            "/api/v1/split",
            {"mode": "custom", "pages_spec": "1-2"},
            {"mode": "custom", "pages_spec": "1-350"},
        ),
        (
            "/api/v1/organize",
            {"page_order": "1-2"},
            {"page_order": "all"},
        ),
        (
            "/api/v1/organize",
            {"page_order": "1-2"},
            {"page_order": "1-350"},
        ),
    ],
)
def test_selection_budgeted_endpoints_allow_small_subset_on_huge_source(
    client, monkeypatch, endpoint, subset_data, oversized_data
):
    from pypdf import PdfReader

    monkeypatch.setattr(settings, "max_source_pages", 300)
    pdf_bytes = _make_blank_pages_pdf(350)

    ok = client.post(
        endpoint,
        files={"file": ("huge.pdf", pdf_bytes, "application/pdf")},
        data=subset_data,
    )
    assert ok.status_code == 200, f"{endpoint} subset failed: {ok.status_code}: {ok.text}"
    assert len(PdfReader(BytesIO(ok.content)).pages) == 2

    bad = client.post(
        endpoint,
        files={"file": ("huge.pdf", pdf_bytes, "application/pdf")},
        data=oversized_data,
    )
    assert bad.status_code == 400, f"{endpoint} oversized returned {bad.status_code}: {bad.text}"
    detail = bad.json()["detail"]
    assert "limit is 300" in detail


@pytest.mark.parametrize(
    "step",
    [
        {"tool": "compress", "options": {"level": "medium"}},
        {"tool": "watermark", "options": {"text": "TEST", "pages": "1-2"}},
    ],
)
def test_workflow_steps_enforce_source_page_cap(tmp_path, monkeypatch, step):
    from app.errors import InvalidRequest
    from app.tasks.pdf.workflow_engine import run_workflow

    monkeypatch.setattr(settings, "max_source_pages", 3)
    src = tmp_path / "over.pdf"
    src.write_bytes(_make_blank_pages_pdf(4))
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    with pytest.raises(InvalidRequest) as excinfo:
        run_workflow([str(src)], [step], str(out_dir))
    assert excinfo.value.http_status == 400
    assert "4" in excinfo.value.detail and "3" in excinfo.value.detail


# Per-task policy table: merge enforces one unified output-page budget (MAX_MERGE_PLAN_PAGES)
# across both no-plan and with-plan form shapes.
def test_merge_allows_multi_file_over_source_cap_and_subset_from_huge_source(client, monkeypatch):
    import json

    from pypdf import PdfReader

    monkeypatch.setattr(settings, "max_source_pages", 300)

    # No-plan multi-file merge (200 + 200 = 400 <= MAX_MERGE_PLAN_PAGES) succeeds.
    resp_no_plan = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", _make_blank_pages_pdf(200), "application/pdf")),
            ("files", ("b.pdf", _make_blank_pages_pdf(200), "application/pdf")),
        ],
    )
    assert resp_no_plan.status_code == 200, resp_no_plan.text
    assert len(PdfReader(BytesIO(resp_no_plan.content)).pages) == 400

    # With-plan subset from a >300-page source succeeds.
    plan = json.dumps([{"file": 0, "pages": "1-2"}, {"file": 1, "pages": "1"}])
    resp_plan = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("huge.pdf", _make_blank_pages_pdf(350), "application/pdf")),
            ("files", ("small.pdf", _make_blank_pages_pdf(1), "application/pdf")),
        ],
        data={"plan": plan},
    )
    assert resp_plan.status_code == 200, resp_plan.text
    assert len(PdfReader(BytesIO(resp_plan.content)).pages) == 3


def test_merge_unified_output_cap_boundary_both_modes(client, monkeypatch):
    import json

    from pypdf import PdfReader

    import app.tasks.pdf.merge_split as merge_split
    import app.tasks.pdf.pages_spec as pages_spec

    monkeypatch.setattr(merge_split, "MAX_MERGE_PLAN_PAGES", 5)
    monkeypatch.setattr(pages_spec, "MAX_MERGE_PLAN_PAGES", 5)

    # At boundary (5 pages): both no-plan and with-plan succeed.
    ok_no_plan = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", _make_blank_pages_pdf(3), "application/pdf")),
            ("files", ("b.pdf", _make_blank_pages_pdf(2), "application/pdf")),
        ],
    )
    assert ok_no_plan.status_code == 200, ok_no_plan.text
    assert len(PdfReader(BytesIO(ok_no_plan.content)).pages) == 5

    ok_plan = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", _make_blank_pages_pdf(3), "application/pdf")),
            ("files", ("b.pdf", _make_blank_pages_pdf(2), "application/pdf")),
        ],
        data={"plan": json.dumps([{"file": 0, "pages": "all"}, {"file": 1, "pages": "all"}])},
    )
    assert ok_plan.status_code == 200, ok_plan.text
    assert len(PdfReader(BytesIO(ok_plan.content)).pages) == 5

    # Over boundary (6 pages): both no-plan and with-plan return 400.
    bad_no_plan = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", _make_blank_pages_pdf(3), "application/pdf")),
            ("files", ("b.pdf", _make_blank_pages_pdf(3), "application/pdf")),
        ],
    )
    assert bad_no_plan.status_code == 400, bad_no_plan.text
    assert "5" in bad_no_plan.json()["detail"]

    bad_plan = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("a.pdf", _make_blank_pages_pdf(3), "application/pdf")),
            ("files", ("b.pdf", _make_blank_pages_pdf(3), "application/pdf")),
        ],
        data={"plan": json.dumps([{"file": 0, "pages": "all"}, {"file": 1, "pages": "all"}])},
    )
    assert bad_plan.status_code == 400, bad_plan.text
    assert "5" in bad_plan.json()["detail"]


@pytest.mark.parametrize(
    "plan_data",
    [
        {},
        {"plan": '[{"file": 0, "pages": "1"}, {"file": 1, "pages": "1"}]'},
    ],
)
def test_merge_rejects_encrypted_inputs_cleanly_in_both_modes(client, plan_data):
    response = client.post(
        "/api/v1/merge",
        files=[
            ("files", ("plain.pdf", _make_blank_pages_pdf(1), "application/pdf")),
            ("files", ("locked.pdf", _make_encrypted_pdf(1), "application/pdf")),
        ],
        data=plan_data,
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "ENCRYPTED_PDF"
    assert "unlock" in body["detail"].lower()


def test_ocr_source_page_validation_fails_closed_on_corrupt_and_encrypted(client, monkeypatch):
    import app.tasks.pdf.ocr as ocr_mod

    def fail_if_called(*args, **kwargs):
        raise AssertionError("ocrmypdf subprocess must not run when preflight validation fails")

    monkeypatch.setattr(ocr_mod, "run_tool", fail_if_called)

    # Corrupt PDF (valid %PDF- header so upload gate passes, unreadable by pypdf).
    corrupt_resp = client.post(
        "/api/v1/ocr",
        files={"file": ("corrupt.pdf", b"%PDF-1.4\nnot-a-valid-pdf-body", "application/pdf")},
        data={"language": "eng", "preprocess": "false"},
    )
    assert corrupt_resp.status_code == 422, corrupt_resp.text
    assert corrupt_resp.json()["code"] == "CORRUPT_PDF"
    assert "corrupt" in corrupt_resp.json()["detail"].lower()

    # User-password encrypted PDF.
    enc_resp = client.post(
        "/api/v1/ocr",
        files={"file": ("locked.pdf", _make_encrypted_pdf(1), "application/pdf")},
        data={"language": "eng", "preprocess": "false"},
    )
    assert enc_resp.status_code == 422, enc_resp.text
    assert enc_resp.json()["code"] == "ENCRYPTED_PDF"

    # Owner-only encrypted PDF (empty user password) must also fail closed, not bypass cap.
    owner_enc_resp = client.post(
        "/api/v1/ocr",
        files={
            "file": (
                "owner_locked.pdf",
                _make_encrypted_pdf(1, user_password="", owner_password="owner"),
                "application/pdf",
            )
        },
        data={"language": "eng", "preprocess": "false"},
    )
    assert owner_enc_resp.status_code == 422, owner_enc_resp.text
    assert owner_enc_resp.json()["code"] == "ENCRYPTED_PDF"


def test_source_page_cap_zero_disables_task_enforcement(client, monkeypatch):
    monkeypatch.setattr(settings, "max_source_pages", 0)
    pdf_bytes = _make_blank_pages_pdf(5)

    response = client.post(
        "/api/v1/rotate",
        files={"file": ("small.pdf", pdf_bytes, "application/pdf")},
        data={"rotation": "90"},
    )

    assert response.status_code == 200, response.text


def test_sync_tasks_clean_up_input_when_budget_exceeded(tmp_path, monkeypatch):
    import app.tasks.pdf.merge_split as merge_split
    from app.errors import InvalidRequest
    from app.limits import SourceBudgetExceeded
    from app.tasks.pdf import (
        add_page_numbers_task,
        compress_pdf_task,
        extract_text_task,
        merge_pdfs_task,
        ocr_pdf_task,
        pdf_to_docx_task,
        preprocess_ocr_task,
        rotate_pdf_task,
        sign_pdf_task,
        split_pdf_task,
        watermark_pdf_task,
    )

    monkeypatch.setattr(settings, "max_source_pages", 2)
    monkeypatch.setattr(merge_split, "MAX_MERGE_PLAN_PAGES", 2)
    three_pages = _make_blank_pages_pdf(3)

    sig_path = tmp_path / "sig.png"
    sig_path.write_bytes(make_png())

    single_file_calls = [
        lambda p: compress_pdf_task(str(p), "medium"),
        lambda p: watermark_pdf_task(str(p), "TEST", pages="1"),
        lambda p: add_page_numbers_task(str(p)),
        lambda p: rotate_pdf_task(str(p), 90),
        lambda p: split_pdf_task(str(p), "all", ""),
        lambda p: extract_text_task(str(p), False),
        lambda p: pdf_to_docx_task(str(p)),
        lambda p: ocr_pdf_task(str(p)),
        lambda p: preprocess_ocr_task(str(p)),
    ]

    for idx, call in enumerate(single_file_calls):
        path = tmp_path / f"over_{idx}.pdf"
        path.write_bytes(three_pages)
        with pytest.raises(SourceBudgetExceeded) as excinfo:
            call(path)
        assert excinfo.value.http_status == 400
        assert not path.exists()

    sign_pdf = tmp_path / "over_sign.pdf"
    sign_pdf.write_bytes(three_pages)
    with pytest.raises(SourceBudgetExceeded) as excinfo:
        sign_pdf_task(str(sign_pdf), str(sig_path), pages="1")
    assert excinfo.value.http_status == 400
    assert not sign_pdf.exists() and not sig_path.exists()

    p1 = tmp_path / "merge_a.pdf"
    p2 = tmp_path / "merge_b.pdf"
    p1.write_bytes(_make_blank_pages_pdf(2))
    p2.write_bytes(_make_blank_pages_pdf(1))
    with pytest.raises(InvalidRequest) as excinfo:
        merge_pdfs_task([str(p1), str(p2)])
    assert excinfo.value.http_status == 400
    assert not p1.exists() and not p2.exists()

    enc1 = tmp_path / "merge_enc_a.pdf"
    enc2 = tmp_path / "merge_enc_b.pdf"
    enc1.write_bytes(_make_blank_pages_pdf(1))
    enc2.write_bytes(_make_encrypted_pdf(1))
    with pytest.raises(InvalidRequest) as excinfo:
        merge_pdfs_task([str(enc1), str(enc2)])
    assert excinfo.value.http_status == 422
    assert not enc1.exists() and not enc2.exists()


# --- per-page pixel budget & Poppler timeout ------------------------------------------


def _make_blank_pdf(dimensions_pt: list[tuple[float, float]]) -> bytes:
    from pypdf import PdfWriter

    writer = PdfWriter()
    for width, height in dimensions_pt:
        writer.add_blank_page(width=width, height=height)
    buf = BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_validate_render_page_pixels_accepts_standard_sizes_at_300_dpi():
    # A4 (~8.7 MP), Letter (~8.4 MP), Legal (~10.7 MP) all pass at 300 DPI.
    validate_render_page_pixels(595.28, 841.89, 300)
    validate_render_page_pixels(612, 792, 300)
    validate_render_page_pixels(612, 1008, 300)


def test_validate_render_page_pixels_rejects_oversized_page():
    with pytest.raises(RenderBudgetExceeded) as excinfo:
        validate_render_page_pixels(14400, 14400, 300, page_number=1)

    assert excinfo.value.http_status == 400
    detail = str(excinfo.value).lower()
    assert "dpi" in detail
    assert f"{MAX_RENDER_PAGE_PIXELS:,}" in str(excinfo.value)


def test_validate_render_page_pixels_zero_disables_cap():
    validate_render_page_pixels(14400, 14400, 300, max_pixels=0)


def test_validate_pdf_page_pixels_uses_max_of_mediabox_and_cropbox():
    from pypdf import PdfWriter
    from pypdf.generic import RectangleObject

    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    page.cropbox = RectangleObject((0, 0, 14400, 14400))

    with pytest.raises(RenderBudgetExceeded) as excinfo:
        validate_pdf_page_pixels(page, 300, page_number=1)

    assert excinfo.value.http_status == 400


@pytest.mark.parametrize(
    "page",
    [
        # Non-numeric box dimension.
        type(
            "P",
            (),
            {
                "mediabox": type("B", (), {"width": "wide", "height": 10})(),
                "cropbox": None,
                "user_unit": 1.0,
            },
        )(),
        # Non-numeric /UserUnit.
        type(
            "P",
            (),
            {
                "mediabox": type("B", (), {"width": 612, "height": 792})(),
                "cropbox": None,
                "user_unit": "abc",
            },
        )(),
        # Box dimension present but missing .height.
        type(
            "P",
            (),
            {"mediabox": type("B", (), {"width": 612})(), "cropbox": None, "user_unit": 1.0},
        )(),
    ],
)
def test_validate_pdf_page_pixels_malformed_geometry_answers_400(page):
    # Crafted non-numeric/missing box or /UserUnit values are bad input (400),
    # never a bare ValueError/TypeError escaping as a 500.
    with pytest.raises(InvalidRequest) as excinfo:
        validate_pdf_page_pixels(page, 300, page_number=1)
    assert excinfo.value.http_status == 400


def test_validate_render_page_pixels_non_finite_answers_400():
    with pytest.raises(InvalidRequest):
        validate_render_page_pixels(float("nan"), 792, 300)
    with pytest.raises(InvalidRequest):
        validate_render_page_pixels(612, 792, "high")


def test_rasterise_helper_empty_render_answers_400(tmp_path, monkeypatch):
    # The shared helper replaced office_tasks' private render wrapper (#29): a
    # Poppler result with no images for the selected page must answer 400, not
    # leak into a read of an output path that was never written.
    from app.tasks.pdf import rasterise as rasterise_mod

    monkeypatch.setattr(rasterise_mod, "convert_from_path", lambda *a, **k: [])
    path = tmp_path / "converted.pdf"
    path.write_bytes(_make_blank_pdf([(612, 792)]))
    with pytest.raises(InvalidRequest):
        rasterise_mod.rasterise_pdf_to_images(
            str(path),
            "png",
            150,
            tmp_dir=str(tmp_path),
            pages="1",
            original_filename="deck.pdf",
            budget_unit="pages",
        )


def test_pdf_to_images_task_rejects_oversized_mediabox_before_poppler(tmp_path, monkeypatch):
    from app.tasks.pdf import rasterise as rasterise_mod

    called = False

    def spy_convert(*args, **kwargs):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(rasterise_mod, "convert_from_path", spy_convert)

    path = tmp_path / "oversized.pdf"
    path.write_bytes(_make_blank_pdf([(14400, 14400)]))

    with pytest.raises(RenderBudgetExceeded) as excinfo:
        pdf_to_images_task(str(path), "png", 300, pages="1")

    assert excinfo.value.http_status == 400
    assert not called
    assert not path.exists()


def test_pdf_to_images_endpoint_rejects_oversized_mediabox_before_poppler(client, monkeypatch):
    from app.tasks.pdf import rasterise as rasterise_mod

    called = False

    def spy_convert(*args, **kwargs):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(rasterise_mod, "convert_from_path", spy_convert)

    oversized_pdf = _make_blank_pdf([(14400, 14400)])
    response = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("oversized.pdf", oversized_pdf, "application/pdf")},
        data={"format": "png", "dpi": "300", "pages": "1"},
    )

    assert response.status_code == 400
    assert "dpi" in response.json()["detail"].lower()
    assert not called


def test_pdf_to_images_task_maps_poppler_timeout_to_504(tmp_path, monkeypatch):
    from pdf2image.exceptions import PDFPopplerTimeoutError

    from app.tasks.pdf import rasterise as rasterise_mod

    seen_timeouts: list[int | None] = []

    def timeout_convert(*args, **kwargs):
        seen_timeouts.append(kwargs.get("timeout"))
        raise PDFPopplerTimeoutError("Run poppler timeout.")

    monkeypatch.setattr(rasterise_mod, "convert_from_path", timeout_convert)

    path = tmp_path / "slow.pdf"
    path.write_bytes(_make_blank_pdf([(612, 792)]))

    with pytest.raises(DomainError) as excinfo:
        pdf_to_images_task(str(path), "png", 150, pages="1")

    assert excinfo.value.http_status == 504
    assert excinfo.value.detail == SUBPROCESS_TIMEOUT_MESSAGE
    assert len(seen_timeouts) == 1
    assert seen_timeouts[0] is not None and 0 < seen_timeouts[0] <= SUBPROCESS_TIMEOUT
    assert not path.exists()


def test_pdf_to_images_endpoint_maps_poppler_timeout_to_504(client, monkeypatch):
    from pdf2image.exceptions import PDFPopplerTimeoutError

    from app.tasks.pdf import rasterise as rasterise_mod

    def timeout_convert(*args, **kwargs):
        raise PDFPopplerTimeoutError("Run poppler timeout.")

    monkeypatch.setattr(rasterise_mod, "convert_from_path", timeout_convert)

    response = client.post(
        "/api/v1/pdf-to-images",
        files={"file": ("slow.pdf", _make_blank_pdf([(612, 792)]), "application/pdf")},
        data={"format": "png", "dpi": "150", "pages": "1"},
    )

    assert response.status_code == 504
    assert response.json()["detail"] == SUBPROCESS_TIMEOUT_MESSAGE


def test_rasterise_helper_rejects_oversized_mediabox_before_poppler(tmp_path, monkeypatch):
    # Office image tasks delegate to rasterise_pdf_to_images (#29), so the
    # per-page pixel budget lives in the shared helper.
    from app.tasks.pdf import rasterise as rasterise_mod

    called = False

    def spy_convert(*args, **kwargs):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(rasterise_mod, "convert_from_path", spy_convert)

    path = tmp_path / "oversized_office.pdf"
    path.write_bytes(_make_blank_pdf([(14400, 14400)]))

    with pytest.raises(RenderBudgetExceeded) as excinfo:
        rasterise_mod.rasterise_pdf_to_images(
            str(path), "png", 300, tmp_dir=str(tmp_path), pages="all", budget_unit="pages"
        )

    assert excinfo.value.http_status == 400
    assert not called


def test_rasterise_helper_maps_poppler_timeout_to_504(tmp_path, monkeypatch):
    from pdf2image.exceptions import PDFPopplerTimeoutError

    from app.tasks.pdf import rasterise as rasterise_mod

    seen_timeouts: list[int | None] = []

    def timeout_convert(*args, **kwargs):
        seen_timeouts.append(kwargs.get("timeout"))
        raise PDFPopplerTimeoutError("Run poppler timeout.")

    monkeypatch.setattr(rasterise_mod, "convert_from_path", timeout_convert)

    path = tmp_path / "slow_office.pdf"
    path.write_bytes(_make_blank_pdf([(612, 792)]))

    with pytest.raises(DomainError) as excinfo:
        rasterise_mod.rasterise_pdf_to_images(
            str(path), "png", 150, tmp_dir=str(tmp_path), pages="all", budget_unit="slides"
        )

    assert excinfo.value.http_status == 504
    assert excinfo.value.detail == SUBPROCESS_TIMEOUT_MESSAGE
    assert len(seen_timeouts) == 1
    assert seen_timeouts[0] is not None and 0 < seen_timeouts[0] <= SUBPROCESS_TIMEOUT


def test_office_render_selected_pages_chunks_all_and_closes_images(tmp_path, monkeypatch):
    import zipfile

    from PIL import Image

    from app.tasks import office_tasks
    from app.tasks.pdf import rasterise as rasterise_mod

    calls: list[tuple[int, int, int | None]] = []
    closed_flags: list[bool] = []

    class TrackingImage:
        def __init__(self) -> None:
            self._img = Image.new("RGB", (8, 8), (10, 20, 30))
            self._idx = len(closed_flags)
            closed_flags.append(False)

        def save(self, fp, format=None):
            self._img.save(fp, format=format)

        def close(self):
            closed_flags[self._idx] = True
            self._img.close()

    def fake_convert(pdf_path, dpi=200, first_page=None, last_page=None, timeout=None, **kwargs):
        calls.append((first_page, last_page, timeout))
        return [TrackingImage() for _ in range(last_page - first_page + 1)]

    monkeypatch.setattr(rasterise_mod, "convert_from_path", fake_convert)

    converted_pdf = tmp_path / "converted.pdf"
    converted_pdf.write_bytes(_make_blank_pdf([(612, 792)] * 25))
    docx_input = tmp_path / "input.docx"
    docx_input.write_bytes(b"placeholder")

    monkeypatch.setattr(
        office_tasks, "_convert_docx_or_pptx_to_pdf", lambda *_args, **_kwargs: str(converted_pdf)
    )

    artifact = office_tasks.docx_to_images_task(
        str(docx_input), "png", 150, original_filename="deck.docx", pages="all"
    )
    data, download_name = artifact

    assert download_name == "images_deck.zip"
    assert [(first, last) for first, last, _ in calls] == [(1, 10), (11, 20), (21, 25)]
    assert all(t is not None and 0 < t <= SUBPROCESS_TIMEOUT for _, _, t in calls)
    assert len(closed_flags) == 25 and all(closed_flags)
    artifact.cleanup()
    with zipfile.ZipFile(BytesIO(data)) as zf:
        assert len(zf.namelist()) == 25
        assert "page_1.png" in zf.namelist()
        assert "page_25.png" in zf.namelist()
    assert not docx_input.exists()
    assert not converted_pdf.exists()


# --- streaming responses --------------------------------------------------------------
