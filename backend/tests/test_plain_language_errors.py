"""AST-based plain-language error copy guardrails for backend user-facing errors.

The frontend displays backend ``detail`` strings verbatim (``frontend/src/lib/job-errors.ts``),
so internal engine names, PDF specification box names, bitmask wording, raw ``snake_case``
parameter names, and raw ``str(e)`` OS-error pass-throughs must never leak into user-facing
exceptions raised by routers, tasks, or ``pdf_security.py``.

Fast and deterministic: pure Python AST inspection with no network calls or subprocesses.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND.parent
APP = BACKEND / "app"
FRONTEND_COPY_TEST = (
    REPO_ROOT / "frontend" / "src" / "lib" / "__tests__" / "plain-language-copy.test.ts"
)

# Kept aligned with BANNED_TERMS in frontend/src/lib/__tests__/plain-language-copy.test.ts.
SHARED_BANNED_TERMS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Ghostscript", re.compile(r"\bghostscript\b", re.IGNORECASE)),
    ("xref", re.compile(r"\bxref\b", re.IGNORECASE)),
    ("AcroForm", re.compile(r"\bacroform\b", re.IGNORECASE)),
    ("Vector flatten", re.compile(r"\bvector flatten\b", re.IGNORECASE)),
    ("Rasterizing", re.compile(r"\brasteriz(?:e|ing|ed)\b", re.IGNORECASE)),
    ("deduplicated", re.compile(r"\bdeduplicated\b", re.IGNORECASE)),
    (
        "XMP stream / XMP metadata stream",
        re.compile(r"\bxmp\s+(?:metadata\s+)?stream", re.IGNORECASE),
    ),
    ("Info dictionary", re.compile(r"\binfo dictionary\b", re.IGNORECASE)),
    ("PDF delimiter", re.compile(r"\bpdf delimiter", re.IGNORECASE)),
    ("byte stream", re.compile(r"\bbyte stream\b", re.IGNORECASE)),
    (
        "stream re-encoding",
        re.compile(
            r"\b(?:re-encod(?:e|ed|ing)\s+streams?|streams?\s+(?:were\s+)?re-encoded)\b",
            re.IGNORECASE,
        ),
    ),
    ("synchronous request", re.compile(r"\bsynchronous request\b", re.IGNORECASE)),
    ("one request per file", re.compile(r"\bone request per file\b", re.IGNORECASE)),
    ("Concurrency:", re.compile(r"\b(?:Concurrency:|concurrency:\s*(?:\{|\d))")),
    ("CropBox", re.compile(r"\bcropbox\b", re.IGNORECASE)),
    ("MediaBox", re.compile(r"\bmediabox\b", re.IGNORECASE)),
    ("bitmask", re.compile(r"\bbitmask\b", re.IGNORECASE)),
    ("gswin64c", re.compile(r"\bgswin64c\b", re.IGNORECASE)),
    ("gswin32c", re.compile(r"\bgswin32c\b", re.IGNORECASE)),
    ("permissions_flag", re.compile(r"\b(?:protect\.)?permissions_flag\b", re.IGNORECASE)),
    ("ocr_mode", re.compile(r"\b(?:ocr\.)?ocr_mode\b", re.IGNORECASE)),
    ("output_format", re.compile(r"\b(?:ocr\.)?output_format\b", re.IGNORECASE)),
)

# Backend-specific checks that apply to user-facing error literals (safe here because AST
# inspection only checks error message strings, never form field keys or comments).
BACKEND_ONLY_BANNED_TERMS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("preprocess", re.compile(r"\bpreprocess\b", re.IGNORECASE)),
    ("auto_rotate", re.compile(r"\b(?:ocr\.)?auto_rotate\b", re.IGNORECASE)),
    ("PATH install hint", re.compile(r"\b(?:not on|via)\s+PATH\b")),
)

BANNED_TERMS: tuple[tuple[str, re.Pattern[str]], ...] = (
    SHARED_BANNED_TERMS + BACKEND_ONLY_BANNED_TERMS
)

USER_FACING_ERROR_CALLS: frozenset[str] = frozenset(
    {"DomainError", "InvalidRequest", "HTTPException", "_fail"}
)
PDF_SECURITY_ERROR_CALLS: frozenset[str] = frozenset({"ValueError", "PdfAlreadyEncryptedError"})

# OS and subprocess exceptions whose raw `str(e)` carries filesystem paths, binary names,
# errno strings, or native stderr that must never be forwarded into user-facing errors.
OS_ERROR_NAMES: frozenset[str] = frozenset(
    {
        "OSError",
        "IOError",
        "EnvironmentError",
        "FileNotFoundError",
        "PermissionError",
        "IsADirectoryError",
        "NotADirectoryError",
        "SubprocessError",
        "CalledProcessError",
        "TimeoutExpired",
    }
)


def _call_name(node: ast.Call) -> str | None:
    if isinstance(node.func, ast.Name):
        return node.func.id
    if isinstance(node.func, ast.Attribute):
        return node.func.attr
    return None


def _extract_string_literals(node: ast.AST) -> list[str]:
    """Collect string literal fragments from a message argument (including f-strings and concat)."""
    out: list[str] = []
    for sub in ast.walk(node):
        if isinstance(sub, ast.Constant) and isinstance(sub.value, str):
            out.append(sub.value)
    return out


def _message_arg_nodes(call: ast.Call) -> list[ast.AST]:
    """Return positional/keyword AST nodes that carry user-facing message text (excluding `code=`)."""
    nodes: list[ast.AST] = list(call.args)
    for kw in call.keywords:
        if kw.arg in ("detail", "message", None):
            nodes.append(kw.value)
    return nodes


def _except_type_names(exc_type: ast.expr | None) -> set[str]:
    if exc_type is None:
        return set()
    names: set[str] = set()
    for sub in ast.walk(exc_type):
        if isinstance(sub, ast.Name):
            names.add(sub.id)
        elif isinstance(sub, ast.Attribute):
            names.add(sub.attr)
    return names


def _references_exception_var(node: ast.AST, exc_var: str) -> bool:
    """True when an error message argument interpolates or calls `str(exc_var)`."""
    for sub in ast.walk(node):
        if (
            isinstance(sub, ast.Call)
            and isinstance(sub.func, ast.Name)
            and sub.func.id == "str"
            and len(sub.args) == 1
            and isinstance(sub.args[0], ast.Name)
            and sub.args[0].id == exc_var
        ):
            return True
        if isinstance(sub, ast.FormattedValue) and isinstance(sub.value, ast.Name):
            if sub.value.id == exc_var:
                return True
    return False


def find_plain_language_violations(
    source: str,
    rel_path: str,
    *,
    include_value_errors: bool = False,
) -> list[str]:
    """Inspect a Python module AST for banned jargon or raw OS-error pass-throughs."""
    tree = ast.parse(source, filename=rel_path)
    allowed_calls = set(USER_FACING_ERROR_CALLS)
    if include_value_errors:
        allowed_calls |= PDF_SECURITY_ERROR_CALLS

    violations: list[str] = []

    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            name = _call_name(node)
            if name == "parse_bool":
                field_nodes = [node.args[1]] if len(node.args) >= 2 else []
                field_nodes.extend(kw.value for kw in node.keywords if kw.arg == "field")
                field_text = " ".join(
                    s for arg in field_nodes for s in _extract_string_literals(arg)
                )
                for label, pattern in BANNED_TERMS:
                    if pattern.search(field_text):
                        violations.append(
                            f"{rel_path}:{node.lineno} [parse_bool] field label contains "
                            f"banned term {label!r}: {field_text!r}"
                        )
                continue
            if name not in allowed_calls:
                continue
            msg_nodes = _message_arg_nodes(node)
            text = " ".join(s for arg in msg_nodes for s in _extract_string_literals(arg))
            for label, pattern in BANNED_TERMS:
                if pattern.search(text):
                    violations.append(
                        f"{rel_path}:{node.lineno} [{name}] contains banned term {label!r}: {text!r}"
                    )

        if isinstance(node, ast.ExceptHandler) and node.name:
            caught = _except_type_names(node.type)
            if not (caught & OS_ERROR_NAMES):
                continue
            for sub in ast.walk(node):
                if not isinstance(sub, ast.Call):
                    continue
                name = _call_name(sub)
                if name not in allowed_calls:
                    continue
                for arg in _message_arg_nodes(sub):
                    if _references_exception_var(arg, node.name):
                        violations.append(
                            f"{rel_path}:{sub.lineno} [{name}] passes raw OS exception "
                            f"{node.name!r} from `except {', '.join(sorted(caught & OS_ERROR_NAMES))}`"
                        )

    return violations


def _scanned_backend_files() -> list[tuple[Path, bool]]:
    """Return `(path, include_value_errors)` pairs covered by the backend error copy guardrail."""
    files: list[tuple[Path, bool]] = []
    for path in sorted((APP / "routers").rglob("*.py")):
        files.append((path, False))
    for path in sorted((APP / "tasks").rglob("*.py")):
        files.append((path, False))
    files.append((APP / "pdf_security.py", True))
    return files


def test_backend_error_copy_has_no_banned_terms_or_raw_os_errors():
    """Every backend router, task, and pdf_security error must use plain user-facing copy."""
    files = _scanned_backend_files()
    assert len(files) >= 30, f"expected >= 30 backend modules, found {len(files)}"

    violations: list[str] = []
    for path, include_value_errors in files:
        rel = str(path.relative_to(REPO_ROOT)).replace("\\", "/")
        source = path.read_text(encoding="utf-8")
        violations.extend(
            find_plain_language_violations(
                source,
                rel,
                include_value_errors=include_value_errors,
            )
        )

    assert not violations, "Backend user-facing error copy violations:\n" + "\n".join(violations)


def test_backend_banned_terms_stay_aligned_with_frontend_copy_test():
    """Shared banned-term labels stay in sync with frontend plain-language-copy.test.ts."""
    frontend_source = FRONTEND_COPY_TEST.read_text(encoding="utf-8")
    frontend_labels = set(re.findall(r"label:\s*'([^']+)'", frontend_source))
    backend_shared_labels = {label for label, _ in SHARED_BANNED_TERMS}

    missing_in_frontend = sorted(backend_shared_labels - frontend_labels)
    assert not missing_in_frontend, (
        f"Shared banned terms missing from {FRONTEND_COPY_TEST.name}: {missing_in_frontend}"
    )


@pytest.mark.parametrize(
    ("fixture_source", "expected_term"),
    [
        ('raise DomainError("Ghostscript failed to compress this PDF.")', "Ghostscript"),
        ('raise DomainError("Install gswin64c and ensure it is reachable via PATH.")', "gswin64c"),
        ('raise DomainError("Install gswin32c on Windows.")', "gswin32c"),
        ('raise DomainError("Binary is not on PATH.")', "PATH install hint"),
        ('raise InvalidRequest("This PDF has an invalid CropBox.")', "CropBox"),
        ('raise InvalidRequest("Crop exceeds MediaBox bounds.")', "MediaBox"),
        ('raise InvalidRequest("Permissions flag must be an integer bitmask.")', "bitmask"),
        ('raise InvalidRequest("ocr_mode must be skip, force, or redo.")', "ocr_mode"),
        ('raise InvalidRequest("output_format must be pdf or txt.")', "output_format"),
        ('raise InvalidRequest("Disable preprocess to continue.")', "preprocess"),
        ('parse_bool(value, "ocr.preprocess", False)', "preprocess"),
        ('parse_bool(value, "ocr.auto_rotate", False)', "auto_rotate"),
        ('_fail("protect.permissions_flag must be an integer.")', "permissions_flag"),
        ('raise HTTPException(status_code=400, detail="Bad xref table.")', "xref"),
    ],
)
def test_ast_guardrail_catches_banned_terms_in_error_fixtures(
    fixture_source: str, expected_term: str
):
    violations = find_plain_language_violations(fixture_source, "fixture.py")
    assert any(expected_term in v for v in violations), (
        f"Expected guardrail to flag {expected_term!r} in {fixture_source!r}, got {violations}"
    )


@pytest.mark.parametrize(
    "fixture_source",
    [
        "try:\n    run()\nexcept FileNotFoundError as e:\n    raise DomainError(str(e)) from e\n",
        "try:\n    run()\nexcept OSError as err:\n    raise DomainError(f'Failed: {err}')\n",
        "try:\n    run()\nexcept subprocess.CalledProcessError as e:\n    raise HTTPException(status_code=500, detail=str(e))\n",
    ],
)
def test_ast_guardrail_catches_raw_os_error_passthrough(fixture_source: str):
    violations = find_plain_language_violations(fixture_source, "fixture.py")
    assert violations, f"Expected guardrail to flag raw OS error pass-through:\n{fixture_source}"


def test_ast_guardrail_allows_plain_copy_and_structured_error_codes():
    clean_source = """
raise DomainError(
    "Could not compress this PDF. Check that the file opens properly and try again.",
    status_code=422,
    code="CORRUPT_PDF",
)
raise InvalidRequest(
    "This PDF is already password-protected.",
    status_code=422,
    code="ENCRYPTED_PDF",
)
raise DomainError("The request timed out.", status_code=504, code="PROCESSING_TIMEOUT")
parse_bool(value, "Scan cleanup", False)
parse_bool(value, "OCR auto-rotate", False)
"""
    assert find_plain_language_violations(clean_source, "clean.py") == []
