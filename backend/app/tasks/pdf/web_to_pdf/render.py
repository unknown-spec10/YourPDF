"""Markdown/HTML → PDF. Imported only by the spawned worker.

WeasyPrint and the Pango/Cairo native stack live here, never in a router or parent task.
The URL fetcher is our SSRF-safe implementation; ``base_url=None`` prevents WeasyPrint from
resolving relative files against the server's filesystem.
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import html as html_module
import logging
import os
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import nh3
from markdown_it import MarkdownIt
from mdit_py_plugins.tasklists import tasklists_plugin

from app.errors import DomainError
from app.limits import WEB_CONTENT_MAX_LINE_CHARS, WEB_CONTENT_MAX_MB
from app.tasks.pdf.web_to_pdf import presets
from app.tasks.pdf.web_to_pdf.ssrf import (
    MAX_REMOTE_ASSETS,
    MAX_STYLESHEETS,
    SafeUrlFetcher,
    SsrfError,
)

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
from weasyprint.text.fonts import FontConfiguration  # noqa: E402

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


_CSS_IMPORT_RE = re.compile(r"@import\b[^;{}]*;?", re.IGNORECASE)
_CSS_URL_RE = re.compile(r"url\(\s*(['\"]?)([^)'\"\s]+)\1\s*\)", re.IGNORECASE)
_MAX_FETCH_WORKERS = 4
# URL documents split the four-worker fetch budget between stylesheets and images so a page
# with more stylesheets than workers still overlaps image prefetches with CSS downloads.
_MAX_STYLESHEET_WORKERS = 2
_MAX_IMAGE_WORKERS = 2


def _is_http_url(candidate: str) -> bool:
    if not candidate:
        return False
    try:
        scheme = (urlsplit(candidate).scheme or "").lower()
    except ValueError:
        return False
    return scheme in {"http", "https"}


class _RemoteImageUrlParser(HTMLParser):
    """Extract remote HTTP(S) image URLs from sanitized HTML and embedded CSS."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._in_style = False
        self._style_chunks: list[str] = []
        self.img_urls: list[str] = []
        self.css_urls: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lower_tag = tag.lower()
        if lower_tag == "style":
            self._in_style = True
            return
        for name, value in attrs:
            if not value:
                continue
            lower_name = name.lower()
            if lower_tag == "img" and lower_name == "src":
                candidate = value.strip()
                if _is_http_url(candidate):
                    self.img_urls.append(candidate)
            elif lower_name == "style":
                for match in _CSS_URL_RE.finditer(value):
                    candidate = match.group(2).strip()
                    if _is_http_url(candidate):
                        self.css_urls.append(candidate)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "style" and self._in_style:
            self._in_style = False
            css_text = "".join(self._style_chunks)
            self._style_chunks.clear()
            for match in _CSS_URL_RE.finditer(css_text):
                candidate = match.group(2).strip()
                if _is_http_url(candidate):
                    self.css_urls.append(candidate)

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self._style_chunks.append(data)


def _extract_css_image_urls(css: str) -> list[str]:
    """Return HTTP(S) image URLs referenced by CSS ``url(...)`` expressions."""
    urls: list[str] = []
    for match in _CSS_URL_RE.finditer(css or ""):
        candidate = match.group(2).strip()
        if _is_http_url(candidate):
            urls.append(candidate)
    return urls


def _extract_remote_image_urls(html_doc: str) -> list[str]:
    """Return deduplicated HTTP(S) image URLs, prioritizing ``<img>`` over CSS ``url(...)``."""
    parser = _RemoteImageUrlParser()
    parser.feed(html_doc or "")
    parser.close()

    deduped: list[str] = []
    seen: set[str] = set()
    for candidate in (*parser.img_urls, *parser.css_urls):
        if candidate not in seen:
            seen.add(candidate)
            deduped.append(candidate)
    return deduped


