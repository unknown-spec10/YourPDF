from __future__ import annotations

import io
import json

import pytest
from fastapi.testclient import TestClient
from pypdf import PdfReader, PdfWriter
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from app.config import settings
from app.storage import tmp_root
from app.workers.runner import WorkerTimeout

PDF = "application/pdf"


def _pdf(text: str = "workflow page", pages: int = 1) -> bytes:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    for index in range(pages):
        c.setFont("Helvetica", 12)
        c.drawString(72, 720, f"{text} {index + 1}")
        c.showPage()
    c.save()
    return buffer.getvalue()


def _encrypted_pdf(password: str = "secret") -> bytes:
    reader = PdfReader(io.BytesIO(_pdf()))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt(password)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def _steps(*items: dict) -> str:
    return json.dumps(list(items))


def _post(client: TestClient, steps: str, files: list[tuple[str, str, bytes, str]]):
    return client.post("/api/v1/workflow/run", files=files, data={"steps": steps})


def _one(pdf: bytes | None = None):
    return [("files", ("one.pdf", pdf or _pdf(), PDF))]


def _two(first: bytes | None = None, second: bytes | None = None):
    return [
        ("files", ("one.pdf", first or _pdf("first"), PDF)),
        ("files", ("two.pdf", second or _pdf("second"), PDF)),
    ]


# --- successful chains -----------------------------------------------------------------


def test_two_step_chain_produces_a_pdf(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "compress", "options": {"level": "medium"}},
            {"tool": "page_numbers", "options": {"position": "bottom-center"}},
        ),
        _one(),
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    assert "content-length" not in response.headers
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    assert "Page 1 of 1" in reader.pages[0].extract_text()


def test_merge_compress_page_numbers_chain(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "merge", "options": {}},
            {"tool": "compress", "options": {"level": "medium"}},
            {"tool": "page_numbers", "options": {"position": "top-right"}},
        ),
        _two(),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2
    assert "Page 2 of 2" in reader.pages[1].extract_text()


def test_compress_step_accepts_target_kb(client: TestClient):
    response = _post(
        client,
        _steps({"tool": "compress", "options": {"target_kb": 200}}),
        _one(),
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"


def test_compress_step_rejects_level_and_target_together(client: TestClient):
    response = _post(
        client,
        _steps({"tool": "compress", "options": {"level": "medium", "target_kb": 200}}),
        _one(),
    )

    assert response.status_code == 400


def test_legacy_api_mount_serves_the_same_workflow(client: TestClient):
    response = client.post(
        "/api/workflow/run",
        files=_one(),
        data={"steps": _steps({"tool": "rotate", "options": {"angle": 90}})},
    )

    assert response.status_code == 200, response.text
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 1


def test_protect_must_be_final_and_produces_an_encrypted_pdf(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "compress", "options": {"level": "high"}},
            {"tool": "protect", "options": {"password": "workflow-pass"}},
        ),
        _one(),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert reader.is_encrypted
    assert reader.decrypt("workflow-pass") > 0


def test_watermark_tile_string_and_bool_permissions_flag_are_400(client: TestClient):
    tile = _post(
        client,
        _steps({"tool": "watermark", "options": {"text": "X", "tile": "yes"}}),
        _one(),
    )
    assert tile.status_code == 400
    assert "tile" in tile.json()["detail"]

    flag = _post(
        client,
        _steps(
            {"tool": "protect", "options": {"password": "workflow-pass", "permissions_flag": True}}
        ),
        _one(),
    )
    assert flag.status_code == 400
    detail = flag.json()["detail"].lower()
    assert "permissions settings" in detail
    assert "permissions_flag" not in detail
    assert "bitmask" not in detail


def test_watermark_and_numbers_reach_the_final_pdf(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "watermark", "options": {"text": "WORKFLOW MARK", "opacity": 0.4}},
            {"tool": "page_numbers", "options": {"position": "bottom-left"}},
        ),
        _one(),
    )

    assert response.status_code == 200, response.text
    text = PdfReader(io.BytesIO(response.content)).pages[0].extract_text()
    assert "WORKFLOW MARK" in text
    assert "Page 1 of 1" in text


