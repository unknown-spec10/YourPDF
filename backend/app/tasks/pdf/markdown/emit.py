"""Pure Markdown emission. No PyMuPDF imports, so this module is cheap to unit-test."""

from __future__ import annotations

import re
import unicodedata

from app.tasks.pdf.markdown.model import Line, Span, TextBlock

BOLD_FLAG = 16
ITALIC_FLAG = 2

_INLINE_ESCAPE = re.compile(r"([\\`*_\[\]<>])")
_WHITESPACE = re.compile(r"\s+")
_LEADING_BLOCK = re.compile(r"^(#{1,6}\s|>\s|[-+]\s|\d+\.\s)")
# Symbol-font bullets often arrive as private-use glyphs (e.g. \uf0b7) or a
# standalone "o" from Wingdings-style fonts. Keep them all, and normalise to "-".
_BULLETS = "•◦▪●○\uf0a7\uf0a8\uf0b7\uf0d8"
_STANDALONE_BULLETS = set(_BULLETS) | {"o", "O", "?"}
_LIST_MARKER = re.compile(
    rf"^\s*([{re.escape(_BULLETS)}*+-]|\d+[.)]|[a-zA-Z][.)])\s+(.*)$",
    re.DOTALL,
)


def normalize_text(text: str) -> str:
    return _WHITESPACE.sub(" ", (text or "").replace("\u00a0", " ")).strip()


def _normalize_inline(text: str) -> str:
    """Collapse whitespace but keep one leading/trailing space for inline joining."""
    return _WHITESPACE.sub(" ", (text or "").replace("\u00a0", " "))


def escape_inline(text: str) -> str:
    """Escape inline Markdown without escaping ordinary punctuation."""
    escaped = _INLINE_ESCAPE.sub(r"\\\1", text)
    if _LEADING_BLOCK.match(escaped):
        escaped = "\\" + escaped
    return escaped


def span_bold(span: Span) -> bool:
    return bool(span.flags & BOLD_FLAG)


def span_italic(span: Span) -> bool:
    return bool(span.flags & ITALIC_FLAG)


_TRAILING_HYPHENS = "-‐‑–"


def _lines_join_without_space(previous: Line, current: Line) -> bool:
    """A compound hyphen at a line break stays attached to the next word.

    `S3 SSE-` / `KMS` becomes `S3 SSE-KMS`, not `S3 SSE- KMS`. Keeping the hyphen is
    deliberate: it preserves compounds like `OpenAI-compatible` and `dual-layer`.
    """
    prev_text = normalize_text(previous.text)
    curr_text = normalize_text(current.text)
    return bool(
        prev_text
        and curr_text
        and prev_text[-1] in _TRAILING_HYPHENS
        and curr_text[0].isalnum()
    )


def _line_runs(lines: list[Line]) -> list[Span]:
    runs: list[Span] = []
    for index, line in enumerate(lines):
        if index and not _lines_join_without_space(lines[index - 1], line):
            runs.append(Span(" ", 0.0, 0, "", (0.0, 0.0, 0.0, 0.0)))
        runs.extend(line.spans)
    return runs


def emit_inline(spans: list[Span]) -> str:
    """Merge adjacent styles and emit Markdown, keeping spaces outside markers."""
    merged: list[list] = []
    for span in spans:
        text = _normalize_inline(span.text)
        if not text:
            continue
        bold, italic = span_bold(span), span_italic(span)
        if not text.strip():
            # Whitespace-only spans are the separator between wrapped lines and
            # between spans. Keep one space on the previous run instead of making a
            # style-less run that would split a bold line into `**a** **b**`.
            if merged:
                merged[-1][0] += " "
            continue
        if merged and merged[-1][1] == bold and merged[-1][2] == italic:
            merged[-1][0] += text
        else:
            merged.append([text, bold, italic])

    out: list[str] = []
    pending_space = False
    for text, bold, italic in merged:
        core = _WHITESPACE.sub(" ", text).strip()
        if not core:
            pending_space = True
            continue
        leading = text[:1].isspace()
        trailing = text[-1:].isspace()
        if out and (pending_space or leading):
            out.append(" ")

        marker = "***" if bold and italic else "**" if bold else "*" if italic else ""
        escaped = escape_inline(core)
        out.append(f"{marker}{escaped}{marker}" if marker else escaped)
        pending_space = trailing

    return "".join(out).strip()


def text_block_plain(block: TextBlock) -> str:
    return normalize_text(" ".join(line.text for line in block.lines))