def _resolve_relative_url(value: str, base_url: str) -> str:
    candidate = (value or "").strip()
    if not candidate or candidate.startswith("#"):
        return candidate
    try:
        parts = urlsplit(candidate)
    except ValueError:
        return candidate
    if parts.scheme:
        return candidate
    return urljoin(base_url, candidate)


class _RawHtmlPreprocessor(HTMLParser):
    """Single-pass scanner that extracts stylesheet URLs and rewrites relative ``img``/``a`` URLs."""

    def __init__(self, base_url: str, *, max_stylesheets: int = MAX_STYLESHEETS) -> None:
        super().__init__(convert_charrefs=False)
        self._base_url = base_url
        self._max_stylesheets = max_stylesheets
        self._out: list[str] = []
        self.stylesheet_urls: list[str] = []
        self._seen_stylesheets: set[str] = set()

    def _record_stylesheet(self, attrs: list[tuple[str, str | None]]) -> None:
        if len(self.stylesheet_urls) >= self._max_stylesheets:
            return
        rel_value = ""
        href_value = ""
        for name, value in attrs:
            if value is None:
                continue
            lower_name = name.lower()
            if lower_name == "rel":
                rel_value = html_module.unescape(value)
            elif lower_name == "href":
                href_value = html_module.unescape(value).strip()
        rels = {token.lower() for token in rel_value.split()}
        if "stylesheet" not in rels or not href_value:
            return
        resolved = _resolve_relative_url(href_value, self._base_url)
        if resolved and resolved not in self._seen_stylesheets:
            self._seen_stylesheets.add(resolved)
            self.stylesheet_urls.append(resolved)

    def _process_tag(
        self, tag: str, attrs: list[tuple[str, str | None]], *, self_closing: bool
    ) -> None:
        lower_tag = tag.lower()
        if lower_tag == "link":
            self._record_stylesheet(attrs)
            raw = self.get_starttag_text()
            if raw is not None:
                self._out.append(raw)
            return

        target_attr = "src" if lower_tag == "img" else ("href" if lower_tag == "a" else None)
        if target_attr is None:
            raw = self.get_starttag_text()
            if raw is not None:
                self._out.append(raw)
            return

        rebuilt = [f"<{tag}"]
        for name, value in attrs:
            if value is None:
                rebuilt.append(f" {name}")
                continue
            decoded_value = html_module.unescape(value)
            if name.lower() == target_attr:
                decoded_value = _resolve_relative_url(decoded_value, self._base_url)
            escaped_value = html_module.escape(decoded_value, quote=True)
            rebuilt.append(f' {name}="{escaped_value}"')
        rebuilt.append(" />" if self_closing else ">")
        self._out.append("".join(rebuilt))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._process_tag(tag, attrs, self_closing=False)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._process_tag(tag, attrs, self_closing=True)

    def handle_endtag(self, tag: str) -> None:
        self._out.append(f"</{tag}>")

    def handle_data(self, data: str) -> None:
        self._out.append(data)

    def handle_entityref(self, name: str) -> None:
        self._out.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        self._out.append(f"&#{name};")

    def handle_comment(self, data: str) -> None:
        self._out.append(f"<!--{data}-->")

    def handle_decl(self, decl: str) -> None:
        self._out.append(f"<!{decl}>")

    def handle_pi(self, data: str) -> None:
        self._out.append(f"<?{data}>")

    def get_html(self) -> str:
        return "".join(self._out)


def _scan_and_rewrite_raw_html(
    raw_html: str,
    base_url: str,
    *,
    max_stylesheets: int = MAX_STYLESHEETS,
) -> tuple[str, list[str]]:
    """Extract deduplicated stylesheet URLs and rewrite relative ``img``/``a`` URLs in one pass."""
    preprocessor = _RawHtmlPreprocessor(base_url, max_stylesheets=max_stylesheets)
    preprocessor.feed(raw_html or "")
    preprocessor.close()
    return preprocessor.get_html(), preprocessor.stylesheet_urls


