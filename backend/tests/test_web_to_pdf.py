from __future__ import annotations

import time

import pymupdf
import pytest
from fastapi.testclient import TestClient

from app.workers.runner import WorkerTimeout

try:
    from app.tasks.pdf.web_to_pdf.render import (
        _render_html_parts,
        _render_markdown_parts,
        _sanitize_fragment,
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
    html, _ = _render_html_parts(
        "<h1>Title</h1>"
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
    html, _ = _render_markdown_parts(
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
    html, _ = _render_markdown_parts(
        '<script>alert("x")</script>\n\n# Safe',
        page_size="A4",
        orientation="portrait",
        margins="normal",
        preset="github",
    )

    assert "<script" not in html.lower()
    assert "<h1>Safe</h1>" in html


@pytest.mark.parametrize("preset_name", ["minimal", "github", "academic"])
def test_render_markdown_emits_preset_css_after_base_css(preset_name: str):
    from app.tasks.pdf.web_to_pdf import presets

    user_rule = "body { color: #224466; }"
    html, _ = _render_markdown_parts(
        f"<style>{user_rule}</style>\n\n# Heading\n\nParagraph text.",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        preset=preset_name,
    )

    base_idx = html.index(presets.BASE_CSS)
    preset_idx = html.index(presets.PRESET_CSS[preset_name])
    page_idx = html.index("@page { size: A4 portrait; margin: 20mm; }")
    user_idx = html.index(user_rule)

    assert base_idx < preset_idx < page_idx < user_idx


def test_page_geometry_is_injected():
    html, _ = _render_html_parts(
        "<h1>Geometry</h1>",
        page_size="Letter",
        orientation="landscape",
        margins="narrow",
    )

    assert "@page { size: Letter landscape; margin: 10mm; }" in html


def test_user_page_rule_comes_after_the_default():
    html, _ = _render_html_parts(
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
    raw = "<p>before</p><style>unclosed <script>alert(1)</script><p>after</p>"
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
        {"content": "# x", "page_size": "Tabloid"},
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


# --- expanded page sizes, margin boxes, and URL conversion ----------------------------


@pytest.mark.parametrize(
    ("page_size_name", "expected_w", "expected_h"),
    [
        ("A3", 841.89, 1190.55),
        ("A4", 595.28, 841.89),
        ("A5", 419.53, 595.28),
        ("Letter", 612.0, 792.0),
        ("Legal", 612.0, 1008.0),
    ],
)
def test_render_html_supports_all_standard_page_sizes(
    tmp_path, page_size_name, expected_w, expected_h
):
    path = tmp_path / f"{page_size_name}.pdf"
    render_to_pdf(
        "html",
        "<h1>Size test</h1><p>Content</p>",
        page_size=page_size_name,
        orientation="portrait",
        margins="normal",
        allow_remote_images=False,
        output_path=str(path),
    )
    doc = pymupdf.open(str(path))
    try:
        assert abs(doc[0].rect.width - expected_w) < 2.5
        assert abs(doc[0].rect.height - expected_h) < 2.5
    finally:
        doc.close()


def test_render_html_supports_single_page_layout(tmp_path):
    path = tmp_path / "single.pdf"
    paragraphs = "".join(f"<p>Paragraph {i}: lorem ipsum dolor sit amet.</p>" for i in range(60))
    render_to_pdf(
        "html",
        f"<h1>Long Page</h1>{paragraphs}",
        page_size="SinglePage",
        orientation="portrait",
        margins="normal",
        allow_remote_images=False,
        output_path=str(path),
    )
    doc = pymupdf.open(str(path))
    try:
        assert doc.page_count == 1
        assert abs(doc[0].rect.width - 595.28) < 2.5
        assert doc[0].rect.height > 2000
    finally:
        doc.close()


def test_header_footer_and_page_numbers_css_escaping_and_rendering(tmp_path):
    from app.tasks.pdf.web_to_pdf import presets

    html, _ = _render_html_parts(
        "<h1>Report</h1><p>Body text</p>",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        header_text='Q4 "Alpha" \\ Beta\nLine2',
        footer_text="Confidential 'Internal'",
        show_page_numbers=True,
    )

    assert '@top-center { content: "Q4 \\"Alpha\\" \\\\ Beta\\A Line2";' in html
    assert "@bottom-left { content: \"Confidential \\'Internal\\'\";" in html
    assert '@bottom-right { content: "Page " counter(page) " of " counter(pages);' in html

    with pytest.raises(presets.InvalidRequest):
        presets.header_footer_text("x" * 121, "header_text")

    path = tmp_path / "margin_boxes.pdf"
    render_to_pdf(
        "html",
        "<h1>Report</h1><p>Body text</p>",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        allow_remote_images=False,
        header_text="Quarterly Report",
        footer_text="Confidential",
        show_page_numbers=True,
        output_path=str(path),
    )
    doc = pymupdf.open(str(path))
    try:
        extracted = doc[0].get_text()
        assert "Quarterly Report" in extracted
        assert "Confidential" in extracted
        assert "Page 1 of 1" in extracted
    finally:
        doc.close()


def test_render_to_pdf_url_fetches_html_and_css_and_rewrites_relative_urls(tmp_path, monkeypatch):
    import socket

    from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher

    def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    fetcher = SafeUrlFetcher(allow_remote=False, resolver=resolve)
    requests_made: list[tuple[str, str]] = []

    def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
        requests_made.append((parsed.host, parsed.path))
        if parsed.path == "/old":
            return (302, {"location": "https://docs.example.com/guide/page.html"}, b"")
        if parsed.path == "/guide/page.html":
            body = (
                b"<!doctype html><html><head>"
                b'<link rel="stylesheet" href="/assets/print.css">'
                b"</head><body>"
                b"<h1>Fetched Guide</h1>"
                b'<script>alert("xss")</script>'
                b'<a href="next.html">Next</a>'
                b'<img src="/img/logo.png" alt="Logo">'
                b"</body></html>"
            )
            return (200, {"content-type": "text/html; charset=utf-8"}, body)
        if parsed.path == "/assets/print.css":
            return (200, {"content-type": "text/css"}, b"h1 { color: #112233; }")
        return (404, {"content-type": "text/plain"}, b"not found")

    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)

    out_path = tmp_path / "fetched.pdf"
    render_to_pdf(
        "html",
        "",
        url="https://example.com/old",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        allow_remote_images=False,
        header_text="Docs Header",
        footer_text="Docs Footer",
        show_page_numbers=True,
        output_path=str(out_path),
        fetcher=fetcher,
    )

    assert ("example.com", "/old") in requests_made
    assert ("docs.example.com", "/guide/page.html") in requests_made
    assert ("docs.example.com", "/assets/print.css") in requests_made

    doc = pymupdf.open(str(out_path))
    try:
        text = doc[0].get_text()
        assert "Fetched Guide" in text
        assert "Docs Header" in text
        assert "Docs Footer" in text
        assert "Page 1 of 1" in text
        assert "alert" not in text
    finally:
        doc.close()


def test_render_to_pdf_url_rejects_fetched_pathological_lines(tmp_path, monkeypatch):
    """Fetched HTML/CSS get the same single-line guard as editor content: a multi-MB single
    line must 400 before nh3/WeasyPrint scan it, not hold the heavy lane for 60s."""
    import socket

    from app.errors import DomainError
    from app.limits import WEB_CONTENT_MAX_LINE_CHARS
    from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher

    def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    def make_fetcher(html_body: bytes, css_body: bytes = b"body { margin: 0; }"):
        fetcher = SafeUrlFetcher(allow_remote=False, resolver=resolve)

        def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
            if parsed.path.endswith(".css"):
                return (200, {"content-type": "text/css"}, css_body)
            return (200, {"content-type": "text/html; charset=utf-8"}, html_body)

        monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)
        return fetcher

    long_line = "a" * (WEB_CONTENT_MAX_LINE_CHARS + 10)

    # Fetched HTML with one pathological line.
    fetcher = make_fetcher(f"<html><body>{long_line}</body></html>".encode())
    with pytest.raises(DomainError, match="single line"):
        render_to_pdf(
            "html",
            "",
            url="https://example.com/page",
            page_size="A4",
            orientation="portrait",
            margins="normal",
            output_path=str(tmp_path / "long-html.pdf"),
            fetcher=fetcher,
        )

    # Fetched stylesheet with one pathological line.
    css_fetcher = make_fetcher(
        b'<html><head><link rel="stylesheet" href="/big.css"></head><body>ok</body></html>',
        css_body=f"body {{ content: '{long_line}'; }}".encode(),
    )
    with pytest.raises(DomainError, match="single line"):
        render_to_pdf(
            "html",
            "",
            url="https://example.com/page",
            page_size="A4",
            orientation="portrait",
            margins="normal",
            output_path=str(tmp_path / "long-css.pdf"),
            fetcher=css_fetcher,
        )


def test_html_to_pdf_endpoint_rejects_url_combined_with_content_or_file(client: TestClient):
    resp_content = _post(
        client,
        "/api/v1/html-to-pdf",
        {"url": "https://example.com/page", "content": "<h1>hi</h1>"},
    )
    assert resp_content.status_code == 400
    assert "only one" in resp_content.json()["detail"].lower()

    resp_file = client.post(
        "/api/v1/html-to-pdf",
        data={"url": "https://example.com/page"},
        files={"file": ("page.html", b"<h1>hi</h1>", "text/html")},
    )
    assert resp_file.status_code == 400
    assert "only one" in resp_file.json()["detail"].lower()


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://127.0.0.1/",
        "http://10.0.0.1/internal",
        "http://192.168.1.10/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://example.com:8080/page",
        "https://user:pass@example.com/page",
        "file:///etc/passwd",
    ],
)
def test_html_to_pdf_endpoint_rejects_ssrf_and_bad_urls_with_400(client: TestClient, bad_url):
    response = _post(
        client,
        "/api/v1/html-to-pdf",
        {"url": bad_url, "page_size": "A4", "orientation": "portrait", "margins": "normal"},
    )
    assert response.status_code == 400, response.text
    detail = response.json()["detail"]
    assert detail
    assert "Traceback" not in detail


