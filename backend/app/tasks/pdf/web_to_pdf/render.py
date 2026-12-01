"""Markdown/HTML → PDF. Imported only by the spawned worker.

WeasyPrint and the Pango/Cairo native stack live here, never in a router or parent task.
The URL fetcher is our SSRF-safe implementation; ``base_url=None`` prevents WeasyPrint from
resolving relative files against the server's filesystem.
"""

from __future__ import annotations

import html as html_module
import logging
import os
import re
from pathlib import Path

import nh3
from markdown_it import MarkdownIt
from mdit_py_plugins.tasklists import tasklists_plugin

from app.errors import DomainError
from app.limits import WEB_CONTENT_MAX_LINE_CHARS, WEB_CONTENT_MAX_MB
from app.tasks.pdf.web_to_pdf import presets
from app.tasks.pdf.web_to_pdf.ssrf import SafeUrlFetcher, SsrfError

logger = logging.getLogger(__name__)
# fontTools logs every table it prunes at INFO; the worker captures it in the log file, but
# tests and local runs do not need the noise.
logging.getLogger("fontTools").setLevel(logging.WARNING)

_WINDOWS_DLL_HANDLES: list[object] = []


def _configure_windows_libraries() -> None:
    """WeasyPrint's Windows wheels still need Pango/Cairo DLLs.

    The Tesseract installer ships a complete GTK stack, so a developer machine that can
    run OCR usually has everything WeasyPrint needs. Linux images get these from apt and
    this function is a no-op there.
    """
    if os.name != "nt":
        return
    candidates = [
        os.environ.get("WEASYPRINT_DLL_DIR"),
        r"C:\Program Files\GTK3-Runtime Win64\bin",
        r"C:\Program Files\Tesseract-OCR",
        r"C:\Program Files (x86)\Tesseract-OCR",
    ]
    for candidate in candidates:
        if not candidate or not os.path.isdir(candidate):
            continue
        try:
            _WINDOWS_DLL_HANDLES.append(os.add_dll_directory(candidate))
        except (AttributeError, OSError):
            pass
        os.environ["PATH"] = candidate + os.pathsep + os.environ.get("PATH", "")


_configure_windows_libraries()
import weasyprint  # noqa: E402  (must follow the DLL-directory setup on Windows)

MAX_CONTENT_BYTES = WEB_CONTENT_MAX_MB * 1024 * 1024

# This is the HTML surface a document may use. Deliberately absent: script, iframe, object,
# embed, applet, form controls other than task-list checkboxes, link, meta and base.
SAFE_TAGS = {
    "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "blockquote", "br",
    "caption", "cite", "code", "col", "colgroup", "dd", "del", "details", "dfn", "div",
    "dl", "dt", "em", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5",
    "h6", "head", "header", "hr", "html", "i", "img", "input", "ins", "kbd", "label",
    "li", "main", "mark", "nav", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s", "samp",
    "section", "small", "span", "strong", "sub", "summary", "sup", "table", "tbody",
    "td", "tfoot", "th", "thead", "tr", "u", "ul", "body", "var", "wbr",
}

SAFE_ATTRIBUTES = {
    "*": {"class", "id", "title", "lang", "dir", "style", "align", "valign"},
    "a": {"href", "name", "target"},
    "img": {"src", "alt", "width", "height"},
    "input": {"type", "checked", "disabled", "class"},
    "label": {"for"},
    "ol": {"start", "reversed", "type"},
    "li": {"value"},
    "td": {"colspan", "rowspan", "headers"},
    "th": {"colspan", "rowspan", "scope", "abbr"},
    "col": {"span", "width"},
    "colgroup": {"span"},
    "table": {"summary", "width", "border", "cellpadding", "cellspacing"},
    "time": {"datetime"},
    "details": {"open"},
}

SAFE_URL_SCHEMES = {"http", "https", "data", "mailto"}

_STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>(.*?)</style\s*>", re.IGNORECASE | re.DOTALL)
_BODY_RE = re.compile(r"<body\b[^>]*>(.*?)</body\s*>", re.IGNORECASE | re.DOTALL)
_HEAD_RE = re.compile(r"<head\b[^>]*>.*?</head\s*>", re.IGNORECASE | re.DOTALL)
_LANG_RE = re.compile(r"<html\b[^>]*\blang\s*=\s*[\"']([^\"']+)[\"']", re.IGNORECASE)


def _safe_css(css: str) -> str:
    """Never let a style block close the generated <style> element."""
    return re.sub(r"</style", r"<\\/style", css or "", flags=re.IGNORECASE)