def test_workflow_watermark_rejects_unknown_color(client: TestClient):
    # Tightened contract: preset names and #RGB/#RRGGBB only; anything else is a 400
    # (previously an unknown color silently fell back to gray inside the task).
    response = _post(
        client,
        _steps({"tool": "watermark", "options": {"text": "X", "color": "purple"}}),
        _one(),
    )

    assert response.status_code == 400


def test_split_range_and_organize_steps_execute_end_to_end(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "merge", "options": {}},
            {"tool": "split_range", "options": {"pages": "2-4"}},
            {"tool": "organize", "options": {"page_order": "3, 1"}},
        ),
        _two(_pdf("alpha", pages=2), _pdf("beta", pages=3)),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2
    # Merged pages: 1=alpha 1, 2=alpha 2, 3=beta 1, 4=beta 2, 5=beta 3
    # split_range 2-4 -> [alpha 2, beta 1, beta 2]
    # organize 3, 1 -> [beta 2, alpha 2]
    assert "beta 2" in reader.pages[0].extract_text()
    assert "alpha 2" in reader.pages[1].extract_text()


def test_split_range_out_of_range_returns_400(client: TestClient):
    response = _post(
        client,
        _steps({"tool": "split_range", "options": {"pages": "1-5"}}),
        _one(_pdf("short", pages=2)),
    )

    assert response.status_code == 400
    assert "split_range" in response.json()["detail"]


def test_organize_validation_rejects_missing_or_unknown_options(client: TestClient):
    missing = _post(
        client,
        _steps({"tool": "organize", "options": {}}),
        _one(),
    )
    assert missing.status_code == 400

    unknown = _post(
        client,
        _steps({"tool": "split_range", "options": {"pages": "1", "mode": "all"}}),
        _one(),
    )
    assert unknown.status_code == 400


# --- validation ------------------------------------------------------------------------


@pytest.mark.parametrize(
    "steps",
    [
        "[]",
        "",
        "not-json",
        _steps(*[{"tool": "compress", "options": {}}] * 6),
        _steps({"tool": "bogus", "options": {}}),
        _steps(
            {"tool": "compress", "options": {}},
            {"tool": "merge", "options": {}},
        ),
        _steps(
            {"tool": "protect", "options": {"password": "x"}},
            {"tool": "compress", "options": {}},
        ),
        _steps({"tool": "rotate", "options": {"angle": 45}}),
        _steps({"tool": "page_numbers", "options": {"start": 3}}),
        _steps({"tool": "watermark", "options": {}}),
        _steps({"tool": "ocr", "options": {"language": "xyz"}}),
        _steps({"tool": "ocr", "options": {"language": 123}}),
        _steps({"tool": "ocr", "options": {"language": "eng+deu+fra+spa"}}),
        _steps({"tool": "ocr", "options": {"ocr_mode": "invalid"}}),
        _steps({"tool": "ocr", "options": {"auto_rotate": "true"}}),
        _steps({"tool": "ocr", "options": {"output_format": "txt"}}),
        _steps({"tool": "compress", "options": {"level": "ultra"}}),
        _steps({"tool": "compress", "options": {"quality": "medium"}}),
    ],
)
def test_invalid_steps_are_400(client: TestClient, steps: str):
    response = _post(client, steps, _one())
    assert response.status_code == 400, response.text


def test_merge_requires_multiple_files(client: TestClient):
    response = _post(client, _steps({"tool": "merge", "options": {}}), _one())
    assert response.status_code == 400
    assert "at least 2" in response.json()["detail"]


def test_non_merge_requires_one_file(client: TestClient):
    response = _post(
        client,
        _steps({"tool": "compress", "options": {}}),
        _two(),
    )
    assert response.status_code == 400
    assert "exactly one" in response.json()["detail"]