def test_html_to_pdf_endpoint_header_over_120_chars_is_400(client: TestClient):
    response = _post(
        client,
        "/api/v1/html-to-pdf",
        {"content": "<h1>Hi</h1>", "header_text": "A" * 121},
    )
    assert response.status_code == 400
    assert "120" in response.json()["detail"]


def test_html_to_pdf_endpoint_accepts_url_and_print_layout_options(
    client: TestClient, tmp_path, monkeypatch
):
    import app.routers.pdf as pdf_router
    from app.tasks.artifacts import FileArtifact
    from app.tasks.pdf.web_to_pdf.task import WebToPdfResult

    captured: dict[str, object] = {}

    def fake_html_to_pdf_task(content="", **kwargs):
        captured["content"] = content
        captured.update(kwargs)
        pdf_file = tmp_path / "mock.pdf"
        pdf_file.write_bytes(b"%PDF-1.4\n%%EOF\n")
        return WebToPdfResult(
            FileArtifact(str(pdf_file), "converted_docs.example.com.pdf"),
            download_name="converted_docs.example.com.pdf",
        )

    monkeypatch.setattr(pdf_router, "html_to_pdf_task", fake_html_to_pdf_task)

    response = _post(
        client,
        "/api/v1/html-to-pdf",
        {
            "url": "https://docs.example.com/guide",
            "page_size": "A5",
            "orientation": "landscape",
            "margins": "narrow",
            "header_text": "Quarterly Report",
            "footer_text": "Confidential",
            "show_page_numbers": "true",
            "allow_remote_images": "true",
        },
    )
    assert response.status_code == 200, response.text
    assert response.content.startswith(b"%PDF-")
    assert captured["url"] == "https://docs.example.com/guide"
    assert captured["page_size"] == "A5"
    assert captured["orientation"] == "landscape"
    assert captured["margins"] == "10mm"
    assert captured["header_text"] == "Quarterly Report"
    assert captured["footer_text"] == "Confidential"
    assert captured["show_page_numbers"] is True
    assert captured["allow_remote_images"] is True


