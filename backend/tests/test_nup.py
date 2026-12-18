"""Unit, API, and workflow tests for vector N-up PDF layout."""

from __future__ import annotations

import json
import math
from io import BytesIO
from pathlib import Path

import pymupdf
import pytest
from pypdf import PdfReader, PdfWriter

from app.errors import InvalidRequest
from app.tasks.pdf.nup import nup_pdf_task, validate_nup_options
from app.tasks.pdf.workflow_engine import run_workflow
from app.tasks.pdf.workflow_spec import validate_steps


def _make_numbered_pdf(
    num_pages: int,
    *,
    width: float = 595.276,
    height: float = 841.89,
    rotations: dict[int, int] | None = None,
    cropboxes: dict[int, tuple[float, float, float, float]] | None = None,
) -> bytes:
    doc = pymupdf.open()
    for i in range(num_pages):
        page = doc.new_page(width=width, height=height)
        marker = f"PAGE_{i + 1:02d}_MARKER"
        page.insert_text((72, 120), marker, fontsize=24)
        if cropboxes and i in cropboxes:
            page.set_cropbox(pymupdf.Rect(*cropboxes[i]))
        if rotations and i in rotations:
            page.set_rotation(rotations[i])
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


def _text_center(page: pymupdf.Page, needle: str) -> tuple[float, float]:
    rects = page.search_for(needle)
    assert rects, f"Expected to find {needle!r} on page"
    r = rects[0]
    return ((r.x0 + r.x1) / 2.0, (r.y0 + r.y1) / 2.0)