def test_total_size_is_413(client: TestClient, monkeypatch):
    monkeypatch.setattr(settings, "max_total_upload_mb", 1)
    payload = b"%PDF-1.4" + b"x" * (700 * 1024)

    response = _post(client, _steps({"tool": "merge", "options": {}}), _two(payload, payload))

    assert response.status_code == 413
    assert "over the 1 MB limit" in response.json()["detail"]


# --- encryption ------------------------------------------------------------------------


def test_encrypted_pdf_needs_unlock_as_step_one(client: TestClient):
    encrypted = _encrypted_pdf("secret")
    response = _post(
        client,
        _steps({"tool": "compress", "options": {}}),
        _one(encrypted),
    )

    assert response.status_code == 422
    assert response.json()["code"] == "ENCRYPTED_PDF"

    response = _post(
        client,
        _steps(
            {"tool": "unlock", "options": {"password": "secret"}},
            {"tool": "compress", "options": {"level": "high"}},
        ),
        _one(encrypted),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert not reader.is_encrypted
    assert len(reader.pages) == 1


def test_wrong_unlock_password_is_400(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "unlock", "options": {"password": "wrong"}},
            {"tool": "compress", "options": {}},
        ),
        _one(_encrypted_pdf("secret")),
    )

    assert response.status_code == 400
    assert "password" in response.json()["detail"].lower()


def test_encrypted_pdf_cannot_be_protected_without_unlocking(client: TestClient):
    response = _post(
        client,
        _steps({"tool": "protect", "options": {"password": "new-pass"}}),
        _one(_encrypted_pdf("secret")),
    )

    assert response.status_code == 422
    assert response.json()["code"] == "ENCRYPTED_PDF"


# --- timeout and cleanup ---------------------------------------------------------------


def test_ocr_preprocess_extends_the_workflow_deadline(monkeypatch):
    import app.tasks.pdf.workflow as workflow_module
    from app.tasks.pdf.enhance_scan.spec import ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC

    seen = {}

    class FakeRun:
        files = {"pdf": b"%PDF-1.4"}
        payload = {}

    def fake_worker(module, request, *, timeout_sec, prefix="worker_"):
        seen["timeout"] = timeout_sec
        return FakeRun()

    monkeypatch.setattr(workflow_module, "run_json_worker", fake_worker)

    workflow_module.workflow_task(
        ["tmp/does-not-exist.pdf"],
        steps=[{"tool": "ocr", "options": {"language": "eng", "preprocess": True}}],
    )

    assert seen["timeout"] >= ENHANCE_OCR_WORKFLOW_TIMEOUT_SEC


def test_workflow_timeout_is_504(client: TestClient, monkeypatch):
    import app.routers.pdf as pdf_router
    from app.tasks.common import cleanup_paths

    def timeout(paths, *args, **kwargs):
        cleanup_paths(*paths)
        raise WorkerTimeout(
            "Processing timed out, the file may be too complex.",
            code="PROCESSING_TIMEOUT",
        )

    monkeypatch.setattr(pdf_router, "workflow_task", timeout)
    response = _post(
        client,
        _steps({"tool": "rotate", "options": {"angle": 90}}),
        _one(),
    )

    assert response.status_code == 504
    assert response.json()["code"] == "PROCESSING_TIMEOUT"


def _workflow_debris():
    root = tmp_root()
    from pathlib import Path

    return {
        path.name
        for pattern in ("workflow_*", "worker_*", "step_*")
        for path in Path(root).glob(pattern)
    }


def test_intermediate_files_are_cleaned_on_success(client: TestClient):
    before = _workflow_debris()
    response = _post(
        client,
        _steps(
            {"tool": "rotate", "options": {"angle": 90}},
            {"tool": "page_numbers", "options": {}},
        ),
        _one(),
    )
    assert response.status_code == 200, response.text
    assert _workflow_debris() == before


def test_intermediate_files_are_cleaned_on_failure(client: TestClient):
    before = _workflow_debris()
    response = _post(
        client,
        _steps({"tool": "compress", "options": {}}),
        _one(_encrypted_pdf("secret")),
    )
    assert response.status_code == 422
    assert _workflow_debris() == before


