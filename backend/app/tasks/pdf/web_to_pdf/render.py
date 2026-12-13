"""Markdown/HTML → PDF. Imported only by the spawned worker.

WeasyPrint and the Pango/Cairo native stack live here, never in a router or parent task.
The URL fetcher is our SSRF-safe implementation; ``base_url=None`` prevents WeasyPrint from
resolving relative files against the server's filesystem.
"""

from __future__ import annotations

import contextlib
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
        with contextlib.suppress(AttributeError, OSError):
            _WINDOWS_DLL_HANDLES.append(os.add_dll_directory(candidate))
        os.environ["PATH"] = candidate + os.pathsep + os.environ.get("PATH", "")


_configure_windows_libraries()
import weasyprint  # noqa: E402  (must follow the DLL-directory setup on Windows)

MAX_CONTENT_BYTES = WEB_CONTENT_MAX_MB * 1024 * 1024

# This is the HTML surface a document may use. Deliberately absent: script, iframe, object,
# embed, applet, form controls other than task-list checkboxes, link, meta and base.
SAFE_TAGS = {
    "a",
    "abbr",
    "address",
    "article",
    "aside",
    "b",
    "bdi",
    "bdo",
    "blockquote",
    "br",
    "caption",
    "cite",
    "code",
    "col",
    "colgroup",
    "dd",
    "del",
    "details",
    "dfn",
    "div",
    "dl",
    "dt",
    "em",
    "figcaption",
    "figure",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hr",
    "html",
    "i",
    "img",
    "input",
    "ins",
    "kbd",
    "label",
    "li",
    "main",
    "mark",
    "nav",
    "ol",
    "p",
    "pre",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "section",
    "small",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "body",
    "var",
    "wbr",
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

_ASCII_LOWER = str.maketrans(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "abcdefghijklmnopqrstuvwxyz",
)
_HTML_WHITESPACE = frozenset(" \t\r\n\f")
_HTML_TAG_BOUNDARY = frozenset(" \t\r\n\f/>")
_WRAPPER_TAGS = frozenset({"html", "body"})
_LANG_VALUE_RE = re.compile(r"[A-Za-z0-9_-]{1,35}")


def _safe_css(css: str) -> str:
    """Never let a style block close the generated <style> element."""
    return re.sub(r"</style", r"<\\/style", css or "", flags=re.IGNORECASE)


def _find_close_tag(lower: str, tag: str, start: int) -> tuple[int, int] | None:
    """Return ``(close_start, close_end)`` for the first ``</tag ...>`` at or after ``start``."""
    needle = f"</{tag}"
    needle_len = len(needle)
    n = len(lower)
    pos = start
    while pos < n:
        idx = lower.find(needle, pos)
        if idx == -1:
            return None
        end = idx + needle_len
        while end < n and lower[end] in _HTML_WHITESPACE:
            end += 1
        if end < n and lower[end] == ">":
            return idx, end + 1
        pos = end
    return None


def _extract_tag_blocks(
    text: str,
    tag: str,
    lower: str | None = None,
) -> tuple[str, list[str]]:
    """Remove matched ``<tag ...>...</tag>`` blocks in linear time.

    Returns ``(text_without_blocks, extracted_block_contents)``. Unclosed opening tags
    are left untouched so downstream HTML sanitization handles them safely.
    """
    if lower is None:
        lower = text.translate(_ASCII_LOWER)
    open_needle = f"<{tag}"
    open_len = len(open_needle)
    n = len(lower)
    parts: list[str] = []
    blocks: list[str] = []
    cursor = 0
    pos = 0

    while pos < n:
        start = lower.find(open_needle, pos)
        if start == -1:
            break
        after_name = start + open_len
        if after_name >= n or lower[after_name] not in _HTML_TAG_BOUNDARY:
            pos = after_name
            continue
        gt = lower.find(">", after_name)
        if gt == -1:
            break
        close = _find_close_tag(lower, tag, gt + 1)
        if close is None:
            break
        close_start, close_end = close
        parts.append(text[cursor:start])
        blocks.append(text[gt + 1 : close_start])
        cursor = close_end
        pos = close_end

    if cursor == 0:
        return text, blocks
    parts.append(text[cursor:])
    return "".join(parts), blocks


def _extract_first_tag_inner(
    text: str,
    tag: str,
    lower: str | None = None,
) -> str | None:
    """Return the inner HTML of the first matched ``<tag ...>...</tag>`` in linear time."""
    if lower is None:
        lower = text.translate(_ASCII_LOWER)
    open_needle = f"<{tag}"
    open_len = len(open_needle)
    n = len(lower)
    pos = 0

    while pos < n:
        start = lower.find(open_needle, pos)
        if start == -1:
            return None
        after_name = start + open_len
        if after_name >= n or lower[after_name] not in _HTML_TAG_BOUNDARY:
            pos = after_name
            continue
        gt = lower.find(">", after_name)
        if gt == -1:
            return None
        close = _find_close_tag(lower, tag, gt + 1)
        if close is None:
            return None
        return text[gt + 1 : close[0]]
    return None


def _strip_tags(text: str, tags: frozenset[str]) -> str:
    """Remove opening and closing tags for ``tags`` in linear time."""
    lower = text.translate(_ASCII_LOWER)
    n = len(lower)
    parts: list[str] = []
    cursor = 0
    pos = 0

    while pos < n:
        lt = lower.find("<", pos)
        if lt == -1:
            break
        name_start = lt + 1
        if name_start < n and lower[name_start] == "/":
            name_start += 1
        name_end = name_start
        while name_end < n and "a" <= lower[name_end] <= "z":
            name_end += 1
        if (
            name_end > name_start
            and lower[name_start:name_end] in tags
            and name_end < n
            and lower[name_end] in _HTML_TAG_BOUNDARY
        ):
            gt = lower.find(">", name_end)
            if gt == -1:
                break
            parts.append(text[cursor:lt])
            cursor = gt + 1
            pos = gt + 1
        else:
            pos = lt + 1

    if cursor == 0:
        return text
    parts.append(text[cursor:])
    return "".join(parts)


def _extract_html_lang(raw: str, lower: str | None = None) -> str | None:
    """Extract the first valid ``lang`` attribute from an ``<html>`` start tag in linear time."""
    if lower is None:
        lower = raw.translate(_ASCII_LOWER)
    n = len(lower)
    pos = 0

    while pos < n:
        start = lower.find("<html", pos)
        if start == -1:
            return None
        after_name = start + 5
        if after_name >= n or lower[after_name] not in _HTML_TAG_BOUNDARY:
            pos = after_name
            continue
        gt = lower.find(">", after_name)
        if gt == -1:
            return None
        attr_pos = after_name
        while attr_pos < gt:
            idx = lower.find("lang", attr_pos, gt)
            if idx == -1:
                break
            if idx > after_name and lower[idx - 1] not in _HTML_WHITESPACE:
                attr_pos = idx + 4
                continue
            eq = idx + 4
            while eq < gt and lower[eq] in _HTML_WHITESPACE:
                eq += 1
            if eq >= gt or lower[eq] != "=":
                attr_pos = eq
                continue
            val_start = eq + 1
            while val_start < gt and lower[val_start] in _HTML_WHITESPACE:
                val_start += 1
            if val_start >= gt or lower[val_start] not in ("'", '"'):
                attr_pos = val_start
                continue
            quote = lower[val_start]
            val_end = lower.find(quote, val_start + 1, gt)
            if val_end == -1:
                break
            candidate = raw[val_start + 1 : val_end].strip()
            if _LANG_VALUE_RE.fullmatch(candidate):
                return candidate
            attr_pos = val_end + 1
        pos = gt + 1
    return None


def _sanitize_fragment(raw: str) -> tuple[str, str, str | None]:
    """Return ``(safe body html, extracted style text, lang)``.

    Style blocks are removed before nh3 and re-inserted into a generated style element, so
    the document keeps its CSS without giving nh3 raw-text element handling a say.
    """
    raw = raw or ""
    raw_lower = raw.translate(_ASCII_LOWER)
    without_styles, styles = _extract_tag_blocks(raw, "style", raw_lower)
    cleaned = nh3.clean(
        without_styles,
        tags=SAFE_TAGS,
        attributes=SAFE_ATTRIBUTES,
        url_schemes=SAFE_URL_SCHEMES,
        link_rel="noopener noreferrer",
        strip_comments=True,
    )

    cleaned_lower = cleaned.translate(_ASCII_LOWER)
    body = _extract_first_tag_inner(cleaned, "body", cleaned_lower)
    if body is None:
        body, _ = _extract_tag_blocks(cleaned, "head", cleaned_lower)
        body = _strip_tags(body, _WRAPPER_TAGS)

    lang = _extract_html_lang(raw, raw_lower)
    return body, _safe_css("\n".join(styles)), lang


def _document(body: str, css: str, lang: str | None = None) -> str:
    lang_attr = f' lang="{html_module.escape(lang, quote=True)}"' if lang else ""
    return (
        "<!doctype html><html"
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
        )
    elif mode == "html":
        html = render_html(
            content,
            page_size=page_size,
            orientation=orientation,
            margins=margins,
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
