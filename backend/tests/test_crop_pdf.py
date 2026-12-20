"""Unit and API tests for lossless PDF CropBox cropping."""

import io
import os
import uuid

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import RectangleObject

from app.errors import InvalidRequest
from app.middleware import LANE_LIGHT, classify_api_lane
from app.tasks.common import ensure_tmp_dir
from app.tasks.pdf import crop_pdf_task


def _make_pdf(
    pages: list[tuple[float, float]] | None = None,
    *,
    rotation: int = 0,
    cropbox: tuple[float, float, float, float] | None = None,
    trimbox: tuple[float, float, float, float] | None = None,
    bleedbox: tuple[float, float, float, float] | None = None,
    artbox: tuple[float, float, float, float] | None = None,
) -> bytes:
    from reportlab.pdfgen import canvas

    dims = pages or [(600, 800)]
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    for idx, (w, h) in enumerate(dims, start=1):
        c.setPageSize((w, h))
        c.setFont("Helvetica", 12)
        c.drawString(50, h - 50, f"Vector text page {idx}")
        c.showPage()
    c.save()

    reader = PdfReader(io.BytesIO(buf.getvalue()))
    writer = PdfWriter()
    for page in reader.pages:
        if rotation:
            page.rotate(rotation)
        if cropbox is not None:
            page.cropbox = RectangleObject(cropbox)
        if trimbox is not None:
            page.trimbox = RectangleObject(trimbox)
        if bleedbox is not None:
            page.bleedbox = RectangleObject(bleedbox)
        if artbox is not None:
            page.artbox = RectangleObject(artbox)
        writer.add_page(page)

    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _make_encrypted_pdf(password: str = "secret") -> bytes:
    reader = PdfReader(io.BytesIO(_make_pdf([(400, 500)])))
    writer = PdfWriter()
    writer.add_page(reader.pages[0])
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _run_task(
    pdf_bytes: bytes,
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    pages: str = "all",
    original_filename: str = "report.pdf",
) -> tuple[bytes, str]:
    tmp_dir = ensure_tmp_dir()
    path = os.path.join(tmp_dir, f"test_crop_{uuid.uuid4()}.pdf")
    with open(path, "wb") as f:
        f.write(pdf_bytes)
    artifact = crop_pdf_task(
        path,
        x0,
        y0,
        x1,
        y1,
        pages=pages,
        original_filename=original_filename,
    )
    try:
        return artifact.read_bytes(), artifact.download_name
    finally:
        artifact.cleanup()


def _box_tuple(box) -> tuple[float, float, float, float]:
    return (float(box.left), float(box.bottom), float(box.right), float(box.top))


def test_crop_0_degree_preserves_vector_text_and_sets_cropbox():
    # Visual top-left origin: x0=0.1, y0=0.2, x1=0.9, y1=0.7 on 600x800 page.
    # PDF user space: x in [60, 540], y in [800 - 560, 800 - 160] = [240, 640].
    data, name = _run_task(_make_pdf([(600, 800)]), 0.1, 0.2, 0.9, 0.7)
    assert name == "cropped_report.pdf"

    page = PdfReader(io.BytesIO(data)).pages[0]
    assert _box_tuple(page.cropbox) == pytest.approx((60.0, 240.0, 540.0, 640.0), abs=0.01)
    assert _box_tuple(page.mediabox) == pytest.approx((0.0, 0.0, 600.0, 800.0), abs=0.01)
    assert "Vector text page 1" in (page.extract_text() or "")