def _sanitize_fragment(raw: str) -> tuple[str, str, str | None]:
    """Return ``(safe body html, extracted style text, lang)``.

    Style blocks are removed before nh3 and re-inserted into a generated style element, so
    the document keeps its CSS without giving nh3 raw-text element handling a say.
    """
    raw = raw or ""
    styles: list[str] = []

    def _extract_style(match: re.Match[str]) -> str:
        styles.append(match.group(1))
        return ""

    # One scan over up to 5 MB: findall() plus sub() walked the whole document twice.
    without_styles, _ = _STYLE_BLOCK_RE.subn(_extract_style, raw)
    cleaned = nh3.clean(
        without_styles,
        tags=SAFE_TAGS,
        attributes=SAFE_ATTRIBUTES,
        url_schemes=SAFE_URL_SCHEMES,
        link_rel="noopener noreferrer",
        strip_comments=True,
    )

    body_match = _BODY_RE.search(cleaned)
    if body_match:
        body = body_match.group(1)
    else:
        body = _HEAD_RE.sub("", cleaned)
        body = re.sub(r"</?(?:html|body)\b[^>]*>", "", body, flags=re.IGNORECASE)

    lang_match = _LANG_RE.search(raw)
    lang = lang_match.group(1).strip() if lang_match else None
    if lang and not re.fullmatch(r"[A-Za-z0-9_-]{1,35}", lang):
        lang = None

    return body, _safe_css("\n".join(styles)), lang


def _document(body: str, css: str, lang: str | None = None) -> str:
    lang_attr = f' lang="{html_module.escape(lang, quote=True)}"' if lang else ""
    return (
        '<!doctype html><html'
        f'{lang_attr}><head><meta charset="utf-8">'
        f"<style>{_safe_css(css)}</style></head><body>{body}</body></html>"
    )


def render_markdown(
    markdown: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    allow_remote_images: bool,
) -> str:
    """Render Markdown to a complete, sanitized HTML document."""
    size = presets.page_size(page_size)
    direction = presets.orientation(orientation)
    margin_value = presets.margin(margins)
    preset_name = presets.preset(preset)

    parser = MarkdownIt("gfm-like", {"html": True, "linkify": True})
    parser.use(tasklists_plugin)
    raw_html = parser.render(markdown)

    body, user_css, lang = _sanitize_fragment(raw_html)
    css = presets.markdown_css(
        size=size,
        direction=direction,
        margin_value=margin_value,
        preset_name=preset_name,
        user_css=user_css,
    )
    return _document(body, css, lang)


def render_html(
    html: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    allow_remote_images: bool,
) -> str:
    """Sanitize an HTML document and add page geometry plus defensive print CSS."""
    size = presets.page_size(page_size)
    direction = presets.orientation(orientation)
    margin_value = presets.margin(margins)

    body, user_css, lang = _sanitize_fragment(html)
    css = presets.html_css(
        size=size,
        direction=direction,
        margin_value=margin_value,
        user_css=user_css,
    )
    return _document(body, css, lang)


def render_to_pdf(
    mode: str,
    content: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str = "github",
    allow_remote_images: bool = False,
    output_path: str,
) -> None:
    """Render one document to ``output_path``. Raises DomainError for bad input."""
    if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
        raise DomainError("Content exceeds the 5 MB limit.")
    if any(len(line) > WEB_CONTENT_MAX_LINE_CHARS for line in content.splitlines()):
        raise DomainError(
            f"A single line is longer than {WEB_CONTENT_MAX_LINE_CHARS:,} characters. "
            "Break long lines into paragraphs before rendering."
        )

    if mode == "markdown":
        html = render_markdown(
            content,
            page_size=page_size,
            orientation=orientation,
            margins=margins,
            preset=preset,
            allow_remote_images=allow_remote_images,
        )
    elif mode == "html":
        html = render_html(
            content,
            page_size=page_size,
            orientation=orientation,
            margins=margins,
            allow_remote_images=allow_remote_images,
        )
    else:
        raise DomainError("Unknown document mode.")

    fetcher = SafeUrlFetcher(allow_remote=allow_remote_images)
    try:
        weasyprint.HTML(
            string=html,
            base_url=None,
            url_fetcher=fetcher,
        ).write_pdf(output_path)
    except SsrfError as exc:
        raise DomainError(str(exc)) from exc
    except Exception as exc:
        logger.exception("WeasyPrint failed to render the document")
        raise DomainError(
            "The document could not be rendered as a PDF. Check its HTML and try again."
        ) from exc

    path = Path(output_path)
    if not path.is_file() or path.stat().st_size == 0:
        raise DomainError("The document could not be rendered as a PDF.")
    with path.open("rb") as handle:
        if handle.read(5) != b"%PDF-":
            raise DomainError("The document could not be rendered as a PDF.")
