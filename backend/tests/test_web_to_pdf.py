from __future__ import annotations


import time

import pymupdf
import pytest
from fastapi.testclient import TestClient

from app.workers.runner import WorkerTimeout

try:
    from app.tasks.pdf.web_to_pdf.render import (
        _sanitize_fragment,
        render_html,
        render_markdown,
        render_to_pdf,
    )

    RENDERING_AVAILABLE = True
except Exception:  # pragma: no cover - depends on the machine's Pango/Cairo install
    RENDERING_AVAILABLE = False

pytestmark = pytest.mark.skipif(
    not RENDERING_AVAILABLE,
    reason="WeasyPrint/Pango/Cairo is not available on this machine",
)

PDF = "application/pdf"


def _post(client, path, data, files=None):
    return client.post(path, data=data, files=files)


# --- sanitizer / document composition --------------------------------------------------


def test_html_sanitizer_strips_scripts_iframes_and_event_handlers():
    html = render_html(
        '<h1>Title</h1>'
        '<script>alert("x")</script>'
        '<iframe src="https://example.com"></iframe>'
        '<object data="x"></object><embed src="x"><applet></applet>'
        '<p onclick="doThing()" onerror="doThing()">Body</p>',
        page_size="A4",
        orientation="portrait",
        margins="normal",
    )

    lowered = html.lower()
    assert "<script" not in lowered
    assert "<iframe" not in lowered
    assert "<object" not in lowered
    assert "<embed" not in lowered
    assert "<applet" not in lowered
    assert "onclick" not in lowered
    assert "onerror" not in lowered
    assert "<h1>Title</h1>" in html
    assert "Body" in html


def test_markdown_renders_gfm_and_tasklists():
    html = render_markdown(
        "# Heading\n\n- [x] done\n- [ ] todo\n\n| a | b |\n| - | - |\n| 1 | 2 |",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        preset="github",
    )

    assert "<h1>Heading</h1>" in html
    assert "<table>" in html
    assert "task-list-item" in html
    assert 'type="checkbox"' in html


def test_markdown_raw_html_is_sanitized():
    html = render_markdown(
        '<script>alert("x")</script>\n\n# Safe',
        page_size="A4",
        orientation="portrait",
        margins="normal",
        preset="github",
    )

    assert "<script" not in html.lower()
    assert "<h1>Safe</h1>" in html


def test_page_geometry_is_injected():
    html = render_html(
        "<h1>Geometry</h1>",
        page_size="Letter",
        orientation="landscape",
        margins="narrow",
    )

    assert "@page { size: Letter landscape; margin: 10mm; }" in html


def test_user_page_rule_comes_after_the_default():
    html = render_html(
        "<style>@page { size: A5; margin: 5mm; }</style><h1>Own page</h1>",
        page_size="A4",
        orientation="portrait",
        margins="normal",
    )

    default = html.index("@page { size: A4 portrait; margin: 20mm; }")
    custom = html.index("@page { size: A5; margin: 5mm; }")
    assert default < custom


def test_sanitize_fragment_handles_mixed_case_styles_attributes_and_lang():
    raw = (
        '<HTML data-lang="ignored" LANG = "fr-CA">'
        '<HEAD><STYLE type="text/css">h1 { color: red; }</STYLE ></HEAD>'
        "<BODY><p>İstanbul</p></BODY></HTML>"
    )
    body, css, lang = _sanitize_fragment(raw)

    assert body == "<p>İstanbul</p>"
    assert css == "h1 { color: red; }"
    assert lang == "fr-CA"


def test_sanitize_fragment_unclosed_style_does_not_swallow_script_or_css():
    raw = '<p>before</p><style>unclosed <script>alert(1)</script><p>after</p>'
    body, css, lang = _sanitize_fragment(raw)

    assert css == ""
    assert "<script" not in body.lower()
    assert "alert" not in body.lower()
    assert "<p>before</p>" in body
    assert lang is None


def test_sanitize_fragment_rejects_invalid_lang_and_escapes_style_close():
    raw = '<html lang="bad value!"><style>a { content: "</style"; }</style><p>ok</p></html>'
    body, css, lang = _sanitize_fragment(raw)

    assert body == "<p>ok</p>"
    assert "</style" not in css.lower()
    assert r"<\/style" in css
    assert lang is None