# --- concurrent stylesheet fetching, image prefetching, and benchmark -----------------


def test_concurrent_stylesheet_fetching_preserves_dom_order_and_skips_failures(monkeypatch, caplog):
    import logging
    import socket

    from app.tasks.pdf.web_to_pdf.render import _prepare_url_document
    from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher, SsrfError

    def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    fetcher = SafeUrlFetcher(allow_remote=False, resolver=resolve)
    html_body = (
        b"<!doctype html><html><head>"
        b'<link rel="stylesheet" href="/s1.css">'
        b'<link rel="stylesheet" href="/bad.css">'
        b'<link rel="stylesheet" href="/s2.css">'
        b'<link rel="stylesheet" href="/s3.css">'
        b"</head><body><h1>Order</h1></body></html>"
    )

    # Deliberately invert sleep times so s3 finishes before s2 and s2 before s1.
    delays = {"/s1.css": 0.08, "/bad.css": 0.02, "/s2.css": 0.04, "/s3.css": 0.005}

    def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
        if parsed.path in delays:
            time.sleep(delays[parsed.path])
        if parsed.path == "/page":
            return (200, {"content-type": "text/html; charset=utf-8"}, html_body)
        if parsed.path == "/bad.css":
            raise SsrfError("Stylesheet blocked")
        return (200, {"content-type": "text/css"}, f"/* {parsed.path} */".encode())

    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)

    with caplog.at_level(logging.WARNING):
        _html_doc, combined_css = _prepare_url_document(
            "https://example.com/page",
            fetcher,
            page_size="A4",
            orientation="portrait",
            margins="normal",
        )

    idx1 = combined_css.index("/* /s1.css */")
    idx2 = combined_css.index("/* /s2.css */")
    idx3 = combined_css.index("/* /s3.css */")
    assert idx1 < idx2 < idx3
    assert "bad.css" not in combined_css
    assert any("Skipping external stylesheet" in rec.message for rec in caplog.records)


