"""Architecture guards: cheap source-level tests for invariants the types cannot express.

These exist because three separate bugs shipped from the same root cause — a rule that all
three routers were supposed to follow, enforced only by memory:

- the image router was not streaming, so large downloads hit the 32 MiB cap;
- `/sign` was the only multi-file endpoint without the aggregate cap;
- limits were copy-pasted into 23 call sites and drifted.

Each test below fails on the *shape of the code*, not on a behavioural sample, so the next
router or endpoint cannot quietly opt out.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.http_io import MEDIA_TYPES, file_response
from app.main import app as client_app

BACKEND = Path(__file__).resolve().parents[1]
APP = BACKEND / "app"
ROUTERS = sorted((APP / "routers").glob("*.py"))
ROUTER_SOURCES = {path.name: path.read_text(encoding="utf-8") for path in ROUTERS}


def _png() -> bytes:
    from io import BytesIO

    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (16, 16), (10, 90, 200)).save(buf, format="PNG")
    return buf.getvalue()


def _pdf() -> bytes:
    from io import BytesIO

    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    buf = BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    c.drawString(72, 720, "architecture guard")
    c.showPage()
    c.save()
    return buf.getvalue()


def _docx() -> bytes:
    from io import BytesIO

    from docx import Document

    buf = BytesIO()
    doc = Document()
    doc.add_paragraph("architecture guard")
    doc.save(buf)
    return buf.getvalue()


# --- every unary file response is streamed ---------------------------------------------


@pytest.mark.parametrize(
    ("endpoint", "files", "data"),
    [
        (
            "/api/v1/extract-text",
            {"file": ("a.pdf", _pdf(), "application/pdf")},
            {"export_txt": "true"},
        ),
        (
            "/api/v1/image/convert",
            {"file": ("a.png", _png(), "image/png")},
            {"target_format": "webp"},
        ),
    ],
)
def test_file_responses_are_streamed(client, endpoint, files, data):
    """Chunked framing is what lets a result exceed the host's 32 MiB response cap.

    One endpoint per router generation: the image router was the one that regressed, and the
    previous test only covered the PDF router.
    """
    response = client.post(endpoint, files=files, data=data)

    assert response.status_code == 200, response.text
    assert "content-length" not in response.headers, endpoint
    assert response.content


def test_no_router_builds_a_length_delimited_response():
    """Source-level: a new endpoint cannot reintroduce `Response(content=...)` for a file."""
    offenders = [
        name
        for name, source in ROUTER_SOURCES.items()
        # JSONResponse is not a file response; it may carry a Content-Length. Only a
        # plain Response(content=...) would silently re-introduce the 32 MiB file cap.
        if re.search(r"(?<!JSON)Response\(\s*content=", source)
    ]
    assert not offenders, f"routers returning a length-delimited response: {offenders}"


def test_file_response_helper_streams():
    response = file_response(b"payload", "out.pdf")

    assert "content-length" not in dict(response.headers)
    assert response.media_type == "application/pdf"


# --- the media table covers everything a router can emit -------------------------------


def test_media_types_cover_every_output_extension():
    """A missing entry silently becomes application/octet-stream on a real download."""
    expected = {
        ".pdf",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".bmp",
        ".tif",
        ".tiff",
        ".gif",
        ".svg",
        ".txt",
        ".md",
        ".zip",
        ".docx",
        ".pptx",
        ".xlsx",
    }
    assert expected <= set(MEDIA_TYPES)


# --- the aggregate cap is on every multi-file endpoint ---------------------------------


def test_every_multi_file_endpoint_checks_the_aggregate_size():
    """`/sign` was missed once: two files in one body, only per-file checks.

    The set is discovered from the router source rather than counted by hand, so a new
    two-file endpoint cannot opt out by being added to a hardcoded list.
    """
    import ast

    checked: list[str] = []
    missing: list[str] = []
    for name, source in ROUTER_SOURCES.items():
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            is_multi = _is_multi_file_function(node)
            if not is_multi:
                continue
            checked.append(f"{name}:{node.name}")
            segment = ast.get_source_segment(source, node) or ""
            # `validate_pdf_pair` is a validated shorthand: the assertion below proves it really
            # performs the aggregate check, so accepting it here cannot hide a missing cap.
            if "validate_total_size(" not in segment and "validate_pdf_pair(" not in segment:
                missing.append(f"{name}:{node.name}")

    assert not missing, f"multi-file endpoints without the aggregate cap: {missing}"
    # merge, images-to-pdf, sign, compare/text, compare/visual, merge-docx, merge-pptx,
    # workflow/run
    assert len(checked) >= 8, checked


def test_multi_file_detection_accepts_typing_list():
    """`List[UploadFile]` is the same shape as `list[UploadFile]`; a textual check misses it."""
    node = ast.parse("def f(files: List[UploadFile] = File(...)): pass").body[0]
    assert _is_multi_file_function(node)

    other = ast.parse("def f(file: UploadFile = File(...)): pass").body[0]
    assert not _is_multi_file_function(other)

    validation_source = (APP / "validation.py").read_text(encoding="utf-8")
    pair_body = validation_source.split("def validate_pdf_pair(", 1)[1].split("\ndef ", 1)[0]
    assert "validate_total_size(" in pair_body, "validate_pdf_pair lost the aggregate check"


# --- every PDF upload goes through one gate -------------------------------------------


def test_every_pdf_endpoint_uses_the_shared_upload_gate():
    """The size→extension→magic trio was copy-pasted ~20 times and drifted once.

    Written as "anything that saves a `.pdf` upload must call the gate", so a new endpoint
    is covered the moment it exists rather than when someone remembers to add it to a list.
    """
    import ast

    offenders: list[str] = []
    for name, source in ROUTER_SOURCES.items():
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            segment = ast.get_source_segment(source, node) or ""
            saves_pdf = re.search(r"save_(?:upload_file|multi_upload)\([^)]*\"\.pdf\"", segment)
            if not saves_pdf:
                continue
            if "validate_pdf_upload(" not in segment and "validate_pdf_pair(" not in segment:
                offenders.append(f"{name}:{node.name}")

    assert not offenders, f"PDF endpoints bypassing validate_pdf_upload: {offenders}"

    # The extension argument must be a literal: a computed extension can dodge the regex
    # above and silently save a non-PDF upload under a .pdf name.
    computed = []
    for name, source in ROUTER_SOURCES.items():
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name):
                continue
            if node.func.id not in ("save_upload_file", "save_multi_upload"):
                continue
            ext = node.args[1] if len(node.args) > 1 else None
            if ext is not None and not isinstance(ext, ast.Constant):
                computed.append(f"{name}:{node.lineno}")

    assert not computed, f"non-literal save extension: {computed}"

    # The primitives stay private to `validation.py`; a router calling them directly is how
    # the magic check went missing in the first place.
    direct = [
        name
        for name, source in ROUTER_SOURCES.items()
        if "validate_pdf_magic(" in source
        or re.search(r'validate_extension\(\s*[^,]+,\s*\("\.pdf",\)', source)
    ]
    assert not direct, f"routers calling the PDF primitives directly: {direct}"


# --- tasks stay out of the HTTP layer --------------------------------------------------


def test_tasks_do_not_import_the_web_framework():
    """Tasks raise domain errors; `main.py` maps them to responses once.

    This is what keeps the processing layer testable without HTTP and lets the render budget be
    enforced after a DOCX is paginated.

    Recursive on purpose: the original `glob("*.py")` was blind to every worker-backed
    subpackage added since (`markdown/`, `redact/`, `compare/`, `web_to_pdf/`), which is exactly
    where new code lands.
    """
    paths = sorted((APP / "tasks").rglob("*.py"))
    assert len(paths) >= 30, f"task package scan found only {len(paths)} modules"

    # The HTTP layer is the framework *and* this app's routers/main, however it is reached.
    forbidden = re.compile(
        r"^\s*(from|import)\s+(fastapi|starlette)\b"
        r"|^\s*(from|import)\s+app\.(routers|main)\b",
        re.MULTILINE,
    )
    offenders = [
        str(path.relative_to(APP))
        for path in paths
        if forbidden.search(path.read_text(encoding="utf-8"))
    ]

    assert not offenders, f"tasks importing the HTTP layer: {offenders}"


# The parent/child seam: the module that validates a request must not import the engine that
# runs it, or the heavy native dependency leaks into the request process.
WORKER_BOUNDARIES = [
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/redact/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"redact\.engine", r"redact import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/edit/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"edit\.engine", r"edit import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/metadata/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"metadata\.engine", r"metadata import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/bookmarks/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"bookmarks\.engine", r"bookmarks import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/compare/task.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz|numpy)\b",
            r"compare\.engine",
            r"compare\.visual",
            r"compare import engine",
            r"compare import visual",
        ],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/web_to_pdf/task.py",
        [r"^\s*(from|import)\s+weasyprint\b", r"web_to_pdf\.render", r"web_to_pdf import render"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/markdown/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"markdown\.engine", r"markdown import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/extract_images/task.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz)\b",
            r"extract_images\.engine",
            r"extract_images import engine",
        ],
    ),
    (
        # OCR scan cleanup: the parent task spawns the enhancement worker and must not load the
        # PyMuPDF/OpenCV engine itself.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/enhance_scan/task.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz|numpy|cv2)\b",
            r"enhance_scan\.engine",
        ],
    ),
    (
        # The OCR task may import the enhancement parent, but not its engine.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/ocr.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz|numpy|cv2)\b",
            r"enhance_scan\.engine",
        ],
    ),
    (
        # Shared inline OCR helper may import the enhancement parent lazily, never heavy engines.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/inline_ocr.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz|numpy|cv2|pdf2docx)\b",
            r"enhance_scan\.engine",
            r"^\s*(from|import)\s+app\.workers\.pdf_docx_worker\b",
        ],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/flatten/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"flatten\.engine", r"flatten import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/nup/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"nup\.engine", r"nup import engine"],
    ),
    (
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/resize/task.py",
        [r"^\s*(from|import)\s+(pymupdf|fitz)\b", r"resize\.engine", r"resize import engine"],
    ),
    (
        # Repair stage 1 runs libqpdf on adversarial input inside the worker only.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/repair/task.py",
        [r"^\s*(from|import)\s+pikepdf\b", r"repair\.engine", r"repair import engine"],
    ),
    (
        # PDF to DOCX runs PyMuPDF layout checks and pdf2docx inside pdf_docx_worker only.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/text.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz|pdf2docx)\b",
            r"^\s*(from|import)\s+app\.workers\.pdf_docx_worker\b",
        ],
    ),
    (
        # PDF to PPTX runs PyMuPDF and python-pptx inside pdf_pptx_worker only.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/presentation/task.py",
        [
            r"^\s*(from|import)\s+(pymupdf|fitz|pptx)\b",
            r"presentation\.engine",
            r"presentation import engine",
        ],
    ),
    (
        # XLSX layout patching runs inside xlsx_layout_worker; neither office router nor
        # office_tasks may load openpyxl or the XML patcher in the main server process.
        "backend/app/routers/office.py",
        "backend/app/tasks/office_tasks.py",
        [
            r"^\s*(from|import)\s+openpyxl\b",
            r"^\s*(from|import)\s+app\.tasks\.xlsx_layout\b",
            r"^\s*(from|import)\s+app\.workers\.xlsx_layout_worker\b",
        ],
    ),
    (
        # The workflow parent spawns a worker; the chain engine imports the other PDF tasks.
        "backend/app/routers/pdf.py",
        "backend/app/tasks/pdf/workflow.py",
        [
            r"app\.tasks\.pdf\.(compress|merge_split|ocr|transform|annotate)\b",
            r"app\.tasks\.pdf\.workflow_engine",
            r"enhance_scan\.engine",
            r"flatten\.engine",
            r"nup\.engine",
            r"repair\.engine",
            r"resize\.engine",
        ],
    ),
]


@pytest.mark.parametrize(("parent", "child", "forbidden"), WORKER_BOUNDARIES)
def test_worker_parents_do_not_import_the_engine(parent, child, forbidden):
    """One table instead of four bespoke tests: a new worker adds a row, not a function."""
    for relative in (parent, child):
        source = (BACKEND.parent / relative).read_text(encoding="utf-8")
        for pattern in forbidden:
            assert not re.search(pattern, source, re.MULTILINE), f"{relative} matches {pattern}"


def test_every_worker_engine_has_a_boundary_row():
    """A new worker must not be able to skip the parent/child seam check.

    The table above is hand-maintained; this derives the engines the workers actually import
    and requires each to be forbidden by some row, so adding a worker without a row fails
    here instead of quietly loading native code into the request process.
    """
    engines: set[str] = set()
    for path in (APP / "workers").glob("*_worker.py"):
        for match in re.finditer(
            r"^\s*from\s+(app\.tasks\.pdf\.[\w.]+?(?:engine|visual|render|workflow_engine))\b",
            path.read_text(encoding="utf-8"),
            re.MULTILINE,
        ):
            engines.add(match.group(1))

    assert len(engines) >= 6, f"engine scan found only {sorted(engines)}"
    uncovered = [
        engine
        for engine in sorted(engines)
        if not any(
            re.search(pattern, engine)
            for _, _, forbidden in WORKER_BOUNDARIES
            for pattern in forbidden
        )
    ]
    assert not uncovered, f"worker engines with no boundary row: {uncovered}"


def _is_multi_file_function(node) -> bool:
    """True when a handler declares more than one file input, or a list of them."""
    annotations = [ast.unparse(arg.annotation) for arg in node.args.args if arg.annotation]
    for annotation in annotations:
        compact = annotation.replace(" ", "")
        # `UploadFile | None` is one optional file, not a batch.
        if "UploadFile" in compact and compact not in ("UploadFile", "UploadFile|None"):
            return True  # list[UploadFile], List[UploadFile], Sequence[UploadFile]
    return sum(annotation.count("UploadFile") for annotation in annotations) >= 2


def test_repair_verify_stays_a_leaf_module():
    """Repair verification is shared by worker and parent; it must stay native/FastAPI-free."""
    source = (APP / "tasks" / "pdf" / "repair" / "verify.py").read_text(encoding="utf-8")
    assert not re.search(r"^\s*(from|import)\s+(pikepdf|fastapi)\b", source, re.MULTILINE)
    assert not re.search(r"^\s*(from|import)\s+app\.tasks", source, re.MULTILINE)


def test_textlayer_stays_a_leaf_module():
    """The three PyMuPDF engines import `textlayer`; it must not pull `app.tasks` back in.

    This is the import that used to drag pdf2docx, pypdf and the OCR task into every worker
    process just to answer "is this page a scan?".
    """
    source = (APP / "tasks" / "pdf" / "textlayer.py").read_text(encoding="utf-8")
    assert not re.search(r"^\s*(from|import)\s+app\.tasks", source, re.MULTILINE)
    assert not re.search(r"^\s*(from|import)\s+(pymupdf|fitz)\b", source, re.MULTILINE)


def test_pymupdf_io_stays_a_leaf_module():
    """PyMuPDF worker engines import `pymupdf_io`; it must not pull `app.tasks` or `pymupdf` in."""
    source = (APP / "tasks" / "pdf" / "pymupdf_io.py").read_text(encoding="utf-8")
    assert not re.search(r"^\s*(from|import)\s+app\.tasks", source, re.MULTILINE)
    assert not re.search(r"^\s*(from|import)\s+(pymupdf|fitz)\b", source, re.MULTILINE)


def _find_direct_text_dict_calls(source: str) -> list[tuple[int, str]]:
    """Return ``(lineno, mode)`` for every ``*.get_text('dict'|'rawdict', ...)`` AST call."""
    tree = ast.parse(source)
    hits: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        if not (isinstance(node.func, ast.Attribute) and node.func.attr == "get_text"):
            continue
        mode_arg: ast.expr | None = node.args[0] if node.args else None
        if mode_arg is None:
            for kw in node.keywords:
                if kw.arg == "option":
                    mode_arg = kw.value
                    break
        if isinstance(mode_arg, ast.Constant) and isinstance(mode_arg.value, str):
            mode = mode_arg.value.lower()
            if mode in {"dict", "rawdict"}:
                hits.append((node.lineno, mode))
    return hits


def _imports_module(source: str, module_name: str) -> bool:
    """True when ``source`` imports ``module_name`` directly or via a parent/relative import."""
    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if module_name in alias.name.split("."):
                    return True
        elif isinstance(node, ast.ImportFrom):
            if node.module and module_name in node.module.split("."):
                return True
            for alias in node.names:
                if alias.name == module_name:
                    return True
    return False


def test_text_dict_extraction_uses_shared_image_free_helper():
    """Every `get_text('dict'|'rawdict')` call in `backend/app/` must go through `pymupdf_text.py`.

    Default `TEXTFLAGS_DICT` / `TEXTFLAGS_RAWDICT` include `TEXT_PRESERVE_IMAGES`, which
    decodes and copies every embedded raster image even when callers discard non-text blocks.
    """
    helper_path = (APP / "tasks" / "pdf" / "pymupdf_text.py").resolve()
    assert helper_path.is_file(), "shared helper backend/app/tasks/pdf/pymupdf_text.py is missing"

    offenders: list[str] = []
    for path in sorted(APP.rglob("*.py")):
        if path.resolve() == helper_path:
            continue
        hits = _find_direct_text_dict_calls(path.read_text(encoding="utf-8"))
        for lineno, mode in hits:
            offenders.append(f"{path.relative_to(APP)}:{lineno} ({mode})")

    assert not offenders, (
        "Direct get_text('dict'|'rawdict') calls outside pymupdf_text.py bypass "
        f"TEXT_PRESERVE_IMAGES stripping: {offenders}"
    )

    helper_source = helper_path.read_text(encoding="utf-8")
    helper_hits = _find_direct_text_dict_calls(helper_source)
    assert {mode for _, mode in helper_hits} == {"dict", "rawdict"}

    helper_tree = ast.parse(helper_source)
    stripped_bases: set[str] = set()
    for node in ast.walk(helper_tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "get_text"
        ):
            assert any(kw.arg == "flags" for kw in node.keywords), (
                f"pymupdf_text.py:{node.lineno} get_text() call must pass explicit flags="
            )
        if (
            isinstance(node, ast.BinOp)
            and isinstance(node.op, ast.BitAnd)
            and isinstance(node.left, ast.Attribute)
            and isinstance(node.right, ast.UnaryOp)
            and isinstance(node.right.op, ast.Invert)
            and isinstance(node.right.operand, ast.Attribute)
            and node.right.operand.attr == "TEXT_PRESERVE_IMAGES"
        ):
            stripped_bases.add(node.left.attr)

    assert {"TEXTFLAGS_DICT", "TEXTFLAGS_RAWDICT"} <= stripped_bases, (
        f"pymupdf_text.py must strip TEXT_PRESERVE_IMAGES from both flag sets: {stripped_bases}"
    )

    # Verify the AST detector catches direct dict/rawdict calls and ignores text/words calls.
    assert _find_direct_text_dict_calls('page.get_text("dict")') == [(1, "dict")]
    assert _find_direct_text_dict_calls('page.get_text("rawdict", flags=f)') == [(1, "rawdict")]
    assert _find_direct_text_dict_calls('page.get_text(option="dict")') == [(1, "dict")]
    assert _find_direct_text_dict_calls('page.get_text(option="rawdict")') == [(1, "rawdict")]
    assert _find_direct_text_dict_calls('page.get_text("text")\npage.get_text("words")') == []
    assert _find_direct_text_dict_calls("page.get_text()") == []


def test_pymupdf_text_stays_inside_worker_boundary():
    """`pymupdf_text` imports `pymupdf`, so routers and parent `task.py` modules must never import it."""
    helper_source = (APP / "tasks" / "pdf" / "pymupdf_text.py").read_text(encoding="utf-8")
    assert not re.search(r"^\s*(from|import)\s+app\.tasks", helper_source, re.MULTILINE)

    checked_paths: set[Path] = set(ROUTERS)
    checked_paths.update((APP / "tasks").rglob("task.py"))
    for parent, child, _ in WORKER_BOUNDARIES:
        checked_paths.add(BACKEND.parent / parent)
        checked_paths.add(BACKEND.parent / child)

    offenders = [
        str(path.relative_to(APP))
        for path in sorted(checked_paths)
        if _imports_module(path.read_text(encoding="utf-8"), "pymupdf_text")
    ]
    assert not offenders, f"non-worker modules importing pymupdf_text: {offenders}"


def test_routers_do_not_return_exception_text_or_500s():
    """25 copies of `except Exception -> 500 str(e)` used to live in the routers.

    That leaked temp paths and native-tool output to users and hid the error class from the
    logs. `main.py` now owns 500s; a router may still translate a *known* library failure into a
    400 (protect/unlock do), but it must not echo the exception.
    """
    leaky = {
        name: source
        for name, source in ROUTER_SOURCES.items()
        if re.search(r"detail\s*=\s*(str\(|f\"[^\"]*\{str\()", source)
    }
    assert not leaky, f"routers echoing exception text: {sorted(leaky)}"

    five_hundreds = {
        name: source for name, source in ROUTER_SOURCES.items() if "status_code=500" in source
    }
    assert not five_hundreds, f"routers building their own 500s: {sorted(five_hundreds)}"


def test_no_router_defines_an_async_handler():
    """All routers perform synchronous I/O and CPU work, so handlers must be sync `def`.

    FastAPI offloads `def` routes to its worker threadpool. An `async def` handler that runs
    synchronous validation, pypdf crypto, or signature scanning executes directly on the
    single Uvicorn event loop and stalls `/health`, static assets, and concurrent traffic.
    """
    offenders: list[str] = []
    for name, source in ROUTER_SOURCES.items():
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef):
                offenders.append(f"{name}:{node.name}")
    assert not offenders, f"routers defining async def handlers: {offenders}"


def test_the_error_envelope_is_never_built_from_exception_text():
    """The router-only scan missed uploads.py, which echoed an OSError (a server path).

    Every module under app/ is scanned now. workflow_engine's ValueError branch is the one
    intended exception: ValueError from pdf_security carries curated, user-facing copy.
    """
    allowed = {"workflow_engine.py"}
    leaky = [
        path.name
        for path in APP.rglob("*.py")
        if path.name not in allowed
        and re.search(r"detail\s*=\s*(str\(|f\"[^\"]*\{str\()", path.read_text(encoding="utf-8"))
    ]
    assert not leaky, f"modules echoing exception text into a response: {sorted(leaky)}"


def test_media_types_match_the_extensions_tasks_can_emit():
    """Derive the extensions from task literals; a new output format must get a media type."""
    emitted: set[str] = set()
    for path in (APP / "tasks").rglob("*.py"):
        source = path.read_text(encoding="utf-8")
        for match in re.finditer(r'extension\s*=\s*[f]?["\']([.][a-z0-9]+)', source):
            emitted.add(match.group(1))
        for match in re.finditer(r"valid_formats\s*=\s*\{([^}]*)\}", source):
            for value in re.findall(r'["\']([a-z0-9]+)["\']\s*:', match.group(1)):
                emitted.add("." + value)

    missing = sorted(emitted - set(MEDIA_TYPES))
    assert not missing, f"extensions without a media type: {missing}"


def test_request_id_is_echoed(client):
    """The id is what connects a user's screenshot to a log line."""
    response = client.get("/health")

    assert response.headers.get("x-request-id")


