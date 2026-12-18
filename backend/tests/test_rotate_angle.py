"""Arbitrary-angle PDF rotation tests.

Fast path (multiple of 90) keeps the /Rotate behavior; any other angle
rotates content onto a resized page whose box follows the corner math.
Endpoint validation (0 and >360 rejected) is covered via the test client.
"""

import io
import json
import math
import os
import uuid

import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.tasks.common import ensure_tmp_dir
from app.tasks.pdf import rotate_pdf_task


def _expected_box(w: float, h: float, theta: float) -> tuple[float, float]:
    rad = math.radians(theta)
    cos_a, sin_a = math.cos(rad), math.sin(rad)
    xs = [x * cos_a + y * sin_a for x, y in ((0, 0), (w, 0), (w, h), (0, h))]
    ys = [-x * sin_a + y * cos_a for x, y in ((0, 0), (w, 0), (w, h), (0, h))]
    return round(max(xs) - min(xs), 3), round(max(ys) - min(ys), 3)


def _make_content_pdf(w: float = 612, h: float = 792) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(w, h))
    c.setFont("Helvetica", 12)
    c.drawString(50, h - 50, "Hello rotation content")
    c.drawString(50, h - 70, "Second line of content for extraction checks.")
    c.save()
    return buf.getvalue()


def _make_multipage_pdf(pages: list[tuple[float, float]]) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    for idx, (w, h) in enumerate(pages, start=1):
        c.setPageSize((w, h))
        c.setFont("Helvetica", 12)
        c.drawString(40, h - 40, f"Page {idx} content")
        c.showPage()
    c.save()
    return buf.getvalue()


def _make_encrypted_pdf(password: str = "secret") -> bytes:
    reader = PdfReader(io.BytesIO(_make_content_pdf(200, 300)))
    writer = PdfWriter()
    writer.add_page(reader.pages[0])
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _run_task(
    pdf_bytes: bytes,
    rotation: float | None = None,
    page_rotations: str | dict | None = None,
):
    tmp_dir = ensure_tmp_dir()
    path = os.path.join(tmp_dir, f"test_rotate_{uuid.uuid4()}.pdf")
    with open(path, "wb") as f:
        f.write(pdf_bytes)
    artifact = rotate_pdf_task(
        path,
        rotation,
        original_filename="doc.pdf",
        page_rotations=page_rotations,
    )
    try:
        return artifact.read_bytes(), artifact.download_name
    finally:
        artifact.cleanup()


def _page_dims(page) -> tuple[float, float]:
    box = page.mediabox
    return float(box.width), float(box.height)


@pytest.mark.parametrize("angle", [90, 180, 270])
def test_multiples_of_90_use_fast_path(angle):
    data, name = _run_task(_make_content_pdf(200, 300), angle)
    assert "rotated_doc" in name
    page = PdfReader(io.BytesIO(data)).pages[0]
    assert page.rotation == angle
    # Raw box untouched (transform path would have resized it to 300x200).
    w, h = _page_dims(page)
    assert (w, h) == pytest.approx((200, 300))


def test_37_degree_box_math_and_content():
    data, _ = _run_task(_make_content_pdf(), 37)
    page = PdfReader(io.BytesIO(data)).pages[0]
    exp_w, exp_h = _expected_box(612, 792, 37)
    w, h = _page_dims(page)
    assert w == pytest.approx(exp_w, abs=0.5)
    assert h == pytest.approx(exp_h, abs=0.5)
    assert page.rotation == 0
    assert (page.extract_text() or "").strip() != ""


def test_12_5_degrees_works():
    data, _ = _run_task(_make_content_pdf(), 12.5)
    page = PdfReader(io.BytesIO(data)).pages[0]
    exp_w, exp_h = _expected_box(612, 792, 12.5)
    w, h = _page_dims(page)
    assert w == pytest.approx(exp_w, abs=0.5)
    assert h == pytest.approx(exp_h, abs=0.5)