def test_render_to_pdf_prefetches_remote_images_for_html_and_markdown(tmp_path, monkeypatch):
    import base64
    import socket
    import threading

    from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher

    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    def run_case(mode: str, content: str, out_name: str):
        fetch_counts: dict[str, int] = {}
        lock = threading.Lock()

        def resolve(host, port, **kwargs):
            ip = "127.0.0.1" if host == "private.example" else "93.184.216.34"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]

        fetcher = SafeUrlFetcher(allow_remote=True, resolver=resolve)

        def fake_fetch(parsed, addresses):
            with lock:
                fetch_counts[parsed.path] = fetch_counts.get(parsed.path, 0) + 1
            return (200, {"content-type": "image/png"}, png_bytes)

        monkeypatch.setattr(fetcher, "_fetch", fake_fetch)

        out_path = tmp_path / out_name
        render_to_pdf(
            mode,
            content,
            page_size="A4",
            orientation="portrait",
            margins="normal",
            allow_remote_images=True,
            output_path=str(out_path),
            fetcher=fetcher,
        )
        assert out_path.read_bytes().startswith(b"%PDF-")
        assert fetcher._closed is True
        return fetch_counts

    html_content = (
        "<style>.unused { background: url(http://private.example/blocked.png); }</style>"
        "<h1>Prefetched</h1>"
        '<img src="https://example.com/a.png" alt="a">'
        '<img src="https://example.com/b.png" alt="b">'
        '<img src="https://example.com/a.png" alt="a-dup">'
    )
    html_counts = run_case("html", html_content, "prefetch_html.pdf")
    assert html_counts == {"/a.png": 1, "/b.png": 1}

    md_content = (
        "# Markdown Images\n\n"
        "![one](https://example.com/m1.png)\n\n"
        "![two](https://example.com/m2.png)\n"
    )
    md_counts = run_case("markdown", md_content, "prefetch_md.pdf")
    assert md_counts == {"/m1.png": 1, "/m2.png": 1}