def _rewrite_relative_css_urls(css: str, base_url: str) -> str:
    stripped = _CSS_IMPORT_RE.sub("", css or "")

    def _replace(match: re.Match[str]) -> str:
        quote = match.group(1) or '"'
        target = match.group(2)
        resolved = _resolve_relative_url(target, base_url)
        return f"url({quote}{resolved}{quote})"

    return _CSS_URL_RE.sub(_replace, stripped)


def _reject_pathological_lines(text: str) -> None:
    """The editor-content line guard, applied equally to fetched content: a multi-MB single
    line makes nh3/WeasyPrint scan pathological input while holding the serialized heavy lane."""
    if any(len(line) > WEB_CONTENT_MAX_LINE_CHARS for line in text.splitlines()):
        raise DomainError(
            f"A single line is longer than {WEB_CONTENT_MAX_LINE_CHARS:,} characters. "
            "Break long lines into paragraphs before rendering."
        )


def _fetch_one_stylesheet(
    fetcher: SafeUrlFetcher, stylesheet_url: str
) -> tuple[str, tuple[str, str] | SsrfError]:
    try:
        return stylesheet_url, fetcher.fetch_stylesheet(stylesheet_url)
    except SsrfError as exc:
        return stylesheet_url, exc
    except Exception:
        # Worker-thread failures surface as a skipped stylesheet, not an unmapped 500.
        return stylesheet_url, SsrfError("Could not fetch the stylesheet.")


def _fetch_url_document(url: str, fetcher: SafeUrlFetcher) -> tuple[str, str, str]:
    """Fetch a public webpage and its bounded external CSS, rewriting relative asset URLs."""
    raw_html, final_url = fetcher.fetch_html_document(url)
    _reject_pathological_lines(raw_html)

    rewritten_html, stylesheet_urls = _scan_and_rewrite_raw_html(
        raw_html, final_url, max_stylesheets=MAX_STYLESHEETS
    )
    fetched_stylesheets: list[tuple[str, tuple[str, str] | SsrfError]] = []

    if len(stylesheet_urls) == 1:
        fetched_stylesheets = [_fetch_one_stylesheet(fetcher, stylesheet_urls[0])]
    elif len(stylesheet_urls) > 1:
        worker_count = min(_MAX_FETCH_WORKERS, len(stylesheet_urls))
        with concurrent.futures.ThreadPoolExecutor(max_workers=worker_count) as executor:
            futures = [
                executor.submit(_fetch_one_stylesheet, fetcher, s_url) for s_url in stylesheet_urls
            ]
            fetched_stylesheets = [future.result() for future in futures]

    linked_css_parts: list[str] = []
    for stylesheet_url, outcome in fetched_stylesheets:
        if isinstance(outcome, SsrfError):
            logger.warning("Skipping external stylesheet %s: %s", stylesheet_url, outcome)
            continue
        css_text, css_final_url = outcome
        _reject_pathological_lines(css_text)
        linked_css_parts.append(_rewrite_relative_css_urls(css_text, css_final_url))

    return rewritten_html, "\n".join(linked_css_parts), final_url


def _render_markdown_parts(
    markdown: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    header_text: str | None = None,
    footer_text: str | None = None,
    show_page_numbers: bool = False,
) -> tuple[str, str]:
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
        header_text=header_text,
        footer_text=footer_text,
        show_page_numbers=show_page_numbers,
    )
    return _document(body, css, lang), user_css


def render_markdown(
    markdown: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    preset: str,
    header_text: str | None = None,
    footer_text: str | None = None,
    show_page_numbers: bool = False,
) -> str:
    """Render Markdown to a complete, sanitized HTML document."""
    html_doc, _user_css = _render_markdown_parts(
        markdown,
        page_size=page_size,
        orientation=orientation,
        margins=margins,
        preset=preset,
        header_text=header_text,
        footer_text=footer_text,
        show_page_numbers=show_page_numbers,
    )
    return html_doc


