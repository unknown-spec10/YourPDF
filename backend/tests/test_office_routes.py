"""Office conversion routes: discovery over a hand list, plus option validation."""

import ast
import io
from pathlib import Path

import pytest

ROUTERS = Path(__file__).resolve().parents[1] / "app" / "routers"

PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _docx_bytes() -> bytes:
    from docx import Document

    buffer = io.BytesIO()
    Document().save(buffer)
    return buffer.getvalue()


def _pptx_bytes() -> bytes:
    from pptx import Presentation

    presentation = Presentation()
    presentation.slides.add_slide(presentation.slide_layouts[6])
    buffer = io.BytesIO()
    presentation.save(buffer)
    return buffer.getvalue()


# path -> (field, [(filename, content, ctype)], expected detail)
# One bad package per route that runs the shared Office gate. For the merge routes one
# good file keeps the failure attributable to the bad package, not to a count rule.
def office_cases():
    docx_good = ("ok.docx", _docx_bytes(), DOCX)
    pptx_good = ("ok.pptx", _pptx_bytes(), PPTX)
    return {
        "/api/v1/docx-to-pdf": ("file", [("bad.docx", b"plain text", DOCX)], "not a valid DOCX"),
        "/api/v1/office/docx-to-images": (
            "file",
            [("bad.docx", b"plain text", DOCX)],
            "not a valid DOCX",
        ),
        "/api/v1/office/xlsx-to-pdf": (
            "file",
            [("bad.xlsx", b"plain text", XLSX)],
            "not a valid XLSX",
        ),
        "/api/v1/office/pptx-to-pdf": (
            "file",
            [("bad.pptx", b"plain text", PPTX)],
            "not a valid PPTX",
        ),
        "/api/v1/office/pptx-to-images": (
            "file",
            [("bad.pptx", b"plain text", PPTX)],
            "not a valid PPTX",
        ),
        "/api/v1/office/merge-docx": (
            "files",
            [docx_good, ("bad.docx", b"plain text", DOCX)],
            "not a valid DOCX",
        ),
        "/api/v1/office/merge-pptx": (
            "files",
            [pptx_good, ("bad.pptx", b"plain text", PPTX)],
            "not a valid PPTX",
        ),
    }


CASES = office_cases()


def _routes_running_the_office_gate() -> set[str]:
    """Every /api/v1 route whose handler calls the Office validation gate, read from source."""
    found: set[str] = set()
    for path in ROUTERS.glob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            calls_gate = any(
                isinstance(call.func, ast.Name)
                and call.func.id in {"validate_office_content", "validate_office_batch"}
                for call in ast.walk(node)
                if isinstance(call, ast.Call)
            )
            if not calls_gate:
                continue
            for deco in node.decorator_list:
                if (
                    isinstance(deco, ast.Call)
                    and isinstance(deco.func, ast.Attribute)
                    and deco.func.attr == "post"
                    and deco.args
                    and isinstance(deco.args[0], ast.Constant)
                ):
                    found.add("/api/v1" + deco.args[0].value)
    return found


def test_every_office_gate_route_has_a_case():
    """A new Office route must not be able to skip the invalid-package check."""
    assert set(CASES) == _routes_running_the_office_gate()


@pytest.mark.parametrize("path", list(CASES))
def test_invalid_office_package_is_refused(client, path):
    field, files, detail = CASES[path]
    response = client.post(path, files=[(field, f) for f in files])
    assert response.status_code == 400
    assert detail in response.json()["detail"]


@pytest.mark.parametrize("path", ["/api/v1/office/pptx-to-images", "/api/v1/office/docx-to-images"])
@pytest.mark.parametrize(
    "data, detail",
    [
        ({"format": "bmp"}, "Invalid format"),
        ({"dpi": "1"}, "dpi"),
        ({"dpi": "900"}, "dpi"),
        ({"quality": "0"}, "quality"),
        ({"quality": "101"}, "quality"),
    ],
)
def test_image_option_validation(client, path, data, detail):
    """Option errors are answered before any conversion runs (the package is valid)."""
    if "pptx" in path:
        file = ("a.pptx", _pptx_bytes(), PPTX)
    else:
        file = ("a.docx", _docx_bytes(), DOCX)
    response = client.post(path, files={"file": file}, data=data)
    assert response.status_code == 400
    assert detail.lower() in response.json()["detail"].lower()