@pytest.mark.parametrize(
    "payload",
    [
        "<style>" * 25_000 + "<p>ok</p>",
        "<style " * 25_000 + "<p>ok</p>",
        "<html " * 25_000 + "<p>ok</p>",
        "<head>" * 25_000 + "<p>ok</p>",
        "<body>" * 25_000 + "<p>ok</p>",
    ],
)
def test_sanitize_fragment_unclosed_tags_run_in_linear_time(payload):
    start = time.perf_counter()
    body, css, lang = _sanitize_fragment(payload)
    elapsed = time.perf_counter() - start

    assert elapsed < 2.0, f"_sanitize_fragment took {elapsed:.2f}s (expected < 2.0s)"
    assert css == ""
    assert lang is None
    assert "<script" not in body.lower()


def test_html_to_pdf_endpoint_handles_many_unclosed_style_tags_in_linear_time(
    client: TestClient,
):
    chunk = "<style>" * 1000
    payload_15k = "\n".join([chunk] * 15 + ["<p>ok</p>"])

    start = time.perf_counter()
    response = _post(
        client,
        "/api/v1/html-to-pdf",
        {
            "content": payload_15k,
            "page_size": "A4",
            "orientation": "portrait",
            "margins": "normal",
            "allow_remote_images": "false",
        },
    )
    elapsed = time.perf_counter() - start

    assert response.status_code == 200, response.text
    assert response.content.startswith(b"%PDF-")
    assert elapsed < 5.0, f"POST /api/v1/html-to-pdf took {elapsed:.2f}s (expected < 5.0s)"


# --- rendering ------------------------------------------------------------------------


def test_render_markdown_to_pdf(tmp_path):
    path = tmp_path / "out.pdf"
    render_to_pdf(
        "markdown",
        "# Hello\n\nA paragraph.",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        preset="github",
        allow_remote_images=False,
        output_path=str(path),
    )

    data = path.read_bytes()
    assert data.startswith(b"%PDF-")
    doc = pymupdf.open(stream=data, filetype="pdf")
    try:
        assert doc.page_count >= 1
        assert abs(doc[0].rect.width - 595.28) < 2
        assert abs(doc[0].rect.height - 841.89) < 2
    finally:
        doc.close()


def test_render_html_to_pdf_with_letter_landscape(tmp_path):
    path = tmp_path / "out.pdf"
    render_to_pdf(
        "html",
        "<h1>Hello</h1><p>A paragraph.</p>",
        page_size="Letter",
        orientation="landscape",
        margins="none",
        allow_remote_images=False,
        output_path=str(path),
    )

    doc = pymupdf.open(str(path))
    try:
        assert abs(doc[0].rect.width - 792) < 2
        assert abs(doc[0].rect.height - 612) < 2
    finally:
        doc.close()


def test_blocked_remote_image_does_not_fail_the_document(tmp_path):
    path = tmp_path / "out.pdf"
    render_to_pdf(
        "html",
        '<h1>Kept</h1><img src="http://127.0.0.1/secret.png" alt="blocked">',
        page_size="A4",
        orientation="portrait",
        margins="normal",
        allow_remote_images=False,
        output_path=str(path),
    )

    doc = pymupdf.open(str(path))
    try:
        assert "Kept" in doc[0].get_text()
    finally:
        doc.close()