def _render_html_parts(
    html: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    extra_css: str = "",
    base_url: str | None = None,
    header_text: str | None = None,
    footer_text: str | None = None,
    show_page_numbers: bool = False,
) -> tuple[str, str]:
    size = presets.page_size(page_size)
    direction = presets.orientation(orientation)
    margin_value = presets.margin(margins)

    body, inline_css, lang = _sanitize_fragment(html)
    if base_url and inline_css:
        inline_css = _rewrite_relative_css_urls(inline_css, base_url)
    combined_user_css = "\n".join(part for part in (extra_css, inline_css) if part)
    css = presets.html_css(
        size=size,
        direction=direction,
        margin_value=margin_value,
        user_css=combined_user_css,
        header_text=header_text,
        footer_text=footer_text,
        show_page_numbers=show_page_numbers,
    )
    return _document(body, css, lang), combined_user_css


def render_html(
    html: str,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    extra_css: str = "",
    base_url: str | None = None,
    header_text: str | None = None,
    footer_text: str | None = None,
    show_page_numbers: bool = False,
) -> str:
    """Sanitize an HTML document and add page geometry plus defensive print CSS."""
    html_doc, _user_css = _render_html_parts(
        html,
        page_size=page_size,
        orientation=orientation,
        margins=margins,
        extra_css=extra_css,
        base_url=base_url,
        header_text=header_text,
        footer_text=footer_text,
        show_page_numbers=show_page_numbers,
    )
    return html_doc