def heading_level(block: TextBlock, median_size: float) -> int | None:
    """Return 1/2/3 for a heading candidate, else None."""
    text = text_block_plain(block)
    if not text or len(text) > 120:
        return None
    if text.endswith((".", ",", ";")):
        return None

    sizes = [span.size for line in block.lines for span in line.spans if span.text.strip()]
    if not sizes or median_size <= 0:
        return None
    size = max(sizes)
    if size >= median_size * 1.80:
        return 1
    if size >= median_size * 1.45:
        return 2
    if size >= median_size * 1.25:
        return 3

    # A short bold-only line at body size is more likely a label than a heading.
    if len(text) <= 80 and not re.search(r"[.!?,;:]", text):
        bold_spans = [span for line in block.lines for span in line.spans if span.text.strip()]
        if bold_spans and all(span_bold(span) for span in bold_spans):
            return 3
    return None


def emit_heading(block: TextBlock, level: int) -> str:
    return f"{'#' * level} {escape_inline(text_block_plain(block))}"


def detect_list_marker(text: str) -> tuple[str, str] | None:
    match = _LIST_MARKER.match(normalize_text(text))
    if not match:
        return None
    marker, rest = match.group(1), match.group(2).strip()
    if not rest:
        return None
    if marker in set(_BULLETS) | {"*", "+"}:
        marker = "-"
    return marker, rest


def _strip_prefix(line: Line, count: int) -> list[Span]:
    """Remove the first ``count`` characters from a line's spans."""
    result: list[Span] = []
    remaining = count
    for span in line.spans:
        if remaining <= 0:
            result.append(span)
            continue
        text = span.text
        if len(text) <= remaining:
            remaining -= len(text)
            continue
        result.append(
            Span(
                text=text[remaining:],
                size=span.size,
                flags=span.flags,
                font=span.font,
                bbox=span.bbox,
            )
        )
        remaining = 0
    return result


def emit_list_item(block: TextBlock, level: int) -> str | None:
    first_text = normalize_text(block.lines[0].text)
    detected = detect_list_marker(first_text)
    if detected is None:
        return None
    marker, rest = detected
    prefix_len = max(0, len(first_text) - len(rest))

    spans: list[Span] = _strip_prefix(block.lines[0], prefix_len)
    for line in block.lines[1:]:
        spans.append(Span(" ", 0.0, 0, "", (0.0, 0.0, 0.0, 0.0)))
        spans.extend(line.spans)

    item = emit_inline(spans)
    if not item:
        return None
    return f"{'  ' * min(level, 3)}{marker} {item}"


def list_level(block: TextBlock, base_x0: float) -> int:
    return _indent_for_x0(block.bbox[0], base_x0)


def _indent_for_x0(x0: float, base_x0: float) -> int:
    return max(0, min(3, int(round((x0 - base_x0) / 18.0))))


def _bullet_only(line: Line) -> bool:
    return normalize_text(line.text) in _STANDALONE_BULLETS


def _split_bullet_block(block: TextBlock) -> tuple[list[Line], list[tuple[Line, list[Line]]]] | None:
    """Split a block containing standalone bullet-marker lines into list items."""
    prefix: list[Line] = []
    groups: list[list[Line]] = []
    current: list[Line] | None = None

    for line in block.lines:
        if _bullet_only(line):
            if current is not None:
                groups.append(current)
            current = [line]
        elif current is not None:
            current.append(line)
        else:
            prefix.append(line)
    if current is not None:
        groups.append(current)

    if not groups:
        return None
    return prefix, [(group[0], group[1:]) for group in groups]


def _line_size(line: Line) -> float:
    sizes = [span.size for span in line.spans if span.text.strip()]
    return max(sizes) if sizes else 0.0


def _line_all_bold(line: Line) -> bool:
    spans = [span for span in line.spans if span.text.strip()]
    return bool(spans) and all(span_bold(span) for span in spans)


def _looks_like_section_label(line: Line) -> bool:
    text = normalize_text(line.text)
    return (
        bool(text)
        and len(text) <= 60
        and not re.search(r"[.!?,;:]", text)
        and _line_all_bold(line)
    )


def _starts_new_segment(previous: Line, current: Line) -> bool:
    """Split a mixed PDF block at obvious font/style boundaries.

    A single `get_text("dict")` block often contains a contact line, a section label
    and the body paragraph. Treating that as one paragraph merges unlike text and
    makes heading detection impossible.
    """
    prev_text = normalize_text(previous.text)
    curr_text = normalize_text(current.text)
    if not prev_text or not curr_text:
        return bool(prev_text) != bool(curr_text)

    prev_size = _line_size(previous)
    curr_size = _line_size(current)
    if prev_size and curr_size and abs(prev_size - curr_size) >= 1.5:
        return True
    if _looks_like_section_label(previous) and not _line_all_bold(current):
        return True
    return False