# --- expanded options parity -----------------------------------------------------------


def test_page_numbers_supports_all_standalone_options(client: TestClient):
    response = _post(
        client,
        _steps(
            {
                "tool": "page_numbers",
                "options": {
                    "position": "top-left",
                    "pages": "all",
                    "skip_first": 1,
                    "start_number": 10,
                    "format_template": "Sec {n}/{total}",
                    "font_name": "Courier-Bold",
                    "font_size": 14,
                    "color": "dark-blue",
                    "margin": 48.0,
                    "page_mode": "facing",
                },
            }
        ),
        _one(_pdf("report", pages=3)),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 3
    assert "Sec " not in reader.pages[0].extract_text()
    assert "Sec 10/11" in reader.pages[1].extract_text()
    assert "Sec 11/11" in reader.pages[2].extract_text()


def test_watermark_supports_position_tile_and_layer(client: TestClient):
    response = _post(
        client,
        _steps(
            {
                "tool": "watermark",
                "options": {
                    "text": "TILED MARK",
                    "color": "blue",
                    "opacity": 0.25,
                    "rotation": 30,
                    "font_size": 24,
                    "pages": "1",
                    "position": "top-left",
                    "tile": True,
                    "layer": "below",
                },
            }
        ),
        _one(_pdf("body", pages=2)),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert "TILED MARK" in reader.pages[0].extract_text()
    assert "TILED MARK" not in reader.pages[1].extract_text()


def test_protect_supports_owner_password_and_permissions_only(client: TestClient):
    from pypdf.constants import UserAccessPermissions

    # Allow only printing (bit 4) with no open password
    response = _post(
        client,
        _steps(
            {
                "tool": "protect",
                "options": {
                    "owner_password": "admin-secret",
                    "permissions_flag": int(UserAccessPermissions.PRINT),
                },
            }
        ),
        _one(),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert reader.is_encrypted
    # Opens with empty user password (permissions-only protection)
    assert reader.decrypt("") > 0


def test_protect_supports_combined_open_and_owner_passwords(client: TestClient):
    from pypdf.constants import UserAccessPermissions

    response = _post(
        client,
        _steps(
            {
                "tool": "protect",
                "options": {
                    "password": "user-pass",
                    "owner_password": "owner-pass",
                    "permissions_flag": int(UserAccessPermissions.PRINT),
                },
            }
        ),
        _one(),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert reader.is_encrypted
    assert reader.decrypt("user-pass") > 0


@pytest.mark.parametrize(
    "steps",
    [
        # page_numbers invalid values
        _steps({"tool": "page_numbers", "options": {"page_mode": "booklet"}}),
        _steps({"tool": "page_numbers", "options": {"skip_first": -1}}),
        _steps({"tool": "page_numbers", "options": {"start_number": 0}}),
        _steps({"tool": "page_numbers", "options": {"format_template": "   "}}),
        _steps({"tool": "page_numbers", "options": {"font_name": "ComicSans"}}),
        _steps({"tool": "page_numbers", "options": {"font_size": 4}}),
        _steps({"tool": "page_numbers", "options": {"color": "purple"}}),
        _steps({"tool": "page_numbers", "options": {"margin": 2.0}}),
        # watermark invalid values
        _steps({"tool": "watermark", "options": {"text": "X", "position": "diagonal"}}),
        _steps({"tool": "watermark", "options": {"text": "X", "tile": "true"}}),
        _steps({"tool": "watermark", "options": {"text": "X", "layer": "middle"}}),
        _steps({"tool": "watermark", "options": {"text": "X", "color": "neon"}}),
        # protect invalid values
        _steps({"tool": "protect", "options": {}}),
        _steps({"tool": "protect", "options": {"password": "open", "permissions_flag": 4}}),
        _steps({"tool": "protect", "options": {"owner_password": "adm", "permissions_flag": True}}),
        _steps({"tool": "protect", "options": {"owner_password": "adm", "permissions_flag": -1}}),
        _steps(
            {"tool": "protect", "options": {"owner_password": "adm", "permissions_flag": 999999}}
        ),
        # ocr preprocess conflict
        _steps({"tool": "ocr", "options": {"preprocess": True, "ocr_mode": "redo"}}),
        _steps({"tool": "ocr", "options": {"preprocess": True, "ocr_mode": "force"}}),
    ],
)
def test_expanded_invalid_options_are_400(client: TestClient, steps: str):
    response = _post(client, steps, _one())
    assert response.status_code == 400, response.text


def test_annotate_spec_is_pure_leaf_module():
    import ast
    from pathlib import Path

    source = (
        Path(__file__).resolve().parent.parent / "app" / "tasks" / "pdf" / "annotate_spec.py"
    ).read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])
    assert "pypdf" not in imported
    assert "reportlab" not in imported
    assert "fastapi" not in imported
    assert "starlette" not in imported


@pytest.mark.parametrize(
    "steps",
    [
        _steps({"tool": "split_range", "options": {"pages": "abc"}}),
        _steps({"tool": "split_range", "options": {"pages": "5-2"}}),
        _steps({"tool": "split_range", "options": {"pages": "-3"}}),
        _steps({"tool": "organize", "options": {"page_order": "1--3"}}),
        _steps({"tool": "organize", "options": {"page_order": "-3"}}),
        _steps({"tool": "watermark", "options": {"text": "X", "pages": "5-2"}}),
        _steps({"tool": "watermark", "options": {"text": "X", "pages": "abc"}}),
        _steps({"tool": "page_numbers", "options": {"pages": "0"}}),
        _steps({"tool": "page_numbers", "options": {"pages": "-"}}),
    ],
)
def test_workflow_run_rejects_malformed_page_specs_before_upload_or_worker(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, steps: str
):
    from app.routers import pdf as pdf_router

    def _fail_upload(*args, **kwargs):
        raise AssertionError("save_multi_upload must not be called for invalid step specs")

    def _fail_worker(*args, **kwargs):
        raise AssertionError("workflow_task must not be spawned for invalid step specs")

    monkeypatch.setattr(pdf_router, "save_multi_upload", _fail_upload)
    monkeypatch.setattr(pdf_router, "workflow_task", _fail_worker)

    response = _post(client, steps, _one(_pdf("sample", pages=3)))
    assert response.status_code == 400, response.text


def test_workflow_run_accepts_open_start_pages_for_watermark_and_page_numbers(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "watermark", "options": {"text": "FRONT", "pages": "-2"}},
            {"tool": "page_numbers", "options": {"pages": "-2", "position": "bottom-center"}},
        ),
        _one(_pdf("doc", pages=3)),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 3
    assert "FRONT" in reader.pages[0].extract_text()
    assert "FRONT" in reader.pages[1].extract_text()
    assert "FRONT" not in reader.pages[2].extract_text()
    assert "Page 1 of 2" in reader.pages[0].extract_text()
    assert "Page 2 of 2" in reader.pages[1].extract_text()
    assert "Page " not in reader.pages[2].extract_text()


# --- parity: repair, crop, metadata, and expanded compress/rotate/watermark ------------


def _png_bytes() -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGBA", (32, 32), (220, 60, 40, 200)).save(buf, format="PNG")
    return buf.getvalue()


def test_workflow_spec_preserves_parent_worker_import_boundary():
    import ast
    from pathlib import Path

    source = (
        Path(__file__).resolve().parent.parent / "app" / "tasks" / "pdf" / "workflow_spec.py"
    ).read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])
    for forbidden in ("pypdf", "pymupdf", "fitz", "pikepdf", "reportlab"):
        assert forbidden not in imported