@pytest.mark.parametrize(
    ("rotation", "expected"),
    [
        # 600x800 base box, visual rect x0=0.1, y0=0.2, x1=0.8, y1=0.7
        # rot=0:   x=[60, 480],   y=[800-560=240, 800-160=640]
        (0, (60.0, 240.0, 480.0, 640.0)),
        # rot=90:  x=[0.2*600=120, 0.7*600=420], y=[0.1*800=80, 0.8*800=640]
        (90, (120.0, 80.0, 420.0, 640.0)),
        # rot=180: x=[600-480=120, 600-60=540],  y=[0.2*800=160, 0.7*800=560]
        (180, (120.0, 160.0, 540.0, 560.0)),
        # rot=270: x=[600-420=180, 600-120=480], y=[800-640=160, 800-80=720]
        (270, (180.0, 160.0, 480.0, 720.0)),
    ],
)
def test_crop_handles_all_page_rotations(rotation, expected):
    data, _ = _run_task(_make_pdf([(600, 800)], rotation=rotation), 0.1, 0.2, 0.8, 0.7)
    page = PdfReader(io.BytesIO(data)).pages[0]
    assert page.rotation % 360 == rotation
    assert _box_tuple(page.cropbox) == pytest.approx(expected, abs=0.01)


def test_crop_respects_nonzero_cropbox_origin_and_clamps_print_boxes():
    # Existing CropBox is [100, 100, 500, 700] (400x600) inside MediaBox [0, 0, 600, 800].
    # Visual crop [0.1, 0.1, 0.9, 0.9] -> [140, 160, 460, 640].
    pdf = _make_pdf(
        [(600, 800)],
        cropbox=(100, 100, 500, 700),
        trimbox=(50, 50, 550, 750),
        bleedbox=(20, 20, 580, 780),
        artbox=(150, 200, 450, 600),
    )
    data, _ = _run_task(pdf, 0.1, 0.1, 0.9, 0.9)
    page = PdfReader(io.BytesIO(data)).pages[0]

    assert _box_tuple(page.cropbox) == pytest.approx((140.0, 160.0, 460.0, 640.0), abs=0.01)
    assert _box_tuple(page.trimbox) == pytest.approx((140.0, 160.0, 460.0, 640.0), abs=0.01)
    assert _box_tuple(page.bleedbox) == pytest.approx((140.0, 160.0, 460.0, 640.0), abs=0.01)
    # ArtBox was already strictly inside the new CropBox so it stays intact.
    assert _box_tuple(page.artbox) == pytest.approx((150.0, 200.0, 450.0, 600.0), abs=0.01)


def test_crop_applies_to_selected_pages_only():
    pdf = _make_pdf([(600, 800), (600, 800), (600, 800)])
    data, _ = _run_task(pdf, 0.1, 0.1, 0.9, 0.9, pages="2")
    reader = PdfReader(io.BytesIO(data))
    assert len(reader.pages) == 3

    # Pages 1 and 3 stay full size; page 2 is cropped.
    assert _box_tuple(reader.pages[0].cropbox) == pytest.approx((0.0, 0.0, 600.0, 800.0), abs=0.01)
    assert _box_tuple(reader.pages[1].cropbox) == pytest.approx(
        (60.0, 80.0, 540.0, 720.0), abs=0.01
    )
    assert _box_tuple(reader.pages[2].cropbox) == pytest.approx((0.0, 0.0, 600.0, 800.0), abs=0.01)


def test_crop_page_range_selection():
    pdf = _make_pdf([(600, 800)] * 4)
    data, _ = _run_task(pdf, 0.1, 0.1, 0.9, 0.9, pages="1, 3-4")
    reader = PdfReader(io.BytesIO(data))
    assert _box_tuple(reader.pages[0].cropbox) == pytest.approx(
        (60.0, 80.0, 540.0, 720.0), abs=0.01
    )
    assert _box_tuple(reader.pages[1].cropbox) == pytest.approx((0.0, 0.0, 600.0, 800.0), abs=0.01)
    assert _box_tuple(reader.pages[2].cropbox) == pytest.approx(
        (60.0, 80.0, 540.0, 720.0), abs=0.01
    )
    assert _box_tuple(reader.pages[3].cropbox) == pytest.approx(
        (60.0, 80.0, 540.0, 720.0), abs=0.01
    )


def test_crop_rejects_too_small_box_below_18pt():
    # 600 * 0.02 = 12 pt < 18 pt minimum
    with pytest.raises(InvalidRequest, match="18 points"):
        _run_task(_make_pdf([(600, 800)]), 0.49, 0.1, 0.51, 0.9)