def test_unexpected_errors_are_logged_not_leaked():
    """A 500 body must not contain the exception text, but must carry the id."""
    from app.routers import image as image_router

    def boom(*args, **kwargs):
        raise RuntimeError("secret path /tmp/upload_deadbeef.pdf and a gs banner")

    with TestClient(client_app, raise_server_exceptions=False) as failing:
        original = image_router.compress_image_task
        image_router.compress_image_task = boom
        try:
            response = failing.post(
                "/api/v1/image/compress",
                files={"file": ("a.png", _png(), "image/png")},
                data={"quality": "70"},
            )
        finally:
            image_router.compress_image_task = original

    assert response.status_code == 500
    body = response.json()
    assert "secret path" not in body["detail"]
    assert "gs banner" not in body["detail"]
    assert body["request_id"]
    # ServerErrorMiddleware is outside our request-id middleware, so the handler must add it.
    assert response.headers["x-request-id"] == body["request_id"]
    assert len(response.headers.get_list("x-request-id")) == 1


def test_cloud_run_concurrency_is_guarded_by_api_concurrency_middleware():
    """Machine-check the Cloud Run ingress concurrency vs in-process two-lane API gate invariant.

    If deploy-web.yml sets Cloud Run --concurrency > 1, the FastAPI app MUST register
    ApiConcurrencyMiddleware with 1 active heavy slot, 2 active light slots, bounded FIFO
    queues per lane, and acquire timeouts well below Cloud Run's --timeout so heavy
    soffice/ocrmypdf jobs cannot overlap or head-of-line-block ingress slots. AGENTS.md must
    also stay consistent with the deploy config.
    """
    from app.config import settings
    from app.middleware import ApiConcurrencyMiddleware

    repo_root = BACKEND.parent
    deploy_yml = (repo_root / ".github" / "workflows" / "deploy-web.yml").read_text(
        encoding="utf-8"
    )
    concurrency_match = re.search(r"--concurrency\s+(\d+)", deploy_yml)
    timeout_match = re.search(r"--timeout\s+(\d+)", deploy_yml)
    assert concurrency_match, "deploy-web.yml missing --concurrency flag"
    assert timeout_match, "deploy-web.yml missing --timeout flag"

    ingress_concurrency = int(concurrency_match.group(1))
    cloud_run_timeout = int(timeout_match.group(1))

    # Pinned deliberately: 8 covers a browser's ~6 parallel connections to one origin while
    # Cloud Run's utilization-based autoscaler still scales out. Raising ingress (e.g. to 32)
    # would pin jobs to one instance and defeat scale-out; lowering it to 1 re-serializes
    # static assets behind heavy jobs. Change the pin only with the docs rationale.
    assert ingress_concurrency == 8, (
        f"deploy-web.yml --concurrency {ingress_concurrency} != 8; see docs/web-cloud-run.md §4"
    )
    assert re.search(r"--cpu\s+2\s+\\", deploy_yml), "deploy-web.yml must pin --cpu 2"
    assert re.search(r"--memory\s+4Gi\s+\\", deploy_yml), "deploy-web.yml must pin --memory 4Gi"
    assert re.search(r"--max-instances\s+2\s+\\", deploy_yml), (
        "deploy-web.yml must pin --max-instances 2"
    )

    if ingress_concurrency > 1:
        middleware_classes = [m.cls for m in client_app.user_middleware]
        assert ApiConcurrencyMiddleware in middleware_classes, (
            f"deploy-web.yml sets --concurrency {ingress_concurrency} without "
            "ApiConcurrencyMiddleware registered in app.main"
        )
        # Heavy lane: serialized at 1 active job to prevent OOM on 4 GiB RAM.
        assert settings.max_concurrent_heavy_jobs == 1
        assert settings.max_queued_heavy_jobs == 2
        assert 0 <= settings.max_queued_heavy_jobs < ingress_concurrency
        assert 0 < settings.api_queue_timeout_sec < cloud_run_timeout / 10
        # Light lane: utilizes both vCPUs (2 active) with a bounded FIFO queue.
        assert settings.max_concurrent_light_jobs == 2
        assert settings.max_queued_light_jobs == 4
        assert 0 <= settings.max_queued_light_jobs < ingress_concurrency
        assert 0 < settings.api_light_queue_timeout_sec < cloud_run_timeout / 10
        assert settings.api_retry_after_sec >= 1

        agents_md = (repo_root / "AGENTS.md").read_text(encoding="utf-8")
        assert "Cloud Run must run this with concurrency 1." not in agents_md, (
            "AGENTS.md contradicts deploy-web.yml --concurrency > 1"
        )
        assert "ApiConcurrencyMiddleware" in agents_md