@pytest.mark.parametrize("pages_per_sheet", [2, 4, 6, 9, 16])
def test_nup_endpoint_grid_counts_and_vector_text(client, pages_per_sheet: int):
    total_pages = 12
    pdf_bytes = _make_numbered_pdf(total_pages)

    response = client.post(
        "/api/v1/nup",
        files={"file": ("slides.pdf", pdf_bytes, "application/pdf")},
        data={
            "pages_per_sheet": str(pages_per_sheet),
            "paper_size": "a4",
            "orientation": "landscape",
            "order": "ltr",
            "margin": "18",
            "spacing": "12",
            "border": "true",
            "border_color": "gray",
            "pages": "all",
        },
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    assert "nup_slides.pdf" in response.headers.get("content-disposition", "")

    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        expected_sheets = math.ceil(total_pages / pages_per_sheet)
        assert out.page_count == expected_sheets
        # A4 landscape dimensions
        assert abs(out[0].rect.width - 841.89) < 1.0
        assert abs(out[0].rect.height - 595.276) < 1.0
        # Verify selectable vector text from all source pages is preserved
        combined_text = "\n".join(out[i].get_text() for i in range(out.page_count))
        for i in range(1, total_pages + 1):
            assert f"PAGE_{i:02d}_MARKER" in combined_text
        # Verify vector border drawings exist on sheet 1
        assert len(out[0].get_drawings()) >= min(pages_per_sheet, total_pages)
    finally:
        out.close()


@pytest.mark.parametrize(
    ("paper_size", "expected_short", "expected_long"),
    [
        ("a4", 595.276, 841.89),
        ("letter", 612.0, 792.0),
        ("a3", 841.89, 1190.55),
    ],
)
def test_nup_paper_sizes_and_orientations(
    client, paper_size: str, expected_short: float, expected_long: float
):
    pdf_bytes = _make_numbered_pdf(4)

    for orient, exp_w, exp_h in (
        ("portrait", expected_short, expected_long),
        ("landscape", expected_long, expected_short),
    ):
        response = client.post(
            "/api/v1/nup",
            files={"file": ("doc.pdf", pdf_bytes, "application/pdf")},
            data={
                "pages_per_sheet": "4",
                "paper_size": paper_size,
                "orientation": orient,
            },
        )
        assert response.status_code == 200, response.text
        out = pymupdf.open(stream=response.content, filetype="pdf")
        try:
            assert out.page_count == 1
            assert abs(out[0].rect.width - exp_w) < 1.0
            assert abs(out[0].rect.height - exp_h) < 1.0
        finally:
            out.close()


def test_nup_auto_paper_size_matches_source(client):
    pdf_bytes = _make_numbered_pdf(4, width=500.0, height=700.0)
    response = client.post(
        "/api/v1/nup",
        files={"file": ("custom.pdf", pdf_bytes, "application/pdf")},
        data={
            "pages_per_sheet": "4",
            "paper_size": "auto",
            "orientation": "auto",
        },
    )
    assert response.status_code == 200, response.text
    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert out.page_count == 1
        assert abs(out[0].rect.width - 500.0) < 1.0
        assert abs(out[0].rect.height - 700.0) < 1.0
    finally:
        out.close()


def test_nup_reading_orders(client):
    pdf_bytes = _make_numbered_pdf(4)

    # LTR: 1 top-left, 2 top-right, 3 bottom-left, 4 bottom-right
    resp_ltr = client.post(
        "/api/v1/nup",
        files={"file": ("order.pdf", pdf_bytes, "application/pdf")},
        data={"pages_per_sheet": "4", "orientation": "landscape", "order": "ltr"},
    )
    assert resp_ltr.status_code == 200
    doc_ltr = pymupdf.open(stream=resp_ltr.content, filetype="pdf")
    try:
        p1 = _text_center(doc_ltr[0], "PAGE_01_MARKER")
        p2 = _text_center(doc_ltr[0], "PAGE_02_MARKER")
        p3 = _text_center(doc_ltr[0], "PAGE_03_MARKER")
        p4 = _text_center(doc_ltr[0], "PAGE_04_MARKER")
        assert p1[0] < p2[0] and abs(p1[1] - p2[1]) < 5.0
        assert p1[1] < p3[1] and abs(p1[0] - p3[0]) < 5.0
        assert p3[0] < p4[0]
    finally:
        doc_ltr.close()

    # RTL: 1 top-right, 2 top-left, 3 bottom-right, 4 bottom-left
    resp_rtl = client.post(
        "/api/v1/nup",
        files={"file": ("order.pdf", pdf_bytes, "application/pdf")},
        data={"pages_per_sheet": "4", "orientation": "landscape", "order": "rtl"},
    )
    assert resp_rtl.status_code == 200
    doc_rtl = pymupdf.open(stream=resp_rtl.content, filetype="pdf")
    try:
        p1 = _text_center(doc_rtl[0], "PAGE_01_MARKER")
        p2 = _text_center(doc_rtl[0], "PAGE_02_MARKER")
        p3 = _text_center(doc_rtl[0], "PAGE_03_MARKER")
        assert p1[0] > p2[0] and abs(p1[1] - p2[1]) < 5.0
        assert p1[1] < p3[1] and abs(p1[0] - p3[0]) < 5.0
    finally:
        doc_rtl.close()

    # TTB: 1 top-left, 2 bottom-left, 3 top-right, 4 bottom-right
    resp_ttb = client.post(
        "/api/v1/nup",
        files={"file": ("order.pdf", pdf_bytes, "application/pdf")},
        data={"pages_per_sheet": "4", "orientation": "landscape", "order": "ttb"},
    )
    assert resp_ttb.status_code == 200
    doc_ttb = pymupdf.open(stream=resp_ttb.content, filetype="pdf")
    try:
        p1 = _text_center(doc_ttb[0], "PAGE_01_MARKER")
        p2 = _text_center(doc_ttb[0], "PAGE_02_MARKER")
        p3 = _text_center(doc_ttb[0], "PAGE_03_MARKER")
        assert p1[1] < p2[1] and abs(p1[0] - p2[0]) < 5.0
        assert p1[0] < p3[0] and abs(p1[1] - p3[1]) < 5.0
    finally:
        doc_ttb.close()


def test_nup_honors_rotated_pages_and_nonzero_cropbox(client):
    pdf_bytes = _make_numbered_pdf(
        2,
        width=400.0,
        height=600.0,
        rotations={0: 90},
        cropboxes={1: (50.0, 50.0, 350.0, 300.0)},
    )
    response = client.post(
        "/api/v1/nup",
        files={"file": ("rotcrop.pdf", pdf_bytes, "application/pdf")},
        data={
            "pages_per_sheet": "2",
            "paper_size": "a4",
            "orientation": "landscape",
            "border": "false",
        },
    )
    assert response.status_code == 200, response.text
    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert out.page_count == 1
        page = out[0]
        text = page.get_text()
        assert "PAGE_01_MARKER" in text
        assert "PAGE_02_MARKER" in text

        # 2-up landscape A4: cell height 595.276 - 2*18 = 559.276, width (841.89 - 36 - 12)/2.
        cell_w = (841.89 - 36.0 - 12.0) / 2.0
        cell_h = 595.276 - 36.0
        cell_y0 = 18.0
        left_cell = (18.0, cell_y0, 18.0 + cell_w, cell_y0 + cell_h)
        right_cell = (18.0 + cell_w + 12.0, cell_y0, 18.0 + 2 * cell_w + 12.0, cell_y0 + cell_h)

        # Top-level Form XObject placements must fit inside each cell and preserve the
        # rotated page aspect (600x400) and cropped page aspect (300x250), centred in the cell.
        placements = [
            bbox
            for _xref, name, _invoker, bbox in page.get_xobjects()
            if not name.startswith("fullpage")
        ]
        placements.sort(key=lambda box: box[0])
        assert len(placements) == 2
        rotated_box, cropped_box = placements

        def assert_centered_in_cell(box, cell):
            x0, y0, x1, y1 = box
            cx0, cy0, cx1, cy1 = cell
            assert x0 >= cx0 - 0.5 and x1 <= cx1 + 0.5
            assert y0 >= cy0 - 0.5 and y1 <= cy1 + 0.5
            assert abs((x0 + x1) / 2.0 - (cx0 + cx1) / 2.0) < 0.5
            assert abs((y0 + y1) / 2.0 - (cy0 + cy1) / 2.0) < 0.5

        assert_centered_in_cell(rotated_box, left_cell)
        assert_centered_in_cell(cropped_box, right_cell)
        rotated_w = rotated_box[2] - rotated_box[0]
        rotated_h = rotated_box[3] - rotated_box[1]
        cropped_w = cropped_box[2] - cropped_box[0]
        cropped_h = cropped_box[3] - cropped_box[1]
        assert abs(rotated_w / rotated_h - 600.0 / 400.0) < 0.01
        assert abs(cropped_w / cropped_h - 300.0 / 250.0) < 0.01

        # The marker text for each source page stays inside its own cell placement.
        for marker, box in (("PAGE_01_MARKER", rotated_box), ("PAGE_02_MARKER", cropped_box)):
            rect = page.search_for(marker)
            assert len(rect) == 1
            mx = (rect[0].x0 + rect[0].x1) / 2.0
            my = (rect[0].y0 + rect[0].y1) / 2.0
            assert box[0] <= mx <= box[2] and box[1] <= my <= box[3]
    finally:
        out.close()


def test_nup_page_range_selection(client):
    pdf_bytes = _make_numbered_pdf(8)
    response = client.post(
        "/api/v1/nup",
        files={"file": ("range.pdf", pdf_bytes, "application/pdf")},
        data={
            "pages_per_sheet": "2",
            "pages": "1-2, 5, 7-8",
        },
    )
    assert response.status_code == 200, response.text
    out = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        # 5 selected pages at 2-up -> 3 sheets
        assert out.page_count == 3
        text = "\n".join(out[i].get_text() for i in range(out.page_count))
        assert "PAGE_01_MARKER" in text
        assert "PAGE_02_MARKER" in text
        assert "PAGE_05_MARKER" in text
        assert "PAGE_07_MARKER" in text
        assert "PAGE_08_MARKER" in text
        assert "PAGE_03_MARKER" not in text
        assert "PAGE_04_MARKER" not in text
        assert "PAGE_06_MARKER" not in text
    finally:
        out.close()


def test_nup_encrypted_pdf_returns_422(client):
    locked = _encrypt_pdf(_make_numbered_pdf(4))
    response = client.post(
        "/api/v1/nup",
        files={"file": ("locked.pdf", locked, "application/pdf")},
        data={"pages_per_sheet": "4"},
    )
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "ENCRYPTED_PDF"
    assert "unlock" in body["detail"].lower()


@pytest.mark.parametrize(
    "bad_data",
    [
        {"pages_per_sheet": "3"},
        {"pages_per_sheet": "0"},
        {"paper_size": "tabloid"},
        {"orientation": "diagonal"},
        {"order": "btt"},
        {"margin": "-5"},
        {"spacing": "-1"},
        {"margin": "300", "paper_size": "a4", "orientation": "portrait"},
        {"border_color": "purple"},
        {"pages": "abc"},
    ],
)
def test_nup_rejects_invalid_parameters(client, bad_data: dict[str, str]):
    pdf_bytes = _make_numbered_pdf(4)
    response = client.post(
        "/api/v1/nup",
        files={"file": ("bad.pdf", pdf_bytes, "application/pdf")},
        data=bad_data,
    )
    assert response.status_code == 400, f"Expected 400 for {bad_data}, got {response.status_code}"


def test_nup_task_cleans_up_temp_files_on_failure(tmp_path: Path):
    input_file = tmp_path / "sample.pdf"
    input_file.write_bytes(_make_numbered_pdf(4))
    with pytest.raises(InvalidRequest):
        nup_pdf_task(
            str(input_file),
            pages_per_sheet=4,
            paper_size="a4",
            orientation="portrait",
            margin=300.0,
            spacing=0.0,
        )
    assert not input_file.exists()
    assert list(tmp_path.glob("nup_*.pdf")) == []


def test_validate_nup_options_rejects_bool_pages_per_sheet():
    with pytest.raises(InvalidRequest):
        validate_nup_options(pages_per_sheet=True)


def test_workflow_spec_accepts_and_validates_nup_step():
    steps = validate_steps(
        [
            {"tool": "rotate", "options": {"angle": 90}},
            {
                "tool": "nup",
                "options": {
                    "pages_per_sheet": 2,
                    "paper_size": "letter",
                    "orientation": "landscape",
                    "order": "rtl",
                    "margin": 12,
                    "spacing": 8,
                    "border": True,
                    "border_color": "blue",
                    "pages": "1-4",
                },
            },
            {"tool": "page_numbers", "options": {"position": "bottom-center"}},
        ]
    )
    assert steps[1]["tool"] == "nup"
    assert steps[1]["options"] == {
        "pages_per_sheet": 2,
        "paper_size": "letter",
        "orientation": "landscape",
        "order": "rtl",
        "margin": 12.0,
        "spacing": 8.0,
        "border": True,
        "border_color": "blue",
        "pages": "1-4",
    }

    with pytest.raises(InvalidRequest):
        validate_steps([{"tool": "nup", "options": {"pages_per_sheet": 5}}])

    with pytest.raises(InvalidRequest):
        validate_steps([{"tool": "nup", "options": {"border": "yes"}}])

    # Combined sheet geometry checks for fixed paper sizes fail during validation
    with pytest.raises(InvalidRequest, match="no space for pages"):
        validate_steps(
            [
                {
                    "tool": "nup",
                    "options": {
                        "pages_per_sheet": 4,
                        "paper_size": "a4",
                        "margin": 250,
                        "spacing": 100,
                    },
                }
            ]
        )

    with pytest.raises(InvalidRequest, match="no space for pages"):
        validate_steps(
            [
                {
                    "tool": "nup",
                    "options": {
                        "pages_per_sheet": 4,
                        "paper_size": "letter",
                        "margin": 260,
                        "spacing": 100,
                    },
                }
            ]
        )

    with pytest.raises(InvalidRequest, match="no space for pages"):
        validate_steps(
            [
                {
                    "tool": "nup",
                    "options": {
                        "pages_per_sheet": 16,
                        "paper_size": "a3",
                        "margin": 250,
                        "spacing": 120,
                    },
                }
            ]
        )

    # paper_size="auto" must not be rejected solely on default A4 dimensions
    auto_steps = validate_steps(
        [
            {
                "tool": "nup",
                "options": {
                    "pages_per_sheet": 4,
                    "paper_size": "auto",
                    "margin": 250,
                    "spacing": 100,
                },
            }
        ]
    )
    assert auto_steps[0]["options"]["paper_size"] == "auto"


def test_workflow_engine_chains_rotate_nup_page_numbers(tmp_path: Path):
    src = tmp_path / "deck.pdf"
    src.write_bytes(_make_numbered_pdf(6))
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    run_workflow(
        [str(src)],
        [
            {"tool": "rotate", "options": {"angle": 90}},
            {
                "tool": "nup",
                "options": {
                    "pages_per_sheet": 2,
                    "paper_size": "a4",
                    "orientation": "landscape",
                    "border": True,
                },
            },
            {"tool": "page_numbers", "options": {"position": "bottom-center"}},
        ],
        str(out_dir),
    )

    result_path = out_dir / "result.pdf"
    assert result_path.exists()
    doc = pymupdf.open(str(result_path))
    try:
        assert doc.page_count == 3
        text = "\n".join(doc[i].get_text() for i in range(doc.page_count))
        assert "PAGE_01_MARKER" in text
        assert "PAGE_06_MARKER" in text
        assert "Page 1 of 3" in text
    finally:
        doc.close()


def test_workflow_endpoint_with_nup_step(client):
    pdf_bytes = _make_numbered_pdf(4)
    steps = json.dumps(
        [
            {"tool": "nup", "options": {"pages_per_sheet": 4, "paper_size": "a4", "border": True}},
            {"tool": "page_numbers", "options": {"position": "bottom-center"}},
        ]
    )
    response = client.post(
        "/api/v1/workflow/run",
        files=[("files", ("slides.pdf", pdf_bytes, "application/pdf"))],
        data={"steps": steps},
    )
    assert response.status_code == 200, response.text
    doc = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert doc.page_count == 1
        text = doc[0].get_text()
        assert "PAGE_01_MARKER" in text
        assert "PAGE_04_MARKER" in text
        assert "Page 1 of 1" in text
    finally:
        doc.close()


def test_nup_route_is_classified_as_heavy_lane():
    from app.middleware import LANE_HEAVY, classify_api_lane

    assert classify_api_lane("/api/nup") == LANE_HEAVY
    assert classify_api_lane("/api/v1/nup") == LANE_HEAVY


def test_nup_endpoint_does_not_import_pymupdf_in_parent_process(tmp_path: Path):
    """POST /api/v1/nup must isolate PyMuPDF inside pdf_nup_worker, not the API server process."""
    import os
    import subprocess
    import sys

    src = tmp_path / "sample.pdf"
    src.write_bytes(_make_numbered_pdf(4))

    script = (
        "import sys\n"
        "from pathlib import Path\n"
        "from fastapi.testclient import TestClient\n"
        "from app.main import app\n"
        "pdf_bytes = Path(sys.argv[1]).read_bytes()\n"
        "client = TestClient(app)\n"
        "resp = client.post(\n"
        "    '/api/v1/nup',\n"
        "    files={'file': ('slides.pdf', pdf_bytes, 'application/pdf')},\n"
        "    data={'pages_per_sheet': '4'},\n"
        ")\n"
        "assert resp.status_code == 200, resp.text\n"
        "assert resp.content.startswith(b'%PDF-')\n"
        "assert 'pymupdf' not in sys.modules, 'pymupdf was imported into parent process'\n"
        "assert 'fitz' not in sys.modules, 'fitz was imported into parent process'\n"
    )
    backend_dir = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    env["PYTHONPATH"] = str(backend_dir)
    proc = subprocess.run(
        [sys.executable, "-c", script, str(src)],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert proc.returncode == 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"


def test_nup_corrupt_pdf_returns_422(client):
    response = client.post(
        "/api/v1/nup",
        files={"file": ("broken.pdf", b"%PDF-1.4\nnot-a-valid-pdf-stream", "application/pdf")},
        data={"pages_per_sheet": "4"},
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "CORRUPT_PDF"


def test_nup_signed_pdf_sets_signature_notice_header(client):
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((72, 120), "Signed content", fontsize=14)
    sig_widget = pymupdf.Widget()
    sig_widget.field_name = "sig_field"
    sig_widget.field_type = pymupdf.PDF_WIDGET_TYPE_SIGNATURE
    sig_widget.rect = pymupdf.Rect(72, 220, 260, 260)
    page.add_widget(sig_widget)
    signed_bytes = doc.tobytes()
    doc.close()

    response = client.post(
        "/api/v1/nup",
        files={"file": ("signed.pdf", signed_bytes, "application/pdf")},
        data={"pages_per_sheet": "2"},
    )
    assert response.status_code == 200, response.text
    assert response.headers.get("X-Job-Code") == "SIGNATURES_INVALIDATED"
    assert response.headers.get("X-Job-Notice")


def test_nup_engine_enforces_max_pages(tmp_path: Path):
    from app.limits import SourceBudgetExceeded
    from app.tasks.pdf.nup.engine import nup_pdf

    src = tmp_path / "three.pdf"
    src.write_bytes(_make_numbered_pdf(3))
    with pytest.raises(SourceBudgetExceeded):
        nup_pdf(str(src), pages_per_sheet=2, max_pages=2)


def test_nup_task_cleans_up_input_on_worker_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from app.tasks.pdf.nup import task as nup_task_module
    from app.workers.runner import WorkerTimeout

    input_file = tmp_path / "slow.pdf"
    input_file.write_bytes(_make_numbered_pdf(4))

    def _timeout_worker(*args, **kwargs):
        raise WorkerTimeout("The N-up worker timed out.")

    monkeypatch.setattr(nup_task_module, "run_json_worker", _timeout_worker)
    with pytest.raises(WorkerTimeout):
        nup_pdf_task(str(input_file), pages_per_sheet=4)

    assert not input_file.exists()


def test_workflow_engine_runs_nup_in_process_without_spawning_nup_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from app.workers import runner as worker_runner

    def _fail_if_spawned(module: str, *args, **kwargs):
        raise AssertionError(f"workflow_engine should not spawn nested worker {module!r}")

    monkeypatch.setattr(worker_runner, "run_json_worker", _fail_if_spawned)

    src = tmp_path / "deck.pdf"
    src.write_bytes(_make_numbered_pdf(4))
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    run_workflow(
        [str(src)],
        [{"tool": "nup", "options": {"pages_per_sheet": 4, "paper_size": "a4"}}],
        str(out_dir),
    )

    result_path = out_dir / "result.pdf"
    assert result_path.exists()
    doc = pymupdf.open(str(result_path))
    try:
        assert doc.page_count == 1
        text = doc[0].get_text()
        assert "PAGE_01_MARKER" in text
        assert "PAGE_04_MARKER" in text
    finally:
        doc.close()


def test_workflow_endpoint_rejects_invalid_nup_geometry_before_execution(client, monkeypatch):
    import app.routers.pdf as pdf_router

    called = False

    def _fail_if_called(*args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("workflow worker should not be invoked for invalid N-up geometry")

    monkeypatch.setattr(pdf_router, "workflow_task", _fail_if_called)

    pdf_bytes = _make_numbered_pdf(4)
    steps = json.dumps(
        [
            {
                "tool": "nup",
                "options": {
                    "pages_per_sheet": 4,
                    "paper_size": "a4",
                    "margin": 250,
                    "spacing": 100,
                },
            }
        ]
    )
    response = client.post(
        "/api/v1/workflow/run",
        files=[("files", ("slides.pdf", pdf_bytes, "application/pdf"))],
        data={"steps": steps},
    )
    assert response.status_code == 400
    assert "no space for pages" in response.text.lower()
    assert not called