def test_benchmark_concurrent_prefetch_with_keepalive_and_gzip_vs_serial(tmp_path, monkeypatch):
    import base64
    import gzip
    import http.client
    import http.server
    import socket
    import threading

    from app.tasks.pdf.web_to_pdf.render import _extract_remote_image_urls, _prepare_url_document
    from app.tasks.pdf.web_to_pdf.ssrf import (
        MAX_REMOTE_ASSETS,
        MAX_STYLESHEETS,
        SafeUrlFetcher,
        _PinnedHTTPConnection,
    )

    per_request_delay_sec = 0.03
    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    links = "".join(f'<link rel="stylesheet" href="/css/s{i}.css">' for i in range(MAX_STYLESHEETS))
    imgs = "".join(f'<img src="/img/i{i}.png" alt="img-{i}">' for i in range(MAX_REMOTE_ASSETS))
    raw_html = (
        f"<!doctype html><html><head>{links}</head><body><h1>Benchmark</h1>"
        + ("<p>Repeated documentation paragraph for gzip testing.</p>\n" * 80)
        + f"{imgs}</body></html>"
    ).encode("utf-8")
    raw_css = ("body { color: #222; line-height: 1.5; }\n" * 120).encode("utf-8")
    gzip_html = gzip.compress(raw_html)
    gzip_css = gzip.compress(raw_css)

    stats_lock = threading.Lock()
    stats = {"sockets": set(), "wire_bytes": 0, "uncompressed_bytes": 0}

    class BenchHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def do_GET(self):
            time.sleep(per_request_delay_sec)
            accept_enc = (self.headers.get("Accept-Encoding") or "").lower()
            use_gzip = "gzip" in accept_enc
            if self.path == "/doc":
                payload = gzip_html if use_gzip else raw_html
                uncompressed = len(raw_html)
                ctype = "text/html; charset=utf-8"
                enc = "gzip" if use_gzip else None
            elif self.path.startswith("/css/"):
                payload = gzip_css if use_gzip else raw_css
                uncompressed = len(raw_css)
                ctype = "text/css"
                enc = "gzip" if use_gzip else None
            elif self.path.startswith("/img/"):
                payload = png_bytes
                uncompressed = len(png_bytes)
                ctype = "image/png"
                enc = None
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            with stats_lock:
                stats["sockets"].add(self.client_address)
                stats["wire_bytes"] += len(payload)
                stats["uncompressed_bytes"] += uncompressed

            self.send_response(200)
            self.send_header("Content-Type", ctype)
            if enc:
                self.send_header("Content-Encoding", enc)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header(
                "Connection",
                "close"
                if "close" in (self.headers.get("Connection") or "").lower()
                else "keep-alive",
            )
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format, *args):
            return None

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), BenchHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # 1) Serial baseline: Connection: close, Accept-Encoding: identity, 1 HTML + 10 CSS + 20 IMG.
        serial_paths = (
            ["/doc"]
            + [f"/css/s{i}.css" for i in range(MAX_STYLESHEETS)]
            + [f"/img/i{i}.png" for i in range(MAX_REMOTE_ASSETS)]
        )
        t0 = time.perf_counter()
        for path in serial_paths:
            conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5.0)
            try:
                conn.request(
                    "GET",
                    path,
                    headers={"Accept-Encoding": "identity", "Connection": "close"},
                )
                resp = conn.getresponse()
                assert resp.status == 200
                resp.read()
            finally:
                conn.close()
        serial_elapsed = time.perf_counter() - t0

        # Reset stats for optimized concurrent run.
        stats["sockets"].clear()
        stats["wire_bytes"] = 0
        stats["uncompressed_bytes"] = 0

        dns_calls = 0

        def counting_resolver(host, port, **kwargs):
            nonlocal dns_calls
            dns_calls += 1
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

        fetcher = SafeUrlFetcher(allow_remote=True, resolver=counting_resolver)
        monkeypatch.setattr(
            fetcher,
            "_connection",
            lambda parsed, ip: _PinnedHTTPConnection(
                parsed.host, server.server_port, "127.0.0.1", timeout=fetcher.timeout
            ),
        )

        t1 = time.perf_counter()
        with fetcher:
            html_doc, combined_css = _prepare_url_document(
                "http://bench.example/doc",
                fetcher,
                page_size="A4",
                orientation="portrait",
                margins="normal",
            )
            image_urls = _extract_remote_image_urls(html_doc)
            assert len(image_urls) == MAX_REMOTE_ASSETS
            # Serving prefetched images incurs no extra network latency.
            for img_url in image_urls:
                assert fetcher(img_url)["string"] == png_bytes
        concurrent_elapsed = time.perf_counter() - t1

        reduction = (serial_elapsed - concurrent_elapsed) / serial_elapsed
        assert reduction >= 0.60, (
            f"Expected >=60% latency reduction, got {reduction * 100:.1f}% "
            f"(serial={serial_elapsed:.3f}s, concurrent={concurrent_elapsed:.3f}s)"
        )
        assert dns_calls == 1
        assert len(stats["sockets"]) <= 4
        assert stats["wire_bytes"] < stats["uncompressed_bytes"]
        assert "Repeated documentation paragraph" in html_doc
        assert "line-height: 1.5" in combined_css
    finally:
        server.shutdown()
        server.server_close()