def test_inline_data_image_is_rendered(tmp_path):
    png = (
        "data:image/png;base64,"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk"
        "YAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )
    path = tmp_path / "out.pdf"
    render_to_pdf(
        "html",
        f'<h1>Image</h1><img src="{png}" alt="dot">',
        page_size="A4",
        orientation="portrait",
        margins="normal",
        allow_remote_images=False,
        output_path=str(path),
    )

    assert path.read_bytes().startswith(b"%PDF-")


def test_indic_glyphs_render_to_unicode_text(tmp_path):
    path = tmp_path / "indic.pdf"
    render_to_pdf(
        "markdown",
        "# नमस्ते दुनिया\n\nবাংলা ভাষা পরীক্ষা।\n\nEnglish body.",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        preset="academic",
        allow_remote_images=False,
        output_path=str(path),
    )

    doc = pymupdf.open(str(path))
    try:
        extracted = doc[0].get_text()
        assert "नमस्ते" in extracted
        assert "বাংলা" in extracted
        assert "English body." in extracted
    finally:
        doc.close()


# --- endpoints ------------------------------------------------------------------------


def test_markdown_to_pdf_endpoint(client: TestClient):
    response = _post(
        client,
        "/api/v1/markdown-to-pdf",
        {
            "content": "# Endpoint\n\n| a | b |\n| - | - |\n| 1 | 2 |",
            "page_size": "A4",
            "orientation": "portrait",
            "margins": "normal",
            "preset": "github",
            "allow_remote_images": "false",
        },
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == PDF
    assert "content-length" not in response.headers
    assert response.content.startswith(b"%PDF-")


def test_html_to_pdf_endpoint(client: TestClient):
    response = _post(
        client,
        "/api/v1/html-to-pdf",
        {
            "content": "<h1>Endpoint</h1><p>Body</p><script>alert(1)</script>",
            "page_size": "Letter",
            "orientation": "landscape",
            "margins": "narrow",
            "allow_remote_images": "false",
        },
    )

    assert response.status_code == 200, response.text
    doc = pymupdf.open(stream=response.content, filetype="pdf")
    try:
        assert "Endpoint" in doc[0].get_text()
        assert "alert" not in doc[0].get_text()
    finally:
        doc.close()


def test_markdown_file_upload_and_download_name(client: TestClient):
    response = client.post(
        "/api/v1/markdown-to-pdf",
        data={"page_size": "A4", "orientation": "portrait", "margins": "normal"},
        files={"file": ("notes.md", b"# From file\n\nBody", "text/markdown")},
    )

    assert response.status_code == 200, response.text
    assert 'filename="converted_notes.pdf"' in response.headers["content-disposition"]


def test_empty_content_is_400(client: TestClient):
    response = _post(client, "/api/v1/markdown-to-pdf", {"content": "   "})
    assert response.status_code == 400


def test_both_content_and_file_is_400(client: TestClient):
    response = client.post(
        "/api/v1/html-to-pdf",
        data={"content": "<h1>both</h1>"},
        files={"file": ("page.html", b"<h1>file</h1>", "text/html")},
    )
    assert response.status_code == 400
    assert "either content or a file" in response.json()["detail"]


def test_bad_extension_is_400(client: TestClient):
    response = client.post(
        "/api/v1/html-to-pdf",
        files={"file": ("page.exe", b"<h1>x</h1>", "application/octet-stream")},
    )
    assert response.status_code == 400


def test_content_over_five_megabytes_is_413(client: TestClient):
    response = _post(
        client,
        "/api/v1/markdown-to-pdf",
        {"content": "a" * (5 * 1024 * 1024 + 1)},
    )
    # The app answers 413; some multipart stacks on newer Starlette reject the
    # oversized field with 400 before the handler runs. Either way the content
    # must be refused, never rendered.
    assert response.status_code in (400, 413)
    if response.status_code == 413:
        assert "5MB" in response.json()["detail"]


@pytest.mark.parametrize(
    "data",
    [
        {"content": "# x", "page_size": "A5"},
        {"content": "# x", "orientation": "diagonal"},
        {"content": "# x", "margins": "wide"},
        {"content": "# x", "preset": "fancy"},
    ],
)
def test_invalid_options_are_400(client: TestClient, data):
    response = _post(client, "/api/v1/markdown-to-pdf", data)
    assert response.status_code == 400


def test_worker_timeout_is_504(client: TestClient, monkeypatch):
    import app.routers.pdf as pdf_router

    def timeout(*args, **kwargs):
        raise WorkerTimeout(
            "Processing timed out, the file may be too complex.",
            code="PROCESSING_TIMEOUT",
        )

    monkeypatch.setattr(pdf_router, "markdown_to_pdf_task", timeout)
    response = _post(client, "/api/v1/markdown-to-pdf", {"content": "# x"})
    assert response.status_code == 504
    assert response.json()["code"] == "PROCESSING_TIMEOUT"