def _prepare_url_document(
    url: str,
    fetcher: SafeUrlFetcher,
    *,
    page_size: str,
    orientation: str,
    margins: str,
    header_text: str | None = None,
    footer_text: str | None = None,
    show_page_numbers: bool = False,
) -> tuple[str, str]:
    """Fetch, sanitize, and prefetch assets for a URL document with overlapped CSS/image I/O."""
    size = presets.page_size(page_size)
    direction = presets.orientation(orientation)
    margin_value = presets.margin(margins)

    raw_html, final_url = fetcher.fetch_html_document(url)
    _reject_pathological_lines(raw_html)

    rewritten_html, stylesheet_urls = _scan_and_rewrite_raw_html(
        raw_html, final_url, max_stylesheets=MAX_STYLESHEETS
    )

    max_remote_assets = min(MAX_REMOTE_ASSETS, fetcher.max_assets)
    linked_css_parts: list[str] = []

    if stylesheet_urls or fetcher.allow_remote:
        with contextlib.ExitStack() as stack:
            stylesheet_executor = (
                stack.enter_context(
                    concurrent.futures.ThreadPoolExecutor(max_workers=_MAX_STYLESHEET_WORKERS)
                )
                if stylesheet_urls
                else None
            )
            image_executor = (
                stack.enter_context(
                    concurrent.futures.ThreadPoolExecutor(max_workers=_MAX_IMAGE_WORKERS)
                )
                if fetcher.allow_remote and max_remote_assets > 0
                else None
            )
            stylesheet_futures = (
                [
                    stylesheet_executor.submit(_fetch_one_stylesheet, fetcher, s_url)
                    for s_url in stylesheet_urls
                ]
                if stylesheet_executor is not None
                else []
            )

            body, inline_css, lang = _sanitize_fragment(rewritten_html)
            if inline_css:
                inline_css = _rewrite_relative_css_urls(inline_css, final_url)

            submitted_images: set[str] = set()
            image_futures: list[concurrent.futures.Future[None]] = []

            def _schedule_image(candidate: str) -> None:
                if image_executor is None or candidate in submitted_images:
                    return
                if len(submitted_images) >= max_remote_assets:
                    return
                submitted_images.add(candidate)
                image_futures.append(image_executor.submit(fetcher.prefetch_image, candidate))

            if image_executor is not None:
                body_urls = _extract_remote_image_urls(body)
                inline_css_urls = _extract_css_image_urls(inline_css)
                for candidate in (*body_urls, *inline_css_urls):
                    if len(submitted_images) >= max_remote_assets:
                        break
                    _schedule_image(candidate)

            for future in stylesheet_futures:
                stylesheet_url, outcome = future.result()
                if isinstance(outcome, SsrfError):
                    logger.warning("Skipping external stylesheet %s: %s", stylesheet_url, outcome)
                    continue
                css_text, css_final_url = outcome
                _reject_pathological_lines(css_text)
                rewritten_css = _rewrite_relative_css_urls(css_text, css_final_url)
                linked_css_parts.append(rewritten_css)
                if image_executor is not None and len(submitted_images) < max_remote_assets:
                    for css_img_url in _extract_css_image_urls(rewritten_css):
                        if len(submitted_images) >= max_remote_assets:
                            break
                        _schedule_image(css_img_url)

            for image_future in image_futures:
                image_future.result()
    else:
        body, inline_css, lang = _sanitize_fragment(rewritten_html)
        if inline_css:
            inline_css = _rewrite_relative_css_urls(inline_css, final_url)

    extra_css = "\n".join(linked_css_parts)
    combined_user_css = "\n".join(part for part in (extra_css, inline_css) if part)
    css = presets.html_css(
        size=size,
        direction=direction,
        margin_value=margin_value,
        user_css=combined_user_css,
        header_text=header_text,
        footer_text=footer_text,
        show_page_numbers=show_page_numbers,
    )
    return _document(body, css, lang), combined_user_css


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
    url: str | None = None,
    header_text: str | None = None,
    footer_text: str | None = None,
    show_page_numbers: bool = False,
    fetcher: SafeUrlFetcher | None = None,
) -> None:
    """Render one document to ``output_path``. Raises DomainError for bad input."""
    active_fetcher = fetcher or SafeUrlFetcher(allow_remote=allow_remote_images)
    try:
        if url:
            if mode != "html":
                raise DomainError("URL conversion is only supported for HTML to PDF.")
            try:
                html, _user_css = _prepare_url_document(
                    url,
                    active_fetcher,
                    page_size=page_size,
                    orientation=orientation,
                    margins=margins,
                    header_text=header_text,
                    footer_text=footer_text,
                    show_page_numbers=show_page_numbers,
                )
            except SsrfError as exc:
                raise DomainError(str(exc)) from exc
        else:
            if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
                raise DomainError("Content exceeds the 5 MB limit.")
            _reject_pathological_lines(content)

            if mode == "markdown":
                html, _user_css = _render_markdown_parts(
                    content,
                    page_size=page_size,
                    orientation=orientation,
                    margins=margins,
                    preset=preset,
                    header_text=header_text,
                    footer_text=footer_text,
                    show_page_numbers=show_page_numbers,
                )
            elif mode == "html":
                html, _user_css = _render_html_parts(
                    content,
                    page_size=page_size,
                    orientation=orientation,
                    margins=margins,
                    header_text=header_text,
                    footer_text=footer_text,
                    show_page_numbers=show_page_numbers,
                )
            else:
                raise DomainError("Unknown document mode.")

            if active_fetcher.allow_remote:
                image_urls = _extract_remote_image_urls(html)[:MAX_REMOTE_ASSETS]
                if image_urls:
                    active_fetcher.prefetch_images(image_urls, max_workers=_MAX_FETCH_WORKERS)

        # Fresh per render: FontConfiguration registers @font-face rules on the document, so
        # sharing it across requests in a warm worker would leak fonts between documents.
        font_config = FontConfiguration()
        try:
            weasyprint.HTML(
                string=html,
                base_url=None,
                url_fetcher=active_fetcher,
            ).write_pdf(output_path, font_config=font_config)
        except SsrfError as exc:
            raise DomainError(str(exc)) from exc
        except Exception as exc:
            logger.exception("WeasyPrint failed to render the document")
            raise DomainError(
                "The document could not be rendered as a PDF. Check its HTML and try again."
            ) from exc
    finally:
        active_fetcher.close()

    path = Path(output_path)
    if not path.is_file() or path.stat().st_size == 0:
        raise DomainError("The document could not be rendered as a PDF.")
    with path.open("rb") as handle:
        if handle.read(5) != b"%PDF-":
            raise DomainError("The document could not be rendered as a PDF.")