def test_url_render_overlaps_stylesheet_and_image_fetches_preserving_dom_order(
    tmp_path, monkeypatch, caplog
):
    import base64
    import logging
    import socket
    import threading

    from app.tasks.pdf.web_to_pdf import render as render_mod
    from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher, SsrfError

    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    fetcher = SafeUrlFetcher(allow_remote=True, resolver=resolve)
    html_body = (
        b"<!doctype html><html><head>"
        b'<link rel="stylesheet" href="/slow.css">'
        b'<link rel="stylesheet" href="/bad.css">'
        b'<link rel="stylesheet" href="/fast.css">'
        b"</head><body>"
        b"<h1>Overlapped</h1>"
        b'<img src="/img1.png" alt="one">'
        b'<img src="/img2.png" alt="two">'
        b'<div class="hero">Banner</div>'
        b"</body></html>"
    )

    events_lock = threading.Lock()
    timings: dict[str, tuple[float, float]] = {}
    fetch_counts: dict[str, int] = {}

    def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
        start = time.perf_counter()
        with events_lock:
            fetch_counts[parsed.path] = fetch_counts.get(parsed.path, 0) + 1
        if parsed.path == "/page":
            end = time.perf_counter()
            with events_lock:
                timings[parsed.path] = (start, end)
            return (200, {"content-type": "text/html; charset=utf-8"}, html_body)
        if parsed.path == "/slow.css":
            time.sleep(0.15)
            end = time.perf_counter()
            with events_lock:
                timings[parsed.path] = (start, end)
            return (200, {"content-type": "text/css"}, b"/* /slow.css */ h1 { color: #111; }")
        if parsed.path == "/bad.css":
            time.sleep(0.02)
            raise SsrfError("Stylesheet blocked")
        if parsed.path == "/fast.css":
            time.sleep(0.01)
            end = time.perf_counter()
            with events_lock:
                timings[parsed.path] = (start, end)
            return (
                200,
                {"content-type": "text/css"},
                b'/* /fast.css */ .hero { background-image: url("/bg.png"); }',
            )
        if parsed.path in ("/img1.png", "/img2.png", "/bg.png"):
            time.sleep(0.03)
            end = time.perf_counter()
            with events_lock:
                timings[parsed.path] = (start, end)
            return (200, {"content-type": "image/png"}, png_bytes)
        return (404, {"content-type": "text/plain"}, b"not found")

    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)

    captured_html: list[str] = []
    orig_html_cls = render_mod.weasyprint.HTML

    def spy_html(*args, **kwargs):
        if "string" in kwargs:
            captured_html.append(kwargs["string"])
        return orig_html_cls(*args, **kwargs)

    monkeypatch.setattr(render_mod.weasyprint, "HTML", spy_html)

    out_path = tmp_path / "overlapped.pdf"
    with caplog.at_level(logging.WARNING):
        render_to_pdf(
            "html",
            "",
            url="https://example.com/page",
            page_size="A4",
            orientation="portrait",
            margins="normal",
            allow_remote_images=True,
            output_path=str(out_path),
            fetcher=fetcher,
        )

    assert out_path.read_bytes().startswith(b"%PDF-")
    # Image prefetches must have started before the slow stylesheet finished.
    slow_start, slow_end = timings["/slow.css"]
    img1_start, _img1_end = timings["/img1.png"]
    assert slow_start < slow_end
    assert img1_start < slow_end, (
        f"Expected /img1.png ({img1_start:.4f}) to start before /slow.css ended ({slow_end:.4f})"
    )

    # DOM stylesheet order preserved and failed stylesheet skipped with warning.
    assert len(captured_html) == 1
    rendered = captured_html[0]
    assert rendered.index("/* /slow.css */") < rendered.index("/* /fast.css */")
    assert "bad.css" not in rendered
    assert any("Skipping external stylesheet" in rec.message for rec in caplog.records)

    # Every image (including external CSS background) was fetched once via prefetch.
    assert fetch_counts["/img1.png"] == 1
    assert fetch_counts["/img2.png"] == 1
    assert fetch_counts["/bg.png"] == 1


def test_url_render_overlaps_images_even_when_stylesheets_exceed_worker_count(
    tmp_path, monkeypatch
):
    import base64
    import socket
    import threading

    from app.tasks.pdf.web_to_pdf.render import _prepare_url_document
    from app.tasks.pdf.web_to_pdf.ssrf import MAX_STYLESHEETS, SafeUrlFetcher

    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    links = "".join(f'<link rel="stylesheet" href="/css/s{i}.css">' for i in range(MAX_STYLESHEETS))
    html_body = (
        f"<!doctype html><html><head>{links}</head>"
        '<body><h1>Many styles</h1><img src="/img/hero.png" alt="hero"></body></html>'
    ).encode("utf-8")

    lock = threading.Lock()
    timings: dict[str, tuple[float, float]] = {}

    def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
        start = time.perf_counter()
        if parsed.path == "/doc":
            return (200, {"content-type": "text/html; charset=utf-8"}, html_body)
        if parsed.path.startswith("/css/"):
            time.sleep(0.06)
            end = time.perf_counter()
            with lock:
                timings[parsed.path] = (start, end)
            return (200, {"content-type": "text/css"}, b"body { color: #222; }")
        if parsed.path == "/img/hero.png":
            time.sleep(0.01)
            end = time.perf_counter()
            with lock:
                timings[parsed.path] = (start, end)
            return (200, {"content-type": "image/png"}, png_bytes)
        return (404, {"content-type": "text/plain"}, b"missing")

    fetcher = SafeUrlFetcher(allow_remote=True, resolver=resolve)
    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)
    with fetcher:
        _prepare_url_document(
            "https://example.com/doc",
            fetcher,
            page_size="A4",
            orientation="portrait",
            margins="normal",
        )

    css_ends = [end for path, (_start, end) in timings.items() if path.startswith("/css/")]
    assert len(css_ends) == MAX_STYLESHEETS
    img_start, _img_end = timings["/img/hero.png"]
    # With all stylesheet tasks queued ahead of images in one shared pool, the image would not
    # start until every stylesheet finished. Separate bounded pools keep them overlapping.
    assert img_start < max(css_ends)