@pytest.mark.parametrize(
    "path, task_attr, filename, payload_fn, ctype",
    [
        ("/api/v1/office/docx-to-images", "docx_to_images_task", "a.docx", _docx_bytes, DOCX),
        ("/api/v1/office/pptx-to-images", "pptx_to_images_task", "a.pptx", _pptx_bytes, PPTX),
    ],
)
@pytest.mark.parametrize(
    "submitted_format, expected_format, submitted_quality, expected_quality",
    [
        ("webp", "webp", "75", 75),
        ("jpeg", "jpg", "90", 90),
        ("PNG", "png", None, 85),
    ],
)
def test_office_image_routes_normalize_format_and_forward_quality(
    client,
    monkeypatch,
    tmp_path,
    path,
    task_attr,
    filename,
    payload_fn,
    ctype,
    submitted_format,
    expected_format,
    submitted_quality,
    expected_quality,
):
    """Office image routes accept WebP, normalize JPEG -> jpg, and forward quality."""
    from app.routers import office as office_router
    from app.tasks.common import FileArtifact

    captured: dict[str, object] = {}
    out_file = tmp_path / f"out.{expected_format}"
    out_file.write_bytes(b"img-bytes")

    def fake_task(
        relative_path, img_format, dpi, *, original_filename=None, pages="all", quality=85
    ):
        captured["format"] = img_format
        captured["dpi"] = dpi
        captured["pages"] = pages
        captured["quality"] = quality
        return FileArtifact(path=str(out_file), download_name=out_file.name, cleanup_paths=())

    monkeypatch.setattr(office_router, task_attr, fake_task)

    data = {"format": submitted_format, "dpi": "150", "pages": "1"}
    if submitted_quality is not None:
        data["quality"] = submitted_quality

    response = client.post(path, files={"file": (filename, payload_fn(), ctype)}, data=data)
    assert response.status_code == 200
    assert captured["format"] == expected_format
    assert captured["quality"] == expected_quality
    assert captured["dpi"] == 150
    assert captured["pages"] == "1"


@pytest.mark.parametrize("task_name", ["docx_to_images_task", "pptx_to_images_task"])
def test_office_image_tasks_forward_quality_to_rasterise(monkeypatch, tmp_path, task_name):
    """docx_to_images_task and pptx_to_images_task pass quality through to rasterise_pdf_to_images."""
    from app.tasks import office_tasks
    from app.tasks.common import FileArtifact

    src = tmp_path / "sample.bin"
    src.write_bytes(b"office")
    fake_pdf = tmp_path / "converted.pdf"
    fake_pdf.write_bytes(b"%PDF-1.4\n")
    out_img = tmp_path / "out.webp"
    out_img.write_bytes(b"RIFF")

    captured: dict[str, object] = {}

    monkeypatch.setattr(office_tasks, "_convert_docx_or_pptx_to_pdf", lambda _p, _d: str(fake_pdf))

    def fake_rasterise(pdf_path, img_format, dpi, **kwargs):
        captured["img_format"] = img_format
        captured["dpi"] = dpi
        captured["quality"] = kwargs.get("quality")
        return FileArtifact(path=str(out_img), download_name="out.webp", cleanup_paths=())

    monkeypatch.setattr(office_tasks, "rasterise_pdf_to_images", fake_rasterise)

    task_fn = getattr(office_tasks, task_name)
    artifact = task_fn(
        str(src), "webp", 200, original_filename="sample.docx", pages="1", quality=72
    )
    assert artifact.download_name == "out.webp"
    assert captured == {"img_format": "webp", "dpi": 200, "quality": 72}


def _xlsx_bytes() -> bytes:
    import openpyxl

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Col A", "Col B"])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


@pytest.mark.parametrize(
    "data, expected_orientation, expected_fit",
    [
        ({}, "auto", "none"),
        ({"orientation": "portrait", "fit_to_page": "fit_columns"}, "portrait", "fit_columns"),
        ({"orientation": " LANDSCAPE ", "fit_to_page": " FIT_SHEET "}, "landscape", "fit_sheet"),
    ],
)
def test_xlsx_to_pdf_route_forwards_normalized_layout_options(
    client, monkeypatch, tmp_path, data, expected_orientation, expected_fit
):
    """xlsx-to-pdf defaults to auto/none and normalizes orientation and fit_to_page."""
    from app.routers import office as office_router
    from app.tasks.common import FileArtifact

    captured: dict[str, object] = {}
    out_file = tmp_path / "converted_budget.pdf"
    out_file.write_bytes(b"%PDF-1.4\n")

    def fake_task(
        relative_path,
        *,
        original_filename=None,
        orientation="auto",
        fit_to_page="none",
    ):
        captured["orientation"] = orientation
        captured["fit_to_page"] = fit_to_page
        captured["original_filename"] = original_filename
        return FileArtifact(path=str(out_file), download_name=out_file.name, cleanup_paths=())

    monkeypatch.setattr(office_router, "xlsx_to_pdf_task", fake_task)

    response = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("budget.xlsx", _xlsx_bytes(), XLSX)},
        data=data,
    )
    assert response.status_code == 200
    assert captured == {
        "orientation": expected_orientation,
        "fit_to_page": expected_fit,
        "original_filename": "budget.xlsx",
    }


@pytest.mark.parametrize(
    "data, detail",
    [
        ({"orientation": "diagonal"}, "Invalid orientation"),
        ({"fit_to_page": "stretch"}, "Invalid fit_to_page"),
    ],
)
def test_xlsx_to_pdf_route_rejects_invalid_layout_options(client, data, detail):
    """Invalid orientation or fit_to_page values fail fast with HTTP 400."""
    response = client.post(
        "/api/v1/office/xlsx-to-pdf",
        files={"file": ("budget.xlsx", _xlsx_bytes(), XLSX)},
        data=data,
    )
    assert response.status_code == 400
    assert detail in response.json()["detail"]