def test_all_post_api_routes_are_explicitly_classified_into_concurrency_lanes():
    """Every POST route in pdf.py, image.py, and office.py must be in API_ROUTE_LANES."""
    from fastapi.routing import APIRoute

    from app.middleware import API_ROUTE_LANES, LANE_HEAVY, LANE_LIGHT, classify_api_lane
    from app.routers import image_router, office_router, pdf_router

    registered_post_routes: set[str] = set()
    for router in (pdf_router, image_router, office_router):
        for route in router.routes:
            if isinstance(route, APIRoute) and "POST" in (route.methods or set()):
                registered_post_routes.add(route.path)

    registry_routes = set(API_ROUTE_LANES.keys())
    missing = sorted(registered_post_routes - registry_routes)
    stale = sorted(registry_routes - registered_post_routes)
    assert not missing, f"POST routes missing from API_ROUTE_LANES: {missing}"
    assert not stale, f"Stale entries in API_ROUTE_LANES not registered on routers: {stale}"
    assert set(API_ROUTE_LANES.values()) == {LANE_HEAVY, LANE_LIGHT}

    # Verify both /api/* and /api/v1/* prefixes resolve identically for every registered route,
    # and that unknown paths fail safe to the heavy lane.
    for suffix, expected_lane in API_ROUTE_LANES.items():
        assert classify_api_lane(f"/api{suffix}") == expected_lane
        assert classify_api_lane(f"/api/v1{suffix}") == expected_lane
    assert classify_api_lane("/api/v1/unclassified-new-route") == LANE_HEAVY
    assert classify_api_lane("/api/unclassified-new-route") == LANE_HEAVY


def test_no_base_http_middleware_is_registered():
    """All custom middlewares must be pure ASGI to avoid BaseHTTPMiddleware overhead."""
    from starlette.middleware.base import BaseHTTPMiddleware

    offenders = [
        m.cls.__name__
        for m in client_app.user_middleware
        if m.cls is BaseHTTPMiddleware
        or (isinstance(m.cls, type) and issubclass(m.cls, BaseHTTPMiddleware))
    ]
    assert not offenders, f"BaseHTTPMiddleware registered on app: {offenders}"