def split_style_segments(block: TextBlock) -> list[TextBlock]:
    if len(block.lines) < 2:
        return [block]

    groups: list[list[Line]] = []
    current: list[Line] = [block.lines[0]]
    for line in block.lines[1:]:
        if _starts_new_segment(current[-1], line):
            groups.append(current)
            current = [line]
        else:
            current.append(line)
    groups.append(current)

    return [
        TextBlock(lines=group, bbox=group[0].bbox)
        for group in groups
        if group
    ]


def emit_bullet_block(block: TextBlock, median_size: float, base_x0: float) -> str | None:
    split = _split_bullet_block(block)
    if split is None:
        return None

    prefix, groups = split
    prefix_text = ""
    if prefix:
        prefix_block = TextBlock(lines=prefix, bbox=prefix[0].bbox)
        prefix_text = emit_text_block(prefix_block, median_size, base_x0)

    bullet_base = min((group[0].bbox[0] for group in groups), default=base_x0)
    items: list[str] = []
    tail_blocks: list[TextBlock] = []
    for marker_line, content_lines in groups:
        if not content_lines:
            continue
        segments = split_style_segments(
            TextBlock(lines=content_lines, bbox=content_lines[0].bbox)
        )
        if not segments:
            continue
        item = emit_inline(_line_runs(segments[0].lines))
        if item:
            level = _indent_for_x0(marker_line.bbox[0], bullet_base)
            items.append(f"{'  ' * level}- {item}")
        tail_blocks.extend(segments[1:])

    tails = [emit_text_block(tail, median_size, base_x0) for tail in tail_blocks]
    parts = [part for part in (prefix_text, "\n".join(items), "\n\n".join(t for t in tails if t)) if part]
    return "\n\n".join(parts) if parts else ""


def emit_text_block(block: TextBlock, median_size: float, base_x0: float) -> str:
    if block.vector_bullet:
        item = emit_inline(_line_runs(block.lines))
        if item:
            return f"- {item}"

    # A block can contain several lines that are just a bullet glyph, with the item
    # text on the following line(s). Handle that before heading detection: a short
    # block of bold bullet items would otherwise look like a heading candidate.
    bullet_text = emit_bullet_block(block, median_size, base_x0)
    if bullet_text is not None:
        return bullet_text

    segments = split_style_segments(block)
    if len(segments) > 1:
        parts = [
            emit_text_block(segment, median_size, base_x0)
            for segment in segments
        ]
        return "\n\n".join(part for part in parts if part)

    level = heading_level(block, median_size)
    if level is not None:
        return emit_heading(block, level)

    first = normalize_text(block.lines[0].text) if block.lines else ""
    if detect_list_marker(first):
        item = emit_list_item(block, list_level(block, base_x0))
        if item:
            return item

    return emit_inline(_line_runs(block.lines))


def join_pages(pages: list[str], separators: bool) -> str:
    pages = [page.strip() for page in pages if page.strip()]
    if not pages:
        return ""
    separator = "\n\n---\n\n" if separators else "\n\n"
    return separator.join(pages)


def normalize_markdown(markdown: str) -> str:
    if not markdown.strip():
        return ""
    return re.sub(r"\n{3,}", "\n\n", markdown).strip() + "\n"


def _is_word_start(ch: str) -> bool:
    return ch.isalnum() or unicodedata.category(ch).startswith("M")


def _is_word_join(ch: str) -> bool:
    """Characters that keep a token open without starting a new one."""
    return ch in "'-\u200c\u200d" or unicodedata.category(ch).startswith("M")


def word_count(parts: list[str]) -> int:
    """Count words without splitting Indic matras/conjuncts into extra tokens.

    ``\\w`` omits combining marks, so ``नमस्ते`` and ``বাংলা`` used to count as several
    words. A small state machine treats letters, digits and combining marks as one token
    and keeps internal apostrophes/hyphens attached.
    """
    text = " ".join(parts)
    count = 0
    in_word = False
    for ch in text:
        if _is_word_start(ch):
            if not in_word:
                count += 1
            in_word = True
        elif in_word and _is_word_join(ch):
            continue
        else:
            in_word = False
    return count