def test_repair_crop_and_metadata_chain_end_to_end(client: TestClient):
    response = _post(
        client,
        _steps(
            {"tool": "repair", "options": {"mode": "auto"}},
            {
                "tool": "crop",
                "options": {"x0": 0.1, "y0": 0.1, "x1": 0.9, "y1": 0.9, "pages": "1"},
            },
            {
                "tool": "metadata",
                "options": {
                    "mode": "edit",
                    "standard_fields": {"title": "Invoice Q4", "author": "YourPDF"},
                    "custom_fields": {"Department": "Finance"},
                    "clear_xmp": False,
                },
            },
        ),
        _one(_pdf("invoice", pages=2)),
    )

    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2
    p0_w = float(reader.pages[0].cropbox.width)
    p1_w = float(reader.pages[1].cropbox.width)
    assert p0_w < p1_w
    meta = reader.metadata
    assert meta is not None
    assert meta.title == "Invoice Q4"
    assert meta.author == "YourPDF"
    assert meta.get("/Department") == "Finance"


def test_workflow_repair_step_recovers_corrupt_xref_pdf(client: TestClient):
    """The workflow repair step runs through the isolated repair worker and recovers pages."""
    raw = _pdf("recover me")
    xref_idx = raw.rfind(b"xref")
    assert xref_idx != -1
    damaged = raw[:xref_idx] + b"\n%%EOF\n"

    response = _post(
        client,
        _steps({"tool": "repair", "options": {"mode": "auto"}}),
        _one(damaged),
    )
    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1