def test_url_render_enforces_caps_img_priority_and_respects_allow_remote_false(
    tmp_path, monkeypatch
):
    import base64
    import socket
    import threading

    from app.tasks.pdf.web_to_pdf.render import _prepare_url_document
    from app.tasks.pdf.web_to_pdf.ssrf import MAX_REMOTE_ASSETS, MAX_STYLESHEETS, SafeUrlFetcher

    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    links = "".join(
        f'<link rel="stylesheet" href="/css/s{i}.css">' for i in range(MAX_STYLESHEETS + 3)
    )
    imgs = "".join(f'<img src="/img/i{i}.png" alt="i{i}">' for i in range(15))
    inline_style = (
        "<style>"
        '.in0 { background: url("/img/inline0.png"); }'
        '.in1 { background: url("/img/inline1.png"); }'
        "</style>"
    )
    html_body = (
        f"<!doctype html><html><head>{links}{inline_style}</head><body>{imgs}</body></html>"
    ).encode("utf-8")

    # 1) allow_remote=True: enforce MAX_STYLESHEETS=10, MAX_REMOTE_ASSETS=20, and <img> priority.
    fetched_css_paths: list[str] = []
    fetched_img_paths: list[str] = []
    lock = threading.Lock()
    fetcher = SafeUrlFetcher(allow_remote=True, resolver=resolve)

    def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
        if parsed.path == "/doc":
            return (200, {"content-type": "text/html; charset=utf-8"}, html_body)
        if parsed.path.startswith("/css/"):
            idx = int(parsed.path.split("/css/s")[1].split(".")[0])
            with lock:
                fetched_css_paths.append(parsed.path)
            return (
                200,
                {"content-type": "text/css"},
                f'.ext{idx} {{ background: url("/img/ext{idx}.png"); }}'.encode(),
            )
        if parsed.path.startswith("/img/"):
            with lock:
                fetched_img_paths.append(parsed.path)
            return (200, {"content-type": "image/png"}, png_bytes)
        return (404, {"content-type": "text/plain"}, b"missing")

    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)
    with fetcher:
        _prepare_url_document(
            "https://example.com/doc",
            fetcher,
            page_size="A4",
            orientation="portrait",
            margins="normal",
        )

    assert len(fetched_css_paths) == MAX_STYLESHEETS
    assert len(fetched_img_paths) == MAX_REMOTE_ASSETS
    # All 15 <img> tags must be prefetched before CSS url(...) fills the remaining 5 slots.
    for i in range(15):
        assert f"/img/i{i}.png" in fetched_img_paths
    assert "/img/inline0.png" in fetched_img_paths
    assert "/img/inline1.png" in fetched_img_paths
    assert "/img/ext0.png" in fetched_img_paths
    assert "/img/ext1.png" in fetched_img_paths
    assert "/img/ext2.png" in fetched_img_paths
    assert "/img/ext3.png" not in fetched_img_paths

    # 2) allow_remote=False: skip all image prefetching while still fetching bounded stylesheets.
    disabled_img_paths: list[str] = []
    disabled_css_paths: list[str] = []
    disabled_fetcher = SafeUrlFetcher(allow_remote=False, resolver=resolve)

    def fake_fetch_http_disabled(parsed, addresses, *, accept, max_bytes):
        if parsed.path == "/doc":
            return (200, {"content-type": "text/html; charset=utf-8"}, html_body)
        if parsed.path.startswith("/css/"):
            with lock:
                disabled_css_paths.append(parsed.path)
            return (200, {"content-type": "text/css"}, b"body { color: #000; }")
        if parsed.path.startswith("/img/"):
            with lock:
                disabled_img_paths.append(parsed.path)
            return (200, {"content-type": "image/png"}, png_bytes)
        return (404, {"content-type": "text/plain"}, b"missing")

    monkeypatch.setattr(disabled_fetcher, "_fetch_http", fake_fetch_http_disabled)
    with disabled_fetcher:
        _prepare_url_document(
            "https://example.com/doc",
            disabled_fetcher,
            page_size="A4",
            orientation="portrait",
            margins="normal",
        )

    assert len(disabled_css_paths) == MAX_STYLESHEETS
    assert disabled_img_paths == []


