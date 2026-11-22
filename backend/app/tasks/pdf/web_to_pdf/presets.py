"""CSS presets and page geometry for Markdown/HTML → PDF."""

from __future__ import annotations

from app.errors import InvalidRequest

PAGE_SIZES = {"a4": "A4", "letter": "Letter"}
ORIENTATIONS = {"portrait": "portrait", "landscape": "landscape"}
MARGINS = {
    "normal": "20mm",
    "narrow": "10mm",
    "none": "0mm",
    # The worker receives normalized values from the router; accept them again so the
    # validation is idempotent.
    "20mm": "20mm",
    "10mm": "10mm",
    "0mm": "0mm",
}
PRESETS = {"minimal", "github", "academic"}

BASE_CSS = """
*, *::before, *::after { box-sizing: border-box; }
html { font-size: 11pt; }
body {
  margin: 0;
  color: #1f2328;
  font-family: "Noto Sans", "Noto Sans Devanagari", "Noto Sans Bengali",
    "Lohit Devanagari", "Lohit Bengali", "DejaVu Sans", Arial, sans-serif;
  line-height: 1.5;
}
h1, h2, h3, h4, h5, h6 {
  line-height: 1.25;
  margin: 1.2em 0 0.5em;
  break-after: avoid;
}
h1 { font-size: 2em; }
h2 { font-size: 1.55em; }
h3 { font-size: 1.3em; }
h4 { font-size: 1.1em; }
p { margin: 0 0 0.75em; }
a { color: #0969da; text-decoration: underline; }
img { max-width: 100%; height: auto; }
pre, code { white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; }
pre {
  padding: 0.75em;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 4px;
}
code {
  font-family: "Noto Mono", "Noto Sans Devanagari", "Noto Sans Bengali",
    "Lohit Devanagari", "Lohit Bengali", "DejaVu Sans Mono", monospace;
  font-size: 0.9em;
}
table { table-layout: fixed; width: 100%; border-collapse: collapse; margin: 0.75em 0; }
th, td {
  border: 1px solid #d0d7de;
  padding: 0.35em 0.5em;
  vertical-align: top;
  overflow-wrap: anywhere;
}
th { background: #f6f8fa; text-align: left; }
blockquote {
  margin: 0.75em 0;
  padding-left: 0.8em;
  border-left: 3px solid #d0d7de;
  color: #57606a;
}
ul, ol { margin: 0.5em 0 0.75em; padding-left: 1.6em; }
li { margin: 0.15em 0; }
hr { border: 0; border-top: 1px solid #d0d7de; margin: 1.2em 0; }
.contains-task-list { padding-left: 1.2em; }
.task-list-item { list-style: none; }
.task-list-item-checkbox { margin-right: 0.4em; }
"""

PRESET_CSS = {
    "minimal": """
body { font-size: 10.5pt; color: #111; }
h1, h2, h3 { font-weight: 600; }
a { color: #111; }
pre { background: #f7f7f7; border-color: #ddd; }
th { background: #f7f7f7; }
""",
    "github": """
body { font-size: 10.5pt; }
h1, h2 { border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }
""",
    "academic": """
body {
  font-family: "Noto Serif", "Noto Serif Devanagari", "Noto Serif Bengali",
    "Lohit Devanagari", "Lohit Bengali", Georgia, "Times New Roman", serif;
  font-size: 11.5pt;
  line-height: 1.55;
  text-align: justify;
}
h1, h2, h3, h4 {
  font-family: "Noto Sans", "Noto Sans Devanagari", "Noto Sans Bengali",
    "Lohit Devanagari", "Lohit Bengali", "DejaVu Sans", Arial, sans-serif;
  text-align: left;
}
p { margin-bottom: 0.4em; text-indent: 1.5em; }
p:first-of-type, blockquote p, li p, td p, th p { text-indent: 0; }
blockquote { font-style: italic; }
""",
}


def _choice(value: str, allowed: dict[str, str], field: str, options: str) -> str:
    key = (value or "").strip().lower()
    if key not in allowed:
        raise InvalidRequest(f"{field} must be one of: {options}.")
    return allowed[key]


def page_size(value: str) -> str:
    return _choice(value, PAGE_SIZES, "page_size", "A4, Letter")


def orientation(value: str) -> str:
    return _choice(value, ORIENTATIONS, "orientation", "portrait, landscape")


def margin(value: str) -> str:
    return _choice(value, MARGINS, "margins", "normal, narrow, none")


def preset(value: str) -> str:
    key = (value or "").strip().lower()
    if key not in PRESETS:
        raise InvalidRequest("preset must be one of: minimal, github, academic.")
    return key


def page_rule(size: str, direction: str, margin_value: str) -> str:
    return (
        "@page { size: "
        f"{size} {direction}; margin: {margin_value}; "
        "}\n"
    )


def markdown_css(
    *,
    size: str,
    direction: str,
    margin_value: str,
    preset_name: str,
    user_css: str = "",
) -> str:
    """Preset + defensive rules + page geometry, with user CSS last.

    If the Markdown embeds raw HTML with its own ``@page`` rule, the caller passes that CSS
    in ``user_css`` and the default rule is omitted.
    """
    parts = [PRESET_CSS[preset_name], BASE_CSS]
    parts.append(page_rule(size, direction, margin_value))
    if user_css:
        parts.append(user_css)
    return "\n".join(parts)


def html_css(
    *,
    size: str,
    direction: str,
    margin_value: str,
    user_css: str = "",
) -> str:
    """Defensive rules + page geometry + the document's own CSS.

    The generated ``@page`` rule comes before ``user_css``: a document that declares its
    own ``@page`` rule overrides the requested geometry, as it should, while a document
    without one gets the requested page size and margins.
    """
    parts = [BASE_CSS, page_rule(size, direction, margin_value)]
    if user_css:
        parts.append(user_css)
    return "\n".join(parts)