def test_negative_45_matches_315():
    page_neg = PdfReader(io.BytesIO(_run_task(_make_content_pdf(), -45)[0])).pages[0]
    page_pos = PdfReader(io.BytesIO(_run_task(_make_content_pdf(), 315)[0])).pages[0]
    wn, hn = _page_dims(page_neg)
    wp, hp = _page_dims(page_pos)
    assert wn == pytest.approx(wp, abs=0.01)
    assert hn == pytest.approx(hp, abs=0.01)


def test_prerotated_page_folds_existing_rotation():
    reader = PdfReader(io.BytesIO(_make_content_pdf()))
    writer = PdfWriter()
    page = reader.pages[0]
    page.rotate(90)
    writer.add_page(page)
    buf = io.BytesIO()
    writer.write(buf)

    data, _ = _run_task(buf.getvalue(), 45)
    out = PdfReader(io.BytesIO(data)).pages[0]
    exp_w, exp_h = _expected_box(612, 792, 135)
    w, h = _page_dims(out)
    assert w == pytest.approx(exp_w, abs=0.5)
    assert h == pytest.approx(exp_h, abs=0.5)
    assert out.rotation == 0


def _pdf_file(name: str = "doc.pdf") -> dict:
    return {"file": (name, _make_content_pdf(200, 300), "application/pdf")}


def test_endpoint_zero_rejected(client):
    response = client.post("/api/rotate", files=_pdf_file(), data={"rotation": "0"})
    assert response.status_code == 400
    assert "non-zero" in response.json()["detail"]


def test_endpoint_405_rejected(client):
    response = client.post("/api/rotate", files=_pdf_file(), data={"rotation": "405"})
    assert response.status_code == 400


