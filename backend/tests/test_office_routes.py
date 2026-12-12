"""Office conversion routes: discovery over a hand list, plus option validation."""

import ast
import io
from pathlib import Path

import pytest

ROUTERS = Path(__file__).resolve().parents[1] / "app" / "routers"

PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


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
    """Every /api/v1 route whose handler calls validate_office_content, read from source."""
    found: set[str] = set()
    for path in ROUTERS.glob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            calls_gate = any(
                isinstance(call.func, ast.Name) and call.func.id == "validate_office_content"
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
        ({"format": "webp"}, "Invalid format"),
        ({"dpi": "1"}, "dpi"),
        ({"dpi": "900"}, "dpi"),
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
