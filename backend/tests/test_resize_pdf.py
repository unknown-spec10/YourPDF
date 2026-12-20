"""Unit, API, and workflow tests for vector PDF page resizing."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

import pymupdf
import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.tasks.pdf.resize import (
    RESIZE_PAPER_SIZES,
    compute_placement,
    resize_pdf_task,
    resolve_target_dimensions,
    to_points,
    validate_resize_options,
)
from app.tasks.pdf.workflow_engine import run_workflow
from app.tasks.pdf.workflow_spec import validate_steps


def _make_mixed_pdf(
    page_specs: list[tuple[float, float, int]],
) -> bytes:
    """Create a PDF with per-page (width, height, rotation) and centered + corner markers."""
    doc = pymupdf.open()
    for i, (w, h, rot) in enumerate(page_specs):
        page = doc.new_page(width=w, height=h)
        page.insert_text((w / 2.0 - 40.0, h / 2.0), f"CENTER_{i + 1}", fontsize=18)
        page.insert_text((24.0, 40.0), f"PAGE_{i + 1:02d}_MARKER", fontsize=14)
        if rot:
            page.set_rotation(rot)
    data = doc.tobytes()
    doc.close()
    return data


def _encrypt_pdf(pdf_bytes: bytes, secret_value: str = "secret") -> bytes:
    reader = PdfReader(BytesIO(pdf_bytes))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt(secret_value)
    buf = BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_validate_resize_options_valid_and_invalid():
    opts = validate_resize_options(
        paper_size="A4",
        orientation="Portrait",
        scale_mode="FIT",
        margin=18,
        unit="mm",
        pages="1-3",
    )
    assert opts.paper_size == "a4"
    assert opts.orientation == "portrait"
    assert opts.scale_mode == "fit"
    assert opts.margin == 18.0
    assert opts.unit == "mm"
    assert opts.pages == "1-3"

    custom = validate_resize_options(
        paper_size="custom",
        width=200,
        height=250,
        unit="mm",
        orientation="auto",
        scale_mode="fill",
        margin=12,
    )
    assert custom.width == 200.0
    assert custom.height == 250.0

    with pytest.raises(InvalidRequest):
        validate_resize_options(paper_size="tabloid")
    with pytest.raises(InvalidRequest):
        validate_resize_options(unit="cm")
    with pytest.raises(InvalidRequest):
        validate_resize_options(orientation="diagonal")
    with pytest.raises(InvalidRequest):
        validate_resize_options(scale_mode="stretch")
    with pytest.raises(InvalidRequest):
        validate_resize_options(margin=-1)
    with pytest.raises(InvalidRequest):
        validate_resize_options(margin=301)
    with pytest.raises(InvalidRequest):
        validate_resize_options(paper_size="custom", width=None, height=200)
    with pytest.raises(InvalidRequest):
        validate_resize_options(paper_size="custom", width=0, height=200)
    with pytest.raises(InvalidRequest):
        validate_resize_options(paper_size="custom", width=10, height=10, unit="pt")
    # Margin leaves zero/negative drawable area on A5 (419.528 pt wide -> 2 * 210 > 419.528)
    with pytest.raises(InvalidRequest):
        validate_resize_options(paper_size="a5", margin=210)
    # Margin leaves zero/negative drawable area on custom 100x100 pt
    with pytest.raises(InvalidRequest):
        validate_resize_options(paper_size="custom", width=100, height=100, unit="pt", margin=50)
    with pytest.raises(InvalidRequest):
        validate_resize_options(pages="invalid-range")


def test_geometry_math_and_unit_conversions():
    assert abs(to_points(210.0, "mm") - 595.27559) < 0.01
    assert abs(to_points(8.5, "in") - 612.0) < 0.01
    assert to_points(500.0, "pt") == 500.0

    # Auto orientation matches source page orientation
    assert resolve_target_dimensions(
        paper_size="a4",
        width=None,
        height=None,
        unit="mm",
        orientation="auto",
        src_width=792.0,
        src_height=612.0,
    ) == (841.89, 595.276)
    assert resolve_target_dimensions(
        paper_size="a4",
        width=None,
        height=None,
        unit="mm",
        orientation="auto",
        src_width=612.0,
        src_height=792.0,
    ) == (595.276, 841.89)

    # Fit placement preserves aspect ratio and centers inside margin box
    dest, clip = compute_placement(
        src_x0=0,
        src_y0=0,
        src_width=600,
        src_height=600,
        target_width=600,
        target_height=800,
        margin=50,
        scale_mode="fit",
    )
    assert clip is None
    # Drawable box is 500x700 -> square scales to 500x500 centered vertically (y0 = 50 + 100 = 150)
    assert dest == pytest.approx((50.0, 150.0, 550.0, 650.0))

    # Fill placement fills drawable box and center-crops overflow
    dest_fill, clip_fill = compute_placement(
        src_x0=0,
        src_y0=0,
        src_width=600,
        src_height=600,
        target_width=600,
        target_height=800,
        margin=50,
        scale_mode="fill",
    )
    assert dest_fill == pytest.approx((50.0, 50.0, 550.0, 750.0))
    assert clip_fill is not None
    # scale = 700/600 -> vis_w = 500 / (700/600) = 428.571, vis_h = 600
    assert (clip_fill[2] - clip_fill[0]) == pytest.approx(500.0 * 600.0 / 700.0)
    assert (clip_fill[3] - clip_fill[1]) == pytest.approx(600.0)

    # Center placement keeps 100% scale when smaller than drawable box
    dest_center, clip_center = compute_placement(
        src_x0=0,
        src_y0=0,
        src_width=200,
        src_height=300,
        target_width=600,
        target_height=800,
        margin=50,
        scale_mode="center",
    )
    assert clip_center is None
    assert dest_center == pytest.approx((200.0, 250.0, 400.0, 550.0))


def test_resize_endpoint_standardizes_mixed_a4_and_letter_to_a4_portrait(client):
    pdf_bytes = _make_mixed_pdf(
        [
            (595.276, 841.89, 0),  # A4 portrait
            (612.0, 792.0, 0),  # US Letter portrait
            (792.0, 612.0, 0),  # US Letter landscape
        ]
    )

    response = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("packet.pdf", pdf_bytes, "application/pdf")},
        data={
            "paper_size": "a4",
            "orientation": "portrait",
            "scale_mode": "fit",
            "margin": "0",
            "pages": "all",
        },
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    assert "resized_packet.pdf" in response.headers.get("content-disposition", "")
    assert "content-length" not in response.headers

    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert out.page_count == 3
        for idx in range(3):
            page = out[idx]
            assert abs(page.rect.width - 595.276) < 0.5
            assert abs(page.rect.height - 841.89) < 0.5
            text = page.get_text()
            assert f"PAGE_{idx + 1:02d}_MARKER" in text
            assert f"CENTER_{idx + 1}" in text
    finally:
        out.close()


def test_resize_endpoint_partial_page_selection_keeps_unselected_unchanged(client):
    pdf_bytes = _make_mixed_pdf(
        [
            (595.276, 841.89, 0),  # Page 1: A4 (unselected -> stays A4)
            (612.0, 792.0, 0),  # Page 2: Letter (selected -> Legal)
            (612.0, 792.0, 0),  # Page 3: Letter (selected -> Legal)
            (419.528, 595.276, 0),  # Page 4: A5 (unselected -> stays A5)
        ]
    )

    response = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("report.pdf", pdf_bytes, "application/pdf")},
        data={
            "paper_size": "legal",
            "orientation": "portrait",
            "scale_mode": "fit",
            "margin": "18",
            "pages": "2-3",
        },
    )
    assert response.status_code == 200, response.text

    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert out.page_count == 4
        # Page 1 unchanged (A4)
        assert abs(out[0].rect.width - 595.276) < 0.5
        assert abs(out[0].rect.height - 841.89) < 0.5
        # Pages 2 and 3 resized to Legal (612 x 1008)
        for idx in (1, 2):
            assert abs(out[idx].rect.width - 612.0) < 0.5
            assert abs(out[idx].rect.height - 1008.0) < 0.5
            assert f"PAGE_{idx + 1:02d}_MARKER" in out[idx].get_text()
        # Page 4 unchanged (A5)
        assert abs(out[3].rect.width - 419.528) < 0.5
        assert abs(out[3].rect.height - 595.276) < 0.5
    finally:
        out.close()


@pytest.mark.parametrize(
    ("unit", "width", "height", "exp_w", "exp_h"),
    [
        ("mm", "200", "250", 200.0 * 72.0 / 25.4, 250.0 * 72.0 / 25.4),
        ("in", "6", "9", 432.0, 648.0),
        ("pt", "500", "700", 500.0, 700.0),
    ],
)
def test_resize_endpoint_custom_units(
    client, unit: str, width: str, height: str, exp_w: float, exp_h: float
):
    pdf_bytes = _make_mixed_pdf([(612.0, 792.0, 0)])

    response = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("book.pdf", pdf_bytes, "application/pdf")},
        data={
            "paper_size": "custom",
            "width": width,
            "height": height,
            "unit": unit,
            "orientation": "auto",
            "scale_mode": "fit",
            "margin": "0",
            "pages": "all",
        },
    )
    assert response.status_code == 200, response.text

    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert abs(out[0].rect.width - exp_w) < 0.5
        assert abs(out[0].rect.height - exp_h) < 0.5
    finally:
        out.close()


def test_resize_scale_modes_fill_and_center(client):
    # Source is a small 300x300 square page
    pdf_bytes = _make_mixed_pdf([(300.0, 300.0, 0)])

    # Fill onto A4 portrait (595.276 x 841.89)
    res_fill = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("sq.pdf", pdf_bytes, "application/pdf")},
        data={"paper_size": "a4", "orientation": "portrait", "scale_mode": "fill", "margin": "0"},
    )
    assert res_fill.status_code == 200, res_fill.text
    out_fill = pymupdf.open(stream=res_fill.content, filetype="pdf")
    try:
        assert abs(out_fill[0].rect.width - 595.276) < 0.5
        assert abs(out_fill[0].rect.height - 841.89) < 0.5
        assert "CENTER_1" in out_fill[0].get_text()
    finally:
        out_fill.close()

    # Center onto A4 portrait preserves 100% scale (text height ~ same as original)
    src_doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    orig_rect = src_doc[0].search_for("CENTER_1")[0]
    src_doc.close()

    res_center = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("sq.pdf", pdf_bytes, "application/pdf")},
        data={"paper_size": "a4", "orientation": "portrait", "scale_mode": "center", "margin": "0"},
    )
    assert res_center.status_code == 200, res_center.text
    out_center = pymupdf.open(stream=res_center.content, filetype="pdf")
    try:
        center_rects = out_center[0].search_for("CENTER_1")
        assert center_rects
        # 100% scale: bounding box width/height preserved
        assert abs(center_rects[0].width - orig_rect.width) < 1.5
        assert abs(center_rects[0].height - orig_rect.height) < 1.5
    finally:
        out_center.close()


def test_resize_endpoint_encrypted_pdf_returns_422(client):
    pdf_bytes = _encrypt_pdf(_make_mixed_pdf([(612.0, 792.0, 0)]))
    response = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("locked.pdf", pdf_bytes, "application/pdf")},
        data={"paper_size": "a4", "orientation": "portrait", "scale_mode": "fit"},
    )
    assert response.status_code == 422
    payload = response.json()
    assert payload.get("code") == "ENCRYPTED_PDF"


def test_resize_endpoint_rejects_invalid_margins(client):
    pdf_bytes = _make_mixed_pdf([(612.0, 792.0, 0)])
    response = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
        data={"paper_size": "a5", "margin": "250"},
    )
    assert response.status_code == 400


def test_resize_task_cleans_up_temp_files(tmp_path: Path):
    src = tmp_path / "input.pdf"
    src.write_bytes(_make_mixed_pdf([(612.0, 792.0, 0)]))

    artifact = resize_pdf_task(
        str(src),
        paper_size="a4",
        orientation="portrait",
        scale_mode="fit",
        original_filename="input.pdf",
    )
    try:
        assert not src.exists()
        assert Path(artifact.path).exists()
        assert artifact.download_name == "resized_input.pdf"
    finally:
        artifact.cleanup()
    assert not Path(artifact.path).exists()


def test_workflow_spec_and_engine_merge_then_resize(tmp_path: Path):
    steps = validate_steps(
        [
            {"tool": "merge", "options": {}},
            {
                "tool": "resize",
                "options": {
                    "paper_size": "letter",
                    "orientation": "portrait",
                    "scale_mode": "fit",
                    "margin": 18,
                    "pages": "all",
                },
            },
        ]
    )
    assert steps[1]["tool"] == "resize"
    assert steps[1]["options"]["paper_size"] == "letter"
    assert steps[1]["options"]["margin"] == 18.0

    # Invalid workflow resize step rejected
    with pytest.raises(InvalidRequest):
        validate_steps([{"tool": "resize", "options": {"paper_size": "custom"}}])

    a4_file = tmp_path / "a4.pdf"
    a4_file.write_bytes(_make_mixed_pdf([(595.276, 841.89, 0)]))
    legal_file = tmp_path / "legal.pdf"
    legal_file.write_bytes(_make_mixed_pdf([(612.0, 1008.0, 0)]))
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    run_workflow([str(a4_file), str(legal_file)], steps, str(out_dir))
    result_pdf = out_dir / "result.pdf"
    assert result_pdf.exists()

    out = pymupdf.open(str(result_pdf))
    try:
        assert out.page_count == 2
        for idx in range(2):
            assert abs(out[idx].rect.width - RESIZE_PAPER_SIZES["letter"][0]) < 0.5
            assert abs(out[idx].rect.height - RESIZE_PAPER_SIZES["letter"][1]) < 0.5
    finally:
        out.close()


def _make_rotated_cropped_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=400.0, height=200.0)
    page.insert_text((28.0, 30.0), "TLMARK", fontsize=14)
    page.insert_text((320.0, 30.0), "TRMARK", fontsize=14)
    page.insert_text((28.0, 172.0), "BLMARK", fontsize=14)
    page.insert_text((320.0, 172.0), "BRMARK", fontsize=14)
    page.insert_text((160.0, 100.0), "MIDMARK", fontsize=14)
    page.set_rotation(90)
    page.set_cropbox(pymupdf.Rect(20.0, 10.0, 380.0, 190.0))
    data = doc.tobytes()
    doc.close()
    return data


def test_resize_rotated_cropped_page_uses_visual_clip_coordinates(client):
    pdf_bytes = _make_rotated_cropped_pdf()

    def _resize(target_w: float, target_h: float, scale_mode: str):
        return client.post(
            "/api/v1/resize-pdf",
            files={"file": ("rotated.pdf", pdf_bytes, "application/pdf")},
            data={
                "paper_size": "custom",
                "width": str(target_w),
                "height": str(target_h),
                "unit": "pt",
                "orientation": "auto",
                "scale_mode": scale_mode,
                "margin": "0",
                "pages": "all",
            },
        )

    full = _resize(180.0, 360.0, "fill")
    assert full.status_code == 200, full.text
    out = pymupdf.open(stream=full.content, filetype="pdf")
    try:
        assert abs(out[0].rect.width - 180.0) < 0.5
        assert abs(out[0].rect.height - 360.0) < 0.5
        text = out[0].get_text()
        for marker in ("TLMARK", "TRMARK", "BLMARK", "BRMARK", "MIDMARK"):
            assert marker in text
    finally:
        out.close()

    # Center-cropping a square target keeps the center band of the rotated page.
    centered = _resize(180.0, 180.0, "center")
    assert centered.status_code == 200, centered.text
    out_c = pymupdf.open(stream=centered.content, filetype="pdf")
    try:
        assert "MIDMARK" in out_c[0].get_text()
    finally:
        out_c.close()


def test_resize_preserves_metadata_outlines_links_annotations_and_forms(client):
    doc = pymupdf.open()
    page = doc.new_page(width=400.0, height=200.0)
    page.insert_text((60.0, 55.0), "FORM PAGE", fontsize=16)
    widget = pymupdf.Widget()
    widget.field_name = "client_name"
    widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    widget.rect = pymupdf.Rect(40.0, 80.0, 200.0, 110.0)
    widget.field_value = "Acme"
    page.add_widget(widget)
    highlight = page.add_highlight_annot(pymupdf.Rect(50.0, 20.0, 180.0, 40.0))
    highlight.set_info(content="reviewed")
    highlight.update()
    note = page.add_text_annot((220.0, 60.0), "Check this")
    note.set_info(content="Check this")
    note.update()
    page.insert_link(
        {
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(60.0, 140.0, 160.0, 160.0),
            "uri": "https://example.com/review",
        }
    )
    doc.set_metadata({"title": "Resize Me", "author": "Tester"})
    doc.set_toc([[1, "Start", 1]])
    page.set_rotation(90)
    page.set_cropbox(pymupdf.Rect(20.0, 5.0, 350.0, 170.0))
    pdf_bytes = doc.tobytes()
    doc.close()

    res = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("annotated.pdf", pdf_bytes, "application/pdf")},
        data={
            "paper_size": "custom",
            "width": "180",
            "height": "360",
            "unit": "pt",
            "orientation": "auto",
            "scale_mode": "fit",
            "margin": "0",
            "pages": "all",
        },
    )
    assert res.status_code == 200, res.text
    out = pymupdf.open(stream=res.content, filetype="pdf")
    try:
        assert out.metadata.get("title") == "Resize Me"
        assert out.metadata.get("author") == "Tester"
        assert out.get_toc() == [[1, "Start", 1]]
        annot_entries = {
            (typ, out.xref_get_key(xref, "Contents")[1])
            for xref, typ, _ in out[0].annot_xrefs()
            if typ != 16  # ignore the text annotation popup child
        }
        assert (8, "reviewed") in annot_entries  # highlight
        assert (0, "Check this") in annot_entries  # sticky note
        links = out[0].get_links()
        assert len(links) == 1
        assert links[0].get("uri") == "https://example.com/review"
        widgets = list(out[0].widgets() or [])
        assert len(widgets) == 1
        assert widgets[0].field_name == "client_name"
        assert widgets[0].field_value == "Acme"
    finally:
        out.close()


def test_resize_preserves_annotations_on_unrotated_page(client):
    doc = pymupdf.open()
    page = doc.new_page(width=400.0, height=200.0)
    page.insert_text((60.0, 55.0), "PLAIN PAGE", fontsize=16)
    widget = pymupdf.Widget()
    widget.field_name = "plain_field"
    widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    widget.rect = pymupdf.Rect(40.0, 80.0, 200.0, 110.0)
    widget.field_value = "Keep"
    page.add_widget(widget)
    highlight = page.add_highlight_annot(pymupdf.Rect(50.0, 20.0, 180.0, 40.0))
    highlight.set_info(content="plain-review")
    highlight.update()
    page.insert_link(
        {
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(60.0, 140.0, 160.0, 160.0),
            "uri": "https://example.com/plain",
        }
    )
    pdf_bytes = doc.tobytes()
    doc.close()

    res = client.post(
        "/api/v1/resize-pdf",
        files={"file": ("plain-annotated.pdf", pdf_bytes, "application/pdf")},
        data={
            "paper_size": "custom",
            "width": "300",
            "height": "150",
            "unit": "pt",
            "orientation": "auto",
            "scale_mode": "fit",
            "margin": "0",
            "pages": "all",
        },
    )
    assert res.status_code == 200, res.text
    out = pymupdf.open(stream=res.content, filetype="pdf")
    try:
        annot_entries = {
            (typ, out.xref_get_key(xref, "Contents")[1])
            for xref, typ, _ in out[0].annot_xrefs()
            if typ != 16
        }
        assert (8, "plain-review") in annot_entries
        links = out[0].get_links()
        assert len(links) == 1
        assert links[0].get("uri") == "https://example.com/plain"
        widgets = list(out[0].widgets() or [])
        assert len(widgets) == 1
        assert widgets[0].field_name == "plain_field"
        assert widgets[0].field_value == "Keep"
    finally:
        out.close()


def test_resize_caps_selected_page_count_not_whole_source(tmp_path, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "max_source_pages", 2)
    src = tmp_path / "large.pdf"
    src.write_bytes(_make_mixed_pdf([(612.0, 792.0, 0)] * 3))

    with pytest.raises(InvalidRequest):
        resize_pdf_task(str(src), paper_size="a4", pages="all")

    src.write_bytes(_make_mixed_pdf([(612.0, 792.0, 0)] * 3))
    artifact = resize_pdf_task(str(src), paper_size="a4", pages="1")
    try:
        out = pymupdf.open(artifact.path)
        try:
            assert out.page_count == 3
            assert abs(out[0].rect.width - RESIZE_PAPER_SIZES["a4"][0]) < 0.5
            assert abs(out[1].rect.width - 612.0) < 0.5
        finally:
            out.close()
    finally:
        artifact.cleanup()


def _make_shared_jpeg_bytes(width: int = 240, height: int = 180) -> bytes:
    """Create a deterministic pseudo-random JPEG payload that does not compress to tiny bytes."""
    raw = bytearray(width * height * 3)
    for i in range(0, len(raw), 3):
        v = (i * 2654435761) & 0xFFFFFFFF
        raw[i] = (v >> 16) & 0xFF
        raw[i + 1] = (v >> 8) & 0xFF
        raw[i + 2] = v & 0xFF
    pix = pymupdf.Pixmap(pymupdf.csRGB, width, height, bytes(raw), False)
    return pix.tobytes("jpeg", jpg_quality=85)


def test_resize_reuses_shared_resources_across_pages(tmp_path: Path):
    page_count = 25
    img_bytes = _make_shared_jpeg_bytes()
    assert len(img_bytes) > 15_000

    src = tmp_path / "shared_resources.pdf"
    doc = pymupdf.open()
    img_xref = 0
    for idx in range(page_count):
        page = doc.new_page(width=612.0, height=792.0)
        if idx == 0:
            img_xref = page.insert_image(pymupdf.Rect(36, 36, 276, 216), stream=img_bytes)
        else:
            page.insert_image(pymupdf.Rect(36, 36, 276, 216), xref=img_xref)
        page.insert_text((36, 260), f"SHARED_PAGE_{idx + 1:02d}", fontsize=14)
    doc.save(str(src))
    doc.close()
    src_size = src.stat().st_size

    artifact = resize_pdf_task(
        str(src),
        paper_size="a4",
        orientation="portrait",
        scale_mode="fit",
        original_filename="shared_resources.pdf",
    )
    try:
        out_size = Path(artifact.path).stat().st_size
        out = pymupdf.open(artifact.path)
        try:
            assert out.page_count == page_count
            image_xrefs = {info[0] for page in out for info in page.get_images(full=True)}
            assert len(image_xrefs) == 1
            # Output stays close to single-image source size (per-page cloning would be >25x img_bytes)
            assert out_size < src_size + page_count * 4_000
            assert out_size < len(img_bytes) * 3
            # Bounded xref count (direct embedding avoids per-page duplicated font/image xrefs)
            assert out.xref_length() < page_count * 7 + 30
            for idx in (0, page_count // 2, page_count - 1):
                assert abs(out[idx].rect.width - RESIZE_PAPER_SIZES["a4"][0]) < 0.5
                assert abs(out[idx].rect.height - RESIZE_PAPER_SIZES["a4"][1]) < 0.5
                assert f"SHARED_PAGE_{idx + 1:02d}" in out[idx].get_text()
        finally:
            out.close()
    finally:
        artifact.cleanup()


def test_resize_rotated_cropped_pages_preserve_clipping_and_reuse_shared_resources(tmp_path: Path):
    page_count = 10
    img_bytes = _make_shared_jpeg_bytes()

    def _build_rotated_shared_pdf(path: Path) -> int:
        doc = pymupdf.open()
        img_xref = 0
        for idx in range(page_count):
            page = doc.new_page(width=400.0, height=200.0)
            if idx == 0:
                img_xref = page.insert_image(pymupdf.Rect(140, 60, 260, 140), stream=img_bytes)
            else:
                page.insert_image(pymupdf.Rect(140, 60, 260, 140), xref=img_xref)
            page.insert_text((28.0, 30.0), f"TLMARK_{idx}", fontsize=12)
            page.insert_text((310.0, 30.0), f"TRMARK_{idx}", fontsize=12)
            page.insert_text((28.0, 172.0), f"BLMARK_{idx}", fontsize=12)
            page.insert_text((310.0, 172.0), f"BRMARK_{idx}", fontsize=12)
            page.insert_text((160.0, 100.0), f"MIDMARK_{idx}", fontsize=12)
            page.set_rotation(90)
            page.set_cropbox(pymupdf.Rect(20.0, 10.0, 380.0, 190.0))
        doc.set_metadata({"title": "Rotated Shared"})
        doc.set_toc([[1, "First", 1], [1, "Last", page_count]])
        doc.save(str(path))
        doc.close()
        return path.stat().st_size

    # Fill to exact visual crop aspect ratio (180x360): keeps all markers and reuses shared image
    src_fill = tmp_path / "rotated_shared_fill.pdf"
    src_fill_size = _build_rotated_shared_pdf(src_fill)
    art_fill = resize_pdf_task(
        str(src_fill),
        paper_size="custom",
        width=180.0,
        height=360.0,
        unit="pt",
        orientation="auto",
        scale_mode="fill",
    )
    try:
        out_fill_size = Path(art_fill.path).stat().st_size
        out = pymupdf.open(art_fill.path)
        try:
            assert out.page_count == page_count
            assert out.metadata.get("title") == "Rotated Shared"
            assert out.get_toc() == [[1, "First", 1], [1, "Last", page_count]]
            image_xrefs = {info[0] for page in out for info in page.get_images(full=True)}
            assert len(image_xrefs) == 1
            assert out_fill_size < src_fill_size + page_count * 4_000
            for idx in range(page_count):
                assert abs(out[idx].rect.width - 180.0) < 0.5
                assert abs(out[idx].rect.height - 360.0) < 0.5
                text = out[idx].get_text()
                for prefix in ("TLMARK", "TRMARK", "BLMARK", "BRMARK", "MIDMARK"):
                    assert f"{prefix}_{idx}" in text
        finally:
            out.close()
    finally:
        art_fill.cleanup()

    # Center-crop to 180x180: keeps center band + shared image, clips corner markers
    src_center = tmp_path / "rotated_shared_center.pdf"
    _build_rotated_shared_pdf(src_center)
    art_center = resize_pdf_task(
        str(src_center),
        paper_size="custom",
        width=180.0,
        height=180.0,
        unit="pt",
        orientation="auto",
        scale_mode="center",
    )
    try:
        out = pymupdf.open(art_center.path)
        try:
            assert out.page_count == page_count
            image_xrefs = {info[0] for page in out for info in page.get_images(full=True)}
            assert len(image_xrefs) == 1
            for idx in range(page_count):
                text = out[idx].get_text()
                assert f"MIDMARK_{idx}" in text
                for prefix in ("TLMARK", "TRMARK", "BLMARK", "BRMARK"):
                    assert f"{prefix}_{idx}" not in text
        finally:
            out.close()
    finally:
        art_center.cleanup()