def test_endpoint_arbitrary_angle_roundtrip(client):
    response = client.post("/api/rotate", files=_pdf_file(), data={"rotation": "37"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1


@pytest.mark.parametrize("angle", ["360", "-360", "0.0"])
def test_endpoint_full_turn_and_zero_rejected(client, angle):
    response = client.post("/api/rotate", files=_pdf_file(), data={"rotation": angle})
    assert response.status_code == 400
    assert "non-zero" in response.json()["detail"]


def test_endpoint_requires_rotation_or_page_rotations(client):
    response = client.post("/api/rotate", files=_pdf_file())
    assert response.status_code == 400


def test_per_page_mixed_angles_and_unchanged_pages(client):
    pdf_bytes = _make_multipage_pdf([(200, 300), (200, 300), (200, 300), (200, 300)])
    page_rotations = json.dumps({"1": 0, "2": 90, "3": 15, "4": 270})
    response = client.post(
        "/api/rotate",
        files={"file": ("multi.pdf", pdf_bytes, "application/pdf")},
        data={"page_rotations": page_rotations},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 4

    # Page 1: 0° copied unchanged
    assert reader.pages[0].rotation == 0
    assert _page_dims(reader.pages[0]) == pytest.approx((200, 300))

    # Page 2: 90° fast path
    assert reader.pages[1].rotation == 90
    assert _page_dims(reader.pages[1]) == pytest.approx((200, 300))

    # Page 3: 15° arbitrary transform path
    exp_w, exp_h = _expected_box(200, 300, 15)
    assert reader.pages[2].rotation == 0
    assert _page_dims(reader.pages[2]) == pytest.approx((exp_w, exp_h), abs=0.5)

    # Page 4: 270° fast path
    assert reader.pages[3].rotation == 270
    assert _page_dims(reader.pages[3]) == pytest.approx((200, 300))


def test_per_page_omitted_pages_stay_unchanged():
    pdf_bytes = _make_multipage_pdf([(200, 300), (300, 200), (200, 300)])
    data, _ = _run_task(pdf_bytes, rotation=None, page_rotations=json.dumps({"2": 180}))
    reader = PdfReader(io.BytesIO(data))
    assert reader.pages[0].rotation == 0
    assert reader.pages[1].rotation == 180
    assert reader.pages[2].rotation == 0


@pytest.mark.parametrize(
    "bad_payload",
    [
        "not-json",
        "[]",
        "{}",
        json.dumps({"0": 90}),
        json.dumps({"3": 90}),
        json.dumps({"-1": 90}),
        json.dumps({"+1": 90}),
        json.dumps({"١": 90}),
        json.dumps({"1": 360}),
        json.dumps({"1": -360}),
        json.dumps({"1": True}),
        json.dumps({"1": "90"}),
        json.dumps({"1": 0, "2": 0}),
    ],
)
def test_endpoint_invalid_page_rotations_rejected(client, bad_payload):
    pdf_bytes = _make_multipage_pdf([(200, 300), (200, 300)])
    response = client.post(
        "/api/rotate",
        files={"file": ("multi.pdf", pdf_bytes, "application/pdf")},
        data={"page_rotations": bad_payload},
    )
    assert response.status_code == 400


def test_task_rejects_non_finite_page_rotation():
    pdf_bytes = _make_multipage_pdf([(200, 300)])
    with pytest.raises(InvalidRequest):
        _run_task(pdf_bytes, rotation=None, page_rotations={1: float("nan")})


def test_endpoint_encrypted_pdf_returns_422(client):
    enc_bytes = _make_encrypted_pdf("secret")
    response = client.post(
        "/api/rotate",
        files={"file": ("locked.pdf", enc_bytes, "application/pdf")},
        data={"rotation": "90"},
    )
    assert response.status_code == 422
    body = response.json()
    assert body.get("code") == "ENCRYPTED_PDF"


def test_endpoint_corrupt_pdf_returns_400(client):
    response = client.post(
        "/api/rotate",
        files={"file": ("broken.pdf", b"%PDF-1.4\ngarbage", "application/pdf")},
        data={"rotation": "90"},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "CORRUPT_PDF"


@pytest.mark.parametrize("raw", [None, "", "   ", "\t\n"])
def test_parse_page_rotations_none_and_blank_return_none(raw):
    from app.tasks.pdf.pages_spec import parse_page_rotations

    assert parse_page_rotations(raw, total_pages=5) is None


def test_parse_page_rotations_enforces_entry_cap(monkeypatch):
    from app.tasks.pdf import pages_spec

    monkeypatch.setattr(pages_spec, "source_page_cap", lambda: 2)
    assert pages_spec.parse_page_rotations({"1": 90, "2": 180}, total_pages=5) == {
        1: 90.0,
        2: 180.0,
    }
    with pytest.raises(InvalidRequest) as exc_info:
        pages_spec.parse_page_rotations({"1": 90, "2": 180, "3": 270}, total_pages=5)
    assert exc_info.value.http_status == 400
    assert "at most 2 page entries" in exc_info.value.detail

    monkeypatch.setattr(pages_spec, "source_page_cap", lambda: 0)
    assert pages_spec.parse_page_rotations({"1": 90, "2": 180, "3": 270}, total_pages=5) == {
        1: 90.0,
        2: 180.0,
        3: 270.0,
    }


def test_parse_page_rotations_page_zero_vs_out_of_range():
    from app.tasks.pdf.pages_spec import parse_page_rotations

    with pytest.raises(InvalidRequest) as zero_exc:
        parse_page_rotations({"0": 90}, total_pages=2)
    assert zero_exc.value.http_status == 400
    assert "1-based integer" in zero_exc.value.detail

    with pytest.raises(InvalidRequest) as oob_exc:
        parse_page_rotations({"3": 90}, total_pages=2)
    assert oob_exc.value.http_status == 400
    assert "out of range" in oob_exc.value.detail


def test_rotate_task_rejects_over_cap_page_rotations(monkeypatch):
    from app.tasks.pdf import pages_spec

    pdf_bytes = _make_multipage_pdf([(200, 300), (200, 300)])
    monkeypatch.setattr(pages_spec, "source_page_cap", lambda: 2)
    with pytest.raises(InvalidRequest) as exc_info:
        _run_task(
            pdf_bytes,
            rotation=None,
            page_rotations={"1": 90, "2": 180, "3": 270},
        )
    assert exc_info.value.http_status == 400
    assert "at most 2 page entries" in exc_info.value.detail