def test_workflow_rejects_unreferenced_watermark_asset(client: TestClient):
    before = _workflow_debris()
    response = client.post(
        "/api/v1/workflow/run",
        files=[
            ("files", ("one.pdf", _pdf(), PDF)),
            ("assets", ("company-logo.png", _png_bytes(), "image/png")),
        ],
        data={
            "steps": _steps({"tool": "compress", "options": {"level": "medium"}}),
            "asset_keys": ["logo_1"],
        },
    )
    assert response.status_code == 400
    assert "Unreferenced" in response.json()["detail"]
    assert _workflow_debris() == before


def test_rotate_page_rotations_allows_zero_entry_with_nonzero_sibling(client: TestClient):
    response = _post(
        client,
        _steps({"tool": "rotate", "options": {"page_rotations": {"1": 0, "2": 90}}}),
        _one(_pdf(pages=2)),
    )
    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2


def test_metadata_scrub_mode_removes_metadata(client: TestClient):
    edited = _post(
        client,
        _steps(
            {
                "tool": "metadata",
                "options": {
                    "mode": "edit",
                    "standard_fields": {"title": "Secret Title", "author": "Secret Author"},
                },
            }
        ),
        _one(),
    )
    assert edited.status_code == 200, edited.text

    scrubbed = _post(
        client,
        _steps({"tool": "metadata", "options": {"mode": "scrub"}}),
        _one(edited.content),
    )
    assert scrubbed.status_code == 200, scrubbed.text
    meta = PdfReader(io.BytesIO(scrubbed.content)).metadata
    assert not meta or not (meta.title or meta.author)


@pytest.mark.parametrize(
    "tool_step",
    [
        {"tool": "repair", "options": {"mode": "auto"}},
        {"tool": "crop", "options": {"x0": 0.1, "y0": 0.1, "x1": 0.9, "y1": 0.9}},
        {"tool": "metadata", "options": {"mode": "scrub"}},
    ],
)
def test_repair_crop_metadata_reject_encrypted_input_without_unlock(
    client: TestClient, tool_step: dict
):
    response = _post(client, _steps(tool_step), _one(_encrypted_pdf("secret")))
    assert response.status_code == 422
    assert response.json()["code"] == "ENCRYPTED_PDF"


