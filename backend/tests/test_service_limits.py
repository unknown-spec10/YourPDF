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
        type("P", (), {"mediabox": type("B", (), {"width": "wide", "height": 10})(), "cropbox": None, "user_unit": 1.0})(),
        # Non-numeric /UserUnit.
        type("P", (), {"mediabox": type("B", (), {"width": 612, "height": 792})(), "cropbox": None, "user_unit": "abc"})(),
        # Box dimension present but missing .height.
        type("P", (), {"mediabox": type("B", (), {"width": 612})(), "cropbox": None, "user_unit": 1.0})(),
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