def test_crop_rejects_disjoint_existing_cropbox():
    # Existing CropBox entirely outside the MediaBox: refuse rather than silently
    # widening the crop to the full MediaBox (preview is cropbox-aware).
    pdf = _make_pdf([(600, 800)], cropbox=(700, 900, 900, 1200))
    with pytest.raises(InvalidRequest, match="invalid page bounds") as excinfo:
        _run_task(pdf, 0.1, 0.1, 0.9, 0.9)
    detail = str(excinfo.value)
    assert "CropBox" not in detail
    assert "MediaBox" not in detail


def test_crop_drops_disjoint_trimbox_instead_of_expanding():
    # TrimBox wholly outside the new crop is dropped, not expanded to the crop rect.
    pdf = _make_pdf(
        [(600, 800)],
        trimbox=(0, 0, 50, 50),
        artbox=(150, 200, 450, 600),
    )
    data, _ = _run_task(pdf, 0.25, 0.25, 0.75, 0.75)
    reader = PdfReader(io.BytesIO(data))
    page = reader.pages[0]
    assert "/TrimBox" not in page
    # ArtBox inside the new crop is preserved.
    assert _box_tuple(page.artbox) == pytest.approx((150.0, 200.0, 450.0, 600.0), abs=0.01)


def test_crop_rejects_encrypted_pdf():
    with pytest.raises(InvalidRequest) as exc_info:
        _run_task(_make_encrypted_pdf(), 0.1, 0.1, 0.9, 0.9)
    assert exc_info.value.code == "ENCRYPTED_PDF"


def test_crop_endpoint_streams_valid_pdf_and_uses_light_lane(client):
    assert classify_api_lane("/api/v1/crop") == LANE_LIGHT
    assert classify_api_lane("/api/crop") == LANE_LIGHT

    response = client.post(
        "/api/v1/crop",
        files={"file": ("scan.pdf", _make_pdf([(600, 800), (600, 800)]), "application/pdf")},
        data={"x0": "0.1", "y0": "0.1", "x1": "0.9", "y1": "0.9", "pages": "all"},
    )
    assert response.status_code == 200, response.text
    assert "content-length" not in response.headers
    assert 'filename="cropped_scan.pdf"' in response.headers.get("content-disposition", "")

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2
    assert _box_tuple(reader.pages[0].cropbox) == pytest.approx(
        (60.0, 80.0, 540.0, 720.0), abs=0.01
    )


@pytest.mark.parametrize(
    "data",
    [
        # Inverted X
        {"x0": "0.8", "y0": "0.1", "x1": "0.2", "y1": "0.9", "pages": "all"},
        # Zero area Y
        {"x0": "0.1", "y0": "0.5", "x1": "0.9", "y1": "0.5", "pages": "all"},
        # Out of [0, 1] bounds
        {"x0": "-0.1", "y0": "0.1", "x1": "0.9", "y1": "0.9", "pages": "all"},
        {"x0": "0.1", "y0": "0.1", "x1": "1.2", "y1": "0.9", "pages": "all"},
        # NaN
        {"x0": "nan", "y0": "0.1", "x1": "0.9", "y1": "0.9", "pages": "all"},
        # Out-of-range page
        {"x0": "0.1", "y0": "0.1", "x1": "0.9", "y1": "0.9", "pages": "5"},
        # Malformed page range
        {"x0": "0.1", "y0": "0.1", "x1": "0.9", "y1": "0.9", "pages": "abc"},
    ],
)
def test_crop_endpoint_rejects_invalid_bounds_and_pages(client, data):
    response = client.post(
        "/api/v1/crop",
        files={"file": ("doc.pdf", _make_pdf([(600, 800)]), "application/pdf")},
        data=data,
    )
    assert response.status_code == 400, response.text
    body = response.json()
    assert body.get("detail")
    assert "Traceback" not in body["detail"]