def test_rotate_page_rotations_only_and_combined_with_angle(client: TestClient):
    only_overrides = _post(
        client,
        _steps({"tool": "rotate", "options": {"page_rotations": {"2": 90}}}),
        _one(_pdf("multi", pages=2)),
    )
    assert only_overrides.status_code == 200, only_overrides.text
    reader = PdfReader(io.BytesIO(only_overrides.content))
    assert (reader.pages[0].rotation or 0) % 360 == 0
    assert (reader.pages[1].rotation or 0) % 360 == 90

    combined = _post(
        client,
        _steps({"tool": "rotate", "options": {"angle": 180, "page_rotations": {"2": 90}}}),
        _one(_pdf("multi", pages=2)),
    )
    assert combined.status_code == 200, combined.text
    reader2 = PdfReader(io.BytesIO(combined.content))
    assert (reader2.pages[0].rotation or 0) % 360 == 180
    assert (reader2.pages[1].rotation or 0) % 360 == 90


def test_compress_forwards_grayscale_and_linearize_to_compress_task(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    from types import SimpleNamespace

    from app.tasks.common import FileArtifact
    from app.tasks.pdf import workflow_engine

    src = tmp_path / "in.pdf"
    src.write_bytes(_pdf())
    out = tmp_path / "out.pdf"
    out.write_bytes(_pdf())
    captured: dict = {}

    def fake_compress(
        file_path,
        quality,
        original_filename=None,
        target_kb=None,
        *,
        grayscale=False,
        linearize=False,
    ):
        captured.update(
            {
                "quality": quality,
                "target_kb": target_kb,
                "grayscale": grayscale,
                "linearize": linearize,
            }
        )
        return SimpleNamespace(
            output=FileArtifact(path=str(out), download_name="compressed.pdf"),
        )

    monkeypatch.setattr(workflow_engine, "compress_pdf_task", fake_compress)
    workflow_engine._run_path_step(
        "compress",
        {"level": "high", "grayscale": True, "linearize": True},
        str(src),
    )
    assert captured == {
        "quality": "high",
        "target_kb": None,
        "grayscale": True,
        "linearize": True,
    }


def test_compress_accepts_grayscale_and_linearize_flags(client: TestClient):
    import shutil

    if not shutil.which("gs") and not shutil.which("gswin64c"):
        pytest.skip("Ghostscript not installed")
    response = _post(
        client,
        _steps(
            {
                "tool": "compress",
                "options": {"level": "medium", "grayscale": True, "linearize": True},
            }
        ),
        _one(),
    )
    assert response.status_code == 200, response.text
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 1


def test_watermark_supports_font_name_and_hex_colors(client: TestClient):
    response = _post(
        client,
        _steps(
            {
                "tool": "watermark",
                "options": {
                    "text": "SERIF HEX",
                    "font_name": "Times-Bold",
                    "color": "#1A5",
                    "opacity": 0.4,
                },
            }
        ),
        _one(),
    )
    assert response.status_code == 200, response.text
    assert "SERIF HEX" in PdfReader(io.BytesIO(response.content)).pages[0].extract_text()


def test_watermark_image_upload_succeeds_and_cleans_up_temp_files(client: TestClient):
    before = _workflow_debris()
    response = client.post(
        "/api/v1/workflow/run",
        files=[
            ("files", ("one.pdf", _pdf("logo target"), PDF)),
            ("assets", ("company-logo.png", _png_bytes(), "image/png")),
        ],
        data={
            "steps": _steps(
                {"tool": "metadata", "options": {"mode": "scrub"}},
                {
                    "tool": "watermark",
                    "options": {
                        "asset_key": "logo_1",
                        "image_scale": 0.3,
                        "opacity": 0.35,
                        "rotation": 0,
                        "pages": "all",
                    },
                },
            ),
            "asset_keys": ["logo_1"],
        },
    )
    assert response.status_code == 200, response.text
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    assert _workflow_debris() == before


def test_watermark_image_missing_or_invalid_asset_returns_400_and_cleans_up(client: TestClient):
    before = _workflow_debris()
    missing = _post(
        client,
        _steps({"tool": "watermark", "options": {"asset_key": "logo_1", "image_scale": 0.25}}),
        _one(),
    )
    assert missing.status_code == 400
    assert "logo_1" in missing.json()["detail"]

    bad_image = client.post(
        "/api/v1/workflow/run",
        files=[
            ("files", ("one.pdf", _pdf(), PDF)),
            ("assets", ("fake.png", b"not a real png", "image/png")),
        ],
        data={
            "steps": _steps({"tool": "watermark", "options": {"asset_key": "logo_1"}}),
            "asset_keys": ["logo_1"],
        },
    )
    assert bad_image.status_code == 400
    assert _workflow_debris() == before


@pytest.mark.parametrize(
    "steps",
    [
        # repair invalid mode
        _steps({"tool": "repair", "options": {"mode": "turbo"}}),
        # crop invalid bounds & pages
        _steps({"tool": "crop", "options": {"x0": 0.8, "y0": 0.1, "x1": 0.2, "y1": 0.9}}),
        _steps({"tool": "crop", "options": {"x0": -0.1, "y0": 0.1, "x1": 0.9, "y1": 0.9}}),
        _steps({"tool": "crop", "options": {"x0": 0.1, "y0": 0.1, "x1": 0.9}}),
        _steps(
            {
                "tool": "crop",
                "options": {"x0": 0.1, "y0": 0.1, "x1": 0.9, "y1": 0.9, "pages": "5-2"},
            }
        ),
        # metadata invalid mode & fields
        _steps({"tool": "metadata", "options": {"mode": "erase"}}),
        _steps(
            {
                "tool": "metadata",
                "options": {"mode": "edit", "standard_fields": {"unknown_field": "x"}},
            }
        ),
        _steps(
            {
                "tool": "metadata",
                "options": {"mode": "edit", "custom_fields": {"Bad Key": "x"}},
            }
        ),
        _steps({"tool": "metadata", "options": {"mode": "edit", "clear_xmp": "yes"}}),
        # compress invalid booleans
        _steps({"tool": "compress", "options": {"grayscale": "yes"}}),
        _steps({"tool": "compress", "options": {"linearize": 1}}),
        # rotate invalid page_rotations
        _steps({"tool": "rotate", "options": {}}),
        _steps({"tool": "rotate", "options": {"page_rotations": {}}}),
        _steps({"tool": "rotate", "options": {"page_rotations": {"0": 90}}}),
        _steps({"tool": "rotate", "options": {"page_rotations": {"1": 0}}}),
        _steps({"tool": "rotate", "options": {"page_rotations": {"1": 360}}}),
        # watermark invalid font, hex, image_scale, asset_key
        _steps({"tool": "watermark", "options": {"text": "X", "font_name": "ComicSans"}}),
        _steps({"tool": "watermark", "options": {"text": "X", "color": "#12345"}}),
        _steps({"tool": "watermark", "options": {"asset_key": "../evil"}}),
        _steps({"tool": "watermark", "options": {"asset_key": "logo", "image_scale": 1.5}}),
    ],
)
def test_new_parity_invalid_options_are_400(client: TestClient, steps: str):
    response = _post(client, steps, _one())
    assert response.status_code == 400, response.text


def test_step_failure_preserves_domain_error_code_and_unlock_failed():
    from app.errors import InvalidRequest
    from app.tasks.pdf.workflow_engine import _step_failure

    corrupt = _step_failure(
        0,
        "flatten",
        InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated.",
            status_code=422,
            code="CORRUPT_PDF",
        ),
    )
    assert corrupt.http_status == 422
    assert corrupt.code == "CORRUPT_PDF"
    assert "Step 1 (flatten) failed:" in corrupt.detail

    unlock_failed = _step_failure(0, "unlock", ValueError("Incorrect password."))
    assert unlock_failed.http_status == 400
    assert unlock_failed.code == "UNLOCK_FAILED"


def test_workflow_run_preserves_corrupt_pdf_code_from_failing_step(client: TestClient):
    corrupt_bytes = b"%PDF-1.4\nnot-a-valid-pdf-stream"
    response = _post(
        client,
        _steps(
            {"tool": "flatten", "options": {"flatten_forms": True, "flatten_annotations": True}}
        ),
        _one(corrupt_bytes),
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "CORRUPT_PDF"
    assert "Step 1 (flatten) failed:" in body["detail"]