def test_font_configuration_created_per_render(tmp_path, monkeypatch):
    from app.tasks.pdf.web_to_pdf import render as render_mod

    seen_font_configs: list[object] = []
    orig_write_pdf = render_mod.weasyprint.HTML.write_pdf

    def spy_write_pdf(self, target=None, *args, **kwargs):
        seen_font_configs.append(kwargs.get("font_config"))
        return orig_write_pdf(self, target, *args, **kwargs)

    monkeypatch.setattr(render_mod.weasyprint.HTML, "write_pdf", spy_write_pdf)

    render_to_pdf(
        "html",
        "<h1>First</h1><p>Body text mentioning @font-face does not declare a CSS rule.</p>",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        output_path=str(tmp_path / "one.pdf"),
    )
    render_to_pdf(
        "markdown",
        "# Second\n\nPlain markdown paragraph.",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        output_path=str(tmp_path / "two.pdf"),
    )
    render_to_pdf(
        "html",
        '<style>@font-face { font-family: "CustomFace"; src: local("DejaVu Sans"); }</style>'
        "<h1>Custom</h1>",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        output_path=str(tmp_path / "three.pdf"),
    )
    render_to_pdf(
        "html",
        # Escaped at-rule previously bypassed the shared-config @font-face regex guard.
        '<style>@\\66ont-face { font-family: "EscapedFace"; src: local("DejaVu Sans"); }'
        "</style><h1>Fourth</h1>",
        page_size="A4",
        orientation="portrait",
        margins="normal",
        output_path=str(tmp_path / "four.pdf"),
    )

    assert len(seen_font_configs) == 4
    assert all(fc is not None for fc in seen_font_configs)
    # Every render gets its own config so document fonts can never leak across warm requests.
    assert len({id(fc) for fc in seen_font_configs}) == 4


def test_benchmark_overlapped_url_fetch_reduces_latency_vs_barrier(tmp_path, monkeypatch):
    import base64
    import http.server
    import socket
    import threading

    from app.tasks.pdf.web_to_pdf.render import (
        _extract_remote_image_urls,
        _fetch_one_stylesheet,
        _prepare_url_document,
        _scan_and_rewrite_raw_html,
    )
    from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher, _PinnedHTTPConnection

    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )
    # One slow stylesheet plus 6 images: a barrier waits for the slow stylesheet before
    # starting any image, while the overlapped pipeline fetches images on the idle workers.
    raw_html = (
        b"<!doctype html><html><head>"
        b'<link rel="stylesheet" href="/css/slow.css">'
        b"</head><body><h1>Overlap Bench</h1>"
        + "".join(f'<img src="/img/i{i}.png" alt="img-{i}">' for i in range(6)).encode("utf-8")
        + b"</body></html>"
    )
    raw_css = b"body { color: #222; }"

    class OverlapBenchHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def do_GET(self):
            if self.path == "/doc":
                payload, ctype = raw_html, "text/html; charset=utf-8"
            elif self.path == "/css/slow.css":
                time.sleep(0.18)
                payload, ctype = raw_css, "text/css"
            elif self.path.startswith("/img/"):
                time.sleep(0.05)
                payload, ctype = png_bytes, "image/png"
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format, *args):
            return None

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), OverlapBenchHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:

        def make_fetcher() -> SafeUrlFetcher:
            fetcher = SafeUrlFetcher(
                allow_remote=True,
                resolver=lambda host, port, **kw: [
                    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))
                ],
            )
            monkeypatch.setattr(
                fetcher,
                "_connection",
                lambda parsed, ip: _PinnedHTTPConnection(
                    parsed.host, server.server_port, "127.0.0.1", timeout=fetcher.timeout
                ),
            )
            return fetcher

        # Baseline: barrier between stylesheet fetching and prefetch_images.
        t0 = time.perf_counter()
        with make_fetcher() as barrier_fetcher:
            doc_html, final_url = barrier_fetcher.fetch_html_document("http://overlap.example/doc")
            rewritten_html, stylesheet_urls = _scan_and_rewrite_raw_html(doc_html, final_url)
            for stylesheet_url in stylesheet_urls:
                _fetch_one_stylesheet(barrier_fetcher, stylesheet_url)
            urls = _extract_remote_image_urls(rewritten_html)
            barrier_fetcher.prefetch_images(urls, max_workers=4)
        barrier_elapsed = time.perf_counter() - t0

        # Overlapped: _prepare_url_document schedules images while the stylesheet downloads.
        t1 = time.perf_counter()
        with make_fetcher() as overlapped_fetcher:
            _prepare_url_document(
                "http://overlap.example/doc",
                overlapped_fetcher,
                page_size="A4",
                orientation="portrait",
                margins="normal",
            )
        overlapped_elapsed = time.perf_counter() - t1

        assert overlapped_elapsed < barrier_elapsed * 0.80, (
            f"Expected overlapped fetch ({overlapped_elapsed:.3f}s) to beat "
            f"barrier baseline ({barrier_elapsed:.3f}s) by >=20%"
        )
    finally:
        server.shutdown()
        server.server_close()
