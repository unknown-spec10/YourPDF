/**
 * Client-side Markdown PDF preset CSS mirroring `backend/app/tasks/pdf/web_to_pdf/presets.py`.
 *
 * Kept in lockstep with the backend via `markdownPresets.test.ts` so the live preview matches
 * the WeasyPrint PDF export for `github`, `minimal`, and `academic` presets.
 */

export type MarkdownPreset = 'github' | 'minimal' | 'academic'

export const MARKDOWN_PRESET_LABELS: Record<MarkdownPreset, string> = {
  github: 'GitHub',
  minimal: 'Minimal',
  academic: 'Academic',
}

export const BASE_CSS = `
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
`

export const PRESET_CSS: Record<MarkdownPreset, string> = {
  minimal: `
body { font-size: 10.5pt; color: #111; }
h1, h2, h3 { font-weight: 600; }
a { color: #111; }
pre { background: #f7f7f7; border-color: #ddd; }
th { background: #f7f7f7; }
`,
  github: `
body { font-size: 10.5pt; }
h1, h2 { border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }
`,
  academic: `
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
`,
}

const PREVIEW_SHEET_CSS = `
html, body { background: #fff; }
h1:first-child, h2:first-child, h3:first-child, p:first-child { margin-top: 0; }
`

/**
 * Builds the stylesheet injected into the sandboxed live preview iframe.
 * `PRESET_CSS[preset]` is appended after `BASE_CSS` so preset typography, borders,
 * colors, and paragraph indentation override the base defaults.
 */
export function buildMarkdownPreviewCss(preset: MarkdownPreset): string {
  return `${BASE_CSS}\n${PREVIEW_SHEET_CSS}\n${PRESET_CSS[preset]}`
}
