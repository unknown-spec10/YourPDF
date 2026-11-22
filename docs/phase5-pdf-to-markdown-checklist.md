# Phase 5 - PDF to Markdown (Native, PyMuPDF 1.27.2.3)

> **Historical.** PDF → Markdown shipped. The decisions recorded below now live in
> `docs/architecture.md` and the code; this file is kept as the planning record only — do not
> treat it as a spec to implement.

Status: **implementation checklist, no code changes yet.**
Companion to the corrected v2 spec and the Phase 4/5 addendum.

## 0. Locked decisions

| Decision | Value |
|---|---|
| PDF engine | `PyMuPDF==1.27.2.3` (already installed via `pdf2docx`) |
| PyMuPDF 2.1 upgrade | **Not required.** Do not add `pymupdf-layout`, `onnxruntime`, or a direct `pymupdf4llm` dependency for this feature |
| Execution | One `spawn`ed Python worker per request; no PyMuPDF calls in the request thread |
| Source-page cap | `MAX_SOURCE_PAGES=300`, HTTP `400` |
| Image cap | 200 **unique** images per request |
| Worker timeout | `HEAVY_TASK_TIMEOUT_SEC=60`, HTTP `504` on expiry |
| API shape | `multipart/form-data`; `pages`, `include_images`, `page_separators` |
| Output | JSON when `include_images=false`; ZIP when `true` |
| Page separator | Exactly `\n\n---\n\n`, between pages only |
| CJK fonts | Out of scope for this feature (Phase 4 font decision) |

**Non-goals for v1**

- No full layout analysis, no OCR, no `pymupdf4llm` import.
- No CJK/Indic-specific Markdown fidelity guarantees beyond the existing text layer.
- No header/footer deduplication, no footnotes, no columns beyond a best-effort 2-column split.
- No server-side preview of image-bearing Markdown unless the decision in §11 is accepted.

---

## 1. Module layout

```text
backend/app/
├── workers/
│   ├── __init__.py
│   ├── runner.py                    # generic spawn + timeout + result-file protocol
│   └── pdf_markdown_worker.py       # child entrypoint; imports the engine only here
├── tasks/pdf/
│   ├── markdown/
│   │   ├── __init__.py              # pdf_to_markdown_task, PdfToMarkdownResult
│   │   ├── task.py                  # parent orchestration; imports runner, not engine
│   │   ├── options.py               # options + dataclasses shared with worker
│   │   ├── model.py                 # Span/Line/Block/PageModel
│   │   ├── engine.py                # PyMuPDF extraction; child only
│   │   ├── order.py                 # reading-order / 2-column heuristic
│   │   ├── tables.py                # find_tables -> GFM
│   │   ├── emit.py                  # pure Markdown emitter + escaping
│   │   ├── images.py                # get_images/extract_image + ZIP
│   │   └── warnings.py              # warning constants/messages
│   └── __init__.py                  # re-export pdf_to_markdown_task
├── routers/pdf.py                   # POST /pdf-to-markdown
├── http_io.py                       # add .md media type
├── limits.py                        # validate_source_pages
├── config.py                        # max_source_pages, heavy_task_timeout_sec
└── validation.py                    # magic-byte helper (Phase 0.5)

frontend/src/
├── app/pdf-to-markdown/page.tsx
├── app/__tests__/pdf-to-markdown.test.tsx
├── components/markdown/MarkdownPreview.tsx
├── components/markdown/MarkdownPreview.test.tsx
├── app/tools/page.tsx               # add card
├── app/layout.tsx                   # TOOL_COUNT from lib/tools.ts
├── hooks/useFileJob.ts              # extend DirectResult
├── lib/limits.ts                    # mirror MAX_SOURCE_PAGES
└── lib/tools.ts                     # shared tool catalog; TOOL_COUNT derived
```

**Import rule:** `tasks/pdf/markdown/task.py` and `routers/pdf.py` must not import
`engine.py` or `pymupdf`. Only `workers/pdf_markdown_worker.py` and tests import the engine.
This keeps the parent’s PyMuPDF usage at the status quo (loaded via `pdf2docx`) and prevents
accidental thread-local use.

---

## 2. Contracts and dataclasses

### 2.1 Parent task result

`backend/app/tasks/pdf/markdown/__init__.py`

```python
@dataclass(frozen=True)
class PdfToMarkdownResult:
    data: bytes | str          # ZIP bytes, or Markdown text
    download_name: str
    content_type: Literal["application/json", "application/zip"]
    markdown: str | None
    page_count: int
    word_count: int
    scanned_pages: list[int]   # 0-based
    warnings: list[str]
    images_truncated: bool
```

- `page_count` = selected pages, not total document pages.
- `word_count` = tokens in emitted plain text, excluding Markdown syntax.
- `scanned_pages` are **0-based**; the UI adds 1 when displaying.
- `warnings` are stable codes (`SCANNED_PAGES`, `IMAGE_LIMIT`, `TABLE_PARSE_FAILED`,
  `NO_TEXT`), not free-form sentences. The router maps them to ASCII `X-Job-Notice` text.

### 2.2 Worker request

`request.json`:

```json
{
  "version": 1,
  "input_path": "/tmp/upload_<uuid>.pdf",
  "output_dir": "/tmp/pdfmd_<uuid>",
  "pages": "1-3, 5",
  "include_images": false,
  "page_separators": true,
  "max_pages": 300,
  "max_images": 200
}
```

- Absolute paths only.
- `pages` is the **raw form string** (`"all"` or `"1-3, 5"`). The worker parses it with
  `_parse_watermark_pages`; the parent does not import PyMuPDF or `pypdf` for page parsing.
- The worker also performs the encryption check and `MAX_SOURCE_PAGES` enforcement.
- No filenames, `UploadFile`, `File`, `Document`, or callables cross the boundary.

### 2.3 Worker result

`result.json`:

```json
{
  "version": 1,
  "ok": true,
  "markdown_path": "/tmp/pdfmd_<uuid>/output.md",
  "zip_path": null,
  "page_count": 3,
  "word_count": 842,
  "scanned_pages": [],
  "warnings": [],
  "images_truncated": false
}
```

Failure:

```json
{
  "version": 1,
  "ok": false,
  "error": {
    "kind": "encrypted",
    "message": "Unlock this PDF before processing."
  }
}
```

Error kinds: `encrypted`, `invalid`, `internal`.
The parent maps:

- `encrypted` → `DomainError` HTTP 422, `code="ENCRYPTED_PDF"`
- `invalid` → `InvalidRequest` HTTP 400
- `internal` → `RuntimeError` HTTP 500
- timeout → `DomainError` HTTP 504
- missing/partial result → HTTP 500 with a generic message

Never echo worker stderr or temp paths to the client.

---

## 3. Subprocess protocol

### 3.1 Generic runner

`backend/app/workers/runner.py`:

```python
def run_json_worker(
    module: str,
    request: dict,
    *,
    timeout_sec: float,
) -> dict:
    ...
```

Implementation rules:

- [ ] Create a temp dir under `ensure_tmp_dir()` with `tempfile.mkdtemp(prefix="pdfmd_")`.
- [ ] Write `request.json` atomically (`request.json.tmp` → `os.replace`).
- [ ] Spawn with `sys.executable -m <module> --request <path> --result <path>`.
- [ ] `cwd = BACKEND_ROOT` so `-m app...` resolves; set `PYTHONPATH=BACKEND_ROOT` as a fallback.
- [ ] `stdout` and `stderr` go to `worker.log`, not `PIPE`:
      PyMuPDF prints “Consider using the pymupdf_layout package…” to stdout.
- [ ] Start a new session/process group (`start_new_session=True` POSIX,
      `CREATE_NEW_PROCESS_GROUP` Windows).
- [ ] On `TimeoutExpired`: kill the whole tree, wait/reap, read the log tail, raise
      `HeavyTaskTimeout` (HTTP 504).
- [ ] On non-zero exit: read `result.json` if present; map `encrypted`/`invalid`;
      otherwise raise a generic internal error and log the log tail.
- [ ] On success: validate `version`, `ok`, and that every path is inside the temp dir
      (`Path.resolve().is_relative_to(tmpdir)`) before reading.
- [ ] Read the Markdown/ZIP bytes before the temp dir is removed.
- [ ] Always remove the temp dir in `finally`.

Reuse, don’t duplicate:

- [ ] Extract `_kill_tree()` and the process-group kwargs from
      `app/tasks/common.py:98-149` into a shared helper (e.g. `app/process.py`), or expose
      them from `app/tasks/common.py`.
- [ ] Keep `run_tool()` behaviour unchanged for Ghostscript/LibreOffice/OCR.

### 3.2 Worker entrypoint

`backend/app/workers/pdf_markdown_worker.py`:

- [ ] Parse `--request` / `--result` with `argparse`.
- [ ] Load `request.json`; validate `version == 1`.
- [ ] On POSIX only, set `resource.setrlimit(RLIMIT_AS, ...)` when
      `PDF_MARKDOWN_MEMORY_LIMIT_MB` is set; skip on `win32`.
- [ ] Redirect stdout/stderr to a log file (the parent already does this, but the worker
      must not write result data to stdout).
- [ ] Call `app.tasks.pdf.markdown.engine.convert(...)`.
- [ ] Write `output.md` and, when requested, `result.zip` containing `output.md` plus
      `images/`; write `result.json` atomically.
- [ ] Catch exceptions: write `{"ok": false, "error": {...}}`; exit `0` so the parent reads
      the structured error, unless the request itself is unreadable (exit `2`).
- [ ] Close the document in `finally`.
- [ ] No FastAPI imports.

### 3.3 Config

Add to `backend/app/config.py`:

```python
max_source_pages: int = Field(300, validation_alias="MAX_SOURCE_PAGES")
heavy_task_timeout_sec: int = Field(60, validation_alias="HEAVY_TASK_TIMEOUT_SEC")
```

- [ ] `0` disables each cap, matching the existing `MAX_*` convention.
- [ ] Add both to `web/Dockerfile` and `docs/deploy.md`.
- [ ] Mirror `MAX_SOURCE_PAGES` in `frontend/src/lib/limits.ts`.

---

## 4. Native conversion pipeline

### 4.1 Parent task

`tasks/pdf/markdown/task.py`:

- [ ] Inputs: resolved PDF path, raw `pages: str`, `include_images`, `page_separators`,
      `original_filename`.
- [ ] Pass the raw `pages` string through; do not parse it or open the PDF in the parent.
- [ ] Create a temp output dir under `ensure_tmp_dir()`.
- [ ] Build the request; call `run_json_worker("app.workers.pdf_markdown_worker", ...)`.
- [ ] Read `output.md` / `result.zip`; compute the download name:
      `<stem>.md` or `<stem>.zip` via `tasks.common.download_name`.
- [ ] Return `PdfToMarkdownResult`.
- [ ] Cleanup the upload and temp dir in `finally`.
- [ ] No PyMuPDF import.

### 4.2 Engine

`tasks/pdf/markdown/engine.py`:

1. [ ] `doc = pymupdf.open(input_path)`; if `doc.needs_pass`:
       try `doc.authenticate("")`; if it fails, raise `encrypted`.
2. [ ] Validate every page index against `doc.page_count`.
3. [ ] For each selected page:
       - [ ] `page.find_tables()` in `try/except`; record `table.bbox`.
       - [ ] `page.get_text("dict", sort=True)` in `try/except`; on failure, warn and
             continue with the next page.
       - [ ] Keep text blocks (`type == 0`); skip image blocks (`type == 1`); images are
             handled separately.
       - [ ] Build `PageModel` with text blocks, table bboxes, and table row data.
4. [ ] Compute the document median body font size:
       - [ ] Weight spans by `len(text)`.
       - [ ] Exclude spans inside table bboxes and spans under 4 pt.
       - [ ] Fallback to 12 pt if the document has no usable spans.
5. [ ] Detect per-page scanned status with a new public helper
       (see §7.1), not document-level `_pdf_text_layout()`.
6. [ ] Emit Markdown per §5.
7. [ ] If `include_images`, extract images per §5.7.
8. [ ] Join pages per §5.8.
9. [ ] Compute `word_count` from the plain text parts, not the Markdown syntax.
10. [ ] Write `output.md`; if `include_images`, create `result.zip` with `output.md` and
        `images/`.

### 4.3 Reading order (v1)

`tasks/pdf/markdown/order.py`:

- [ ] Accept `blocks` with bboxes and `page_width`.
- [ ] Detect a two-column layout only when:
      - no block crosses the page midline, and
      - there are blocks whose `x1 <= midline - tolerance` and blocks whose
        `x0 >= midline + tolerance`.
- [ ] If detected: sort left-column blocks by `(y0, x0)`, then right-column blocks.
- [ ] Otherwise: use `get_text("dict", sort=True)` order.
- [ ] Insert tables at their bbox position in the ordered stream.
- [ ] Do not attempt 3+ column detection in v1; document the limitation.
- [ ] Add a two-column fixture to the corpus.

### 4.4 Table bbox suppression

- [ ] For each text block, compute `intersection_area / block_area`.
- [ ] Skip the block when the ratio is `>= 0.60`.
- [ ] If `0.20 <= ratio < 0.60`, keep the block but log a warning; do not silently drop
      content.
- [ ] Assert in tests that table cell text appears exactly once.

---

## 5. Markdown emitter rules

`tasks/pdf/markdown/emit.py` must be pure (no PyMuPDF) so it can be unit-tested with
synthetic spans.

### 5.1 Text normalization

- [ ] Replace NBSP (`\u00a0`) with a normal space.
- [ ] Collapse runs of spaces/tabs; preserve intentional line breaks only through block
      boundaries.
- [ ] `strip()` each line; drop empty lines before emission.
- [ ] Use NFC Unicode normalization; do not apply NFKC (it changes ligatures/units).

### 5.2 Inline escaping

Escape in this order:

1. `\`
2. `` ` ``
3. `*`
4. `_`
5. `[` and `]`
6. `<` and `>`
7. `|` **only in table cells**

At the start of a paragraph/line, also escape accidental block markers:
`#`, `>`, `-`, `+`, and `\d+\.` patterns.

Do **not** escape `.` or `-` inside words. Do not escape text inside generated table
separators or Markdown syntax we generate.

### 5.3 Inline spans

- [ ] Merge adjacent spans with identical `bold`/`italic` flags.
- [ ] Bold = `flags & 16`; italic = `flags & 2`; both = `flags & 18`.
- [ ] Emit `**bold**`, `*italic*`, `***bold italic***`.
- [ ] Strip leading/trailing whitespace inside markers; move it outside.
- [ ] Do not emit empty markers or markers around whitespace-only spans.
- [ ] Do not use the monospaced flag for inline code in v1 (font heuristics are noisy);
      treat it as normal text.
- [ ] Escape text first, then wrap.

### 5.4 Headings

- [ ] One heading per text block; join its lines with spaces.
- [ ] Candidate if text length `<= 120`.
- [ ] Reject candidates ending in `.`, `,`, `;` (likely body text).
- [ ] Level by size vs median:
      - `size >= median * 1.80` → `#`
      - `size >= median * 1.45` → `##`
      - `size >= median * 1.25` → `###`
- [ ] Bold-only lines at normal size become paragraphs, not headings, unless the line is
      `<= 80` chars and the block contains no sentence punctuation.
- [ ] Never emit `####` or deeper in v1.
- [ ] Emit headings followed by one blank line.

### 5.5 Paragraphs

- [ ] One text block = one paragraph.
- [ ] Join lines with a single space.
- [ ] Dehyphenate only when a line ends with `-` and the next line starts with a lowercase
      ASCII letter; remove the hyphen.
- [ ] Preserve the block’s inline spans; do not merge separate blocks into one paragraph.
- [ ] Emit one blank line between paragraphs.

### 5.6 Lists

Detection is heuristic; keep it conservative.

- [ ] Marker regex:
      `^\s*([•◦▪●○*-]|\d+[.)]|[a-zA-Z][.)])\s+`
- [ ] Only treat a block as a list when its first line matches and the marker is followed
      by text.
- [ ] Normalize bullets to `- `; preserve numeric/alphabetic markers as written.
- [ ] Join continuation lines in the same block with a space.
- [ ] Indent by `2 * level` spaces, where level is inferred from `x0` relative to the
      block’s minimum `x0`; cap at 3 levels.
- [ ] Emit a blank line before and after a list group.
- [ ] Do not attempt nested-list reconstruction across separate blocks in v1.

### 5.7 Tables

Use `table.extract()`, **not** `table.to_markdown()`.

- [ ] Drop empty leading/trailing rows.
- [ ] Require at least 2 rows and 2 columns; otherwise fall back to text.
- [ ] Coerce `None` cells from `table.extract()` to `""` before escaping.
- [ ] Escape `|` → `\|`, `\` → `\\`, and newlines → `<br>`.
- [ ] Pad every row to the maximum column count.
- [ ] First row is the header; separator row uses `---`.
- [ ] Emit:

```markdown
| Name | Value |
| --- | --- |
| Alpha | 1 |
```

- [ ] One blank line before and after the table.
- [ ] If `find_tables()` fails or returns no table, keep the text blocks.

### 5.8 Images

- [ ] `page.get_images(full=True)`; dedupe by `xref`.
- [ ] Use `doc.extract_image(xref)`; handle `png`, `jpeg`, `jpx`, `jb2`.
- [ ] Convert unsupported formats/CMYK to PNG via `pymupdf.Pixmap`; preserve alpha via
      `smask`.
- [ ] Skip individual failures; add `IMAGE_PARSE_FAILED` warning.
- [ ] Cap at 200 unique images; set `images_truncated` and `IMAGE_LIMIT`.
- [ ] Write `images/p{page_1based}_{idx}.{ext}`.
- [ ] Emit `![Page {n} image {i}](./images/p{n}_{i}.{ext})` at the end of the page’s
      section in v1; document that placement is not bbox-accurate.
- [ ] Never write absolute paths into Markdown.

### 5.9 Page separators and final normalization

- [ ] Join selected pages with `\n\n---\n\n`.
- [ ] No separator before the first page or after the last page.
- [ ] Collapse 3+ newlines to 2.
- [ ] Ensure exactly one trailing newline.
- [ ] If the document has no text/tables/images, return `markdown = ""` and
      `NO_TEXT`/`SCANNED_PAGES` warnings.

### 5.10 Word count

- [ ] Count Unicode word tokens from the concatenated plain text before Markdown escape.
- [ ] Do not count table separators, image alt text, or Markdown markers.
- [ ] Use `re.findall(r"[\w'-]+", text, re.UNICODE)`; document the choice.

---

## 6. API contract

`POST /api/v1/pdf-to-markdown` (and `/api/...` via the existing dual mount).

### Inputs

- [ ] `file` — required PDF.
- [ ] `pages` — default `"all"`; reuse `_parse_watermark_pages`.
- [ ] `include_images` — default `false`.
- [ ] `page_separators` — default `true`.

### Validation order

1. [ ] file size (`413`)
2. [ ] extension (`.pdf`, existing 400 message)
3. [ ] magic bytes (`b"%PDF-"` within first 1024 bytes, 400)
4. [ ] worker: encryption (`422`, `code="ENCRYPTED_PDF"`), page parsing, and
       `MAX_SOURCE_PAGES` (`400`)

### Responses

- [ ] `include_images=false` → `application/json`:

```json
{
  "markdown": "...",
  "page_count": 3,
  "word_count": 842,
  "scanned_pages": [],
  "warnings": []
}
```

- [ ] `include_images=true` → `application/zip`, `Content-Disposition: attachment;
      filename="<stem>.zip"`; ZIP contains `output.md` and `images/`.
- [ ] Partial scan → add `X-Job-Notice` ASCII text and `scanned_pages` in JSON; for ZIP,
      the header is the only notice channel.
- [ ] All selected pages scanned → `200` JSON:

```json
{
  "markdown": "",
  "page_count": 1,
  "word_count": 0,
  "scanned_pages": [0],
  "warnings": ["SCANNED_PAGES"],
  "message": "No selectable text found. Run OCR PDF first."
}
```

  Do not return a ZIP when there is no text; the UI needs the banner.

### Router

- [ ] Add `pdf_to_markdown` to `routers/pdf.py`; no new router registration needed.
- [ ] `validate_total_size` is not needed (single file), but keep the per-file cap.
- [ ] `file_response` for `.zip`; `JSONResponse` for JSON; never build `Response(content=...)`.
- [ ] Add `.md` to `http_io.MEDIA_TYPES` for the client-side `.md` download (the endpoint
      itself returns JSON, not `.md`, but the UI creates a `.md` blob; adding the type
      keeps the media table honest and is required if a `.md` file response is added).
- [ ] `X-Job-Notice` values must be ASCII; do not put PDF text or PII in them.

---

## 7. Phase 0.5 dependencies

### 7.1 Per-page scan helper

Add to `tasks/pdf/text.py`:

```python
def page_is_scanned(page) -> bool:
    displayed, hidden = _page_text_flags(page)
    return not displayed and not hidden
```

- [ ] Export it from `tasks/pdf/__init__.py`.
- [ ] Use it for `scanned_pages`; keep `_pdf_text_layout()` for whole-document decisions.
- [ ] Add tests for digital, OCR-only, and image-only pages.

### 7.2 Limits

- [ ] `config.py`: `max_source_pages`, `heavy_task_timeout_sec`.
- [ ] `limits.py`: `validate_source_pages(page_count)` raising HTTP 400.
- [ ] Apply to `pdf-to-markdown`, `redact/detect`, `redact/apply`, `compare/text`.
- [ ] `frontend/src/lib/limits.ts`: mirror `MAX_SOURCE_PAGES`.
- [ ] `web/Dockerfile` + `docs/deploy.md`: env vars.

### 7.3 Validation

- [ ] `validate_pdf_magic(file)` reads first 1024 bytes and seeks back to 0.
- [ ] Apply after extension/size, before processing; audit existing fake-byte tests.
- [ ] Shared encrypted check: `doc.needs_pass` + `authenticate("")` or pypdf `decrypt("")`.

### 7.4 Media/type/frontend plumbing

- [ ] `.md` in `http_io.MEDIA_TYPES`.
- [ ] `DirectResult` in `useFileJob.ts`: `markdown`, `page_count`, `word_count`,
      `scanned_pages`, `warnings`, `message`.
- [ ] `useFileJob` already handles JSON and blob responses; no new hook.
- [ ] Add a two-file FormData builder only if Phase 3 is implemented; not needed here.
- [ ] `X-Changed-Percent` is Phase 3; not needed here.

### 7.5 Dependency pin

- [ ] Add `pymupdf==1.27.2.3` explicitly to `requirements.txt` (currently only transitive
      via `pdf2docx`).
- [ ] Keep `requirements.lock` and `requirements-image.lock` on `PyMuPDF==1.27.2.3`.
- [ ] Do **not** add `pymupdf4llm`, `pymupdf-layout`, or `onnxruntime`.

---

## 8. Frontend

### 8.1 Page

`frontend/src/app/pdf-to-markdown/page.tsx`:

- [ ] Client component using `ToolShell`.
- [ ] Settings: page range input, `Include images` toggle, `Page separators` toggle,
      primary `Convert to Markdown`.
- [ ] `submitJob('/api/pdf-to-markdown', buildSingleFileFormData(file, {pages,
      include_images, page_separators}))`.
- [ ] JSON result:
      - two tabs: **Rendered Preview** and **Raw Markdown**;
      - `Copy Markdown` via `navigator.clipboard.writeText`;
      - `Download .md` creates a Blob from `data.markdown` and downloads it client-side;
      - show `page_count` / `word_count`.
- [ ] ZIP result:
      - show the ZIP download CTA;
      - preview is unavailable unless the §11 decision is accepted;
      - show `useFileJob.notice` for partial scans.
- [ ] All-scanned JSON: render an inline banner with `Run OCR first`; on click
      `await stashFile('/ocr', file); router.push('/ocr')`.
- [ ] Handle `ENCRYPTED_PDF` / 413 / 400 via `useFileJob`; no new error parser.
- [ ] Do not render Markdown with `dangerouslySetInnerHTML` unless it is sanitized.

### 8.2 Markdown preview

`components/markdown/MarkdownPreview.tsx`:

- [ ] Add `marked` + `dompurify` (and the DOM types).
- [ ] `DOMPurify.sanitize(marked.parse(markdown), { USE_PROFILES: { html: true } })`.
- [ ] For v1, strip `img` tags with remote `src`; allow `data:` images only. PDF images are
      referenced as `./images/...` and are not available in the preview, so omit them.
- [ ] Strip raw HTML with a custom `marked` renderer (`html: () => ""`) and then
      `DOMPurify.sanitize(...)`; do not use the removed `mangle` / `headerIds` / `html`
      options. Test `<img onerror>` and `<script>` payloads.
- [ ] Render in a plain `<div className="prose ...">`, not an iframe; the content is
      sanitized and same-origin.
- [ ] Add a test that a malicious `<script>` and `onerror` attribute are removed.

### 8.3 Tools directory

- [ ] Add `PDF to Markdown` under the PDF tab with `tone: 'convert'`.
- [ ] Move the tool catalog to `lib/tools.ts` and derive `TOOL_COUNT`; do not hardcode
      “32 tools”. Use the actual count of tools present on `main` (28 after this feature).

---

## 9. Tests

### 9.1 Pure unit tests (no PyMuPDF)

`backend/tests/test_markdown_emit.py`:

- [ ] `escape_inline` handles `\`, backticks, `*`, `_`, `[ ]`, `< >`, leading `#`, `-`,
      `1.`.
- [ ] `escape_table_cell` escapes `|`, `\`, newlines.
- [ ] Inline merge emits `**bold**`, `*italic*`, `***both***`, no empty markers.
- [ ] Heading thresholds: sizes `22/17/14/12` against median `12` produce
      `#/##/###/paragraph`.
- [ ] Bold 12pt body is not a heading.
- [ ] Paragraph dehyphenation.
- [ ] List marker detection and indentation.
- [ ] `table_to_gfm` pads rows and escapes cells.
- [ ] Final normalization collapses 3+ newlines and adds one trailing newline.
- [ ] Word count ignores Markdown syntax.

`backend/tests/test_markdown_order.py`:

- [ ] One-column order is stable.
- [ ] Two-column blocks are left-then-right.
- [ ] A block crossing the midline disables column splitting.

### 9.2 Worker/runner tests

`backend/tests/test_worker_runner.py`:

- [ ] Timeout kills the process group and raises 504 (`HEAVY_TASK_TIMEOUT_SEC=0.1`).
- [ ] A worker that prints to stdout does not corrupt `result.json`.
- [ ] Non-zero exit with `ok:false`/`encrypted` maps to 422.
- [ ] Non-zero exit with no result maps to 500 and does not leak stderr.
- [ ] Path traversal in `markdown_path`/`zip_path` is rejected.
- [ ] Temp dir is removed on success and failure.

### 9.3 Fixture builders

Add `backend/tests/pdf_markdown_fixtures.py` with reportlab/pypdf builders. Avoid committed
binary fixtures; generate in `tmp_path`.

| Fixture | Build | Assert |
|---|---|---|
| `headings_body` | 12 pt body + 22 pt bold heading | `# Big Heading`, body text |
| `inline_styles` | normal + Helvetica-Bold + Oblique + BoldOblique spans | `**bold**`, `*italic*`, `***both***` |
| `lists` | bullets, `1.`, `a)`, indented bullet | `- `, `1. `, `a) `, 2-space nesting |
| `ruled_table` | reportlab `Table` with grid; cells `A\|B`, `Line1\nLine2` | GFM table, `A\\|B`, `Line1<br>Line2` |
| `borderless_table` | same data, no grid | no crash; document whether it becomes text or a table |
| `two_column` | text at `x=72` and `x=320` | left block before right block |
| `rotated_cropbox` | text, `set_cropbox((50,50,545,792))`, `set_rotation(90)` | text present; no off-page output |
| `scanned` | image-only page | JSON warning, `markdown == ""`, `scanned_pages == [0]` |
| `mixed` | page 1 text, page 2 image-only | text + `scanned_pages == [1]` |
| `images` | PNG with alpha, JPEG, CMYK TIFF | ZIP has `output.md`, `images/...`; relative links |
| `image_cap` | 250 tiny unique images | 200 images, `images_truncated`, `IMAGE_LIMIT` |
| `page_range` | 5 pages, `pages="1-3,5"` | 4 pages, 3 separators |
| `page_separators_off` | 2 pages, flag false | no `---` separator |
| `markdown_specials` | text `* _ # [ ] \| \`` | escaped, rendered HTML contains no tags |
| `encrypted` | pypdf encrypted with password | 422, `ENCRYPTED_PDF` |
| `bad_magic` | `.pdf` containing `not a pdf` | 400 |
| `source_budget` | monkeypatch `max_source_pages=2`, 3 pages | 400 |
| `malformed` | truncated PDF | 400/500, no path leak |
| `table_skip` | text inside table cells | cell text appears once |
| `dehyphenation` | `hyphen-` + `ation` lines | `hyphenation` |

### 9.4 API tests

`backend/tests/test_pdf_to_markdown_endpoint.py`:

- [ ] JSON response for `include_images=false`; keys and types.
- [ ] ZIP response for `include_images=true`; `Content-Disposition`; ZIP members.
- [ ] `pages` selection and page-count.
- [ ] `page_separators` on/off.
- [ ] `X-Job-Notice` partial scan; all-scanned JSON.
- [ ] 413, 400, 422, 504 paths.
- [ ] `.md` is not returned by the endpoint today; if a `.md` file response is added,
      assert `text/markdown`.

### 9.5 Architecture/smoke/corpus

- [ ] `test_architecture.py`: `.md` in `MEDIA_TYPES`; add a streaming-file case if a
      file response is added.
- [ ] `test_architecture.py`: no `pymupdf`/engine import in `routers/pdf.py` or
      `tasks/pdf/markdown/task.py`.
- [ ] `web/tests/smoke_endpoints.py`: add
      `Case("pdf/pdf-to-markdown", "/api/v1/pdf-to-markdown", pdf_file,
      {"include_images": "false"}, expect_type="application/json")`.
- [ ] `web/tests/corpus_check.py`: add PDF→Markdown; check non-empty Markdown for text
      PDFs, separator count, and ZIP members when images are enabled.
- [ ] `--fail-on-skip` container gate remains green.

### 9.6 Frontend tests

`frontend/src/app/__tests__/pdf-to-markdown.test.tsx`:

- [ ] Submits the expected FormData (`pages`, `include_images`, `page_separators`).
- [ ] Renders JSON preview/raw tabs; copy calls clipboard; `.md` download works.
- [ ] ZIP result shows the download CTA and notice.
- [ ] Scanned banner calls `stashFile('/ocr', file)` and navigates.
- [ ] `ENCRYPTED_PDF` and 413 messages surface.
- [ ] `MarkdownPreview` strips `<script>` and `onerror`.

---

## 10. Dependencies, Docker, docs

- [ ] `requirements.txt`: add `pymupdf==1.27.2.3` (direct).
- [ ] Regenerate `requirements.lock` (Windows) and `requirements-image.lock` (Linux base).
- [ ] No new Docker packages for Phase 5; Phase 4 adds Pango/Cairo/fonts.
- [ ] `docs/architecture.md`: add `markdown/` to the layout, note the worker, update the
      test count (155) and use the actual tool count (28 after this feature; dynamic in UI).
- [ ] `docs/deploy.md`: add `MAX_SOURCE_PAGES` and `HEAVY_TASK_TIMEOUT_SEC`.
- [ ] `frontend/package.json`: add `marked` + `dompurify`; update lockfile.
- [ ] No `pdfjs-dist` needed for this feature (Phase 1/Redact/Compare only).

---

## 11. Decisions (locked)

1. **Preview when `include_images=true`:** **Option A** — download-only ZIP state, plus
   `X-Job-Notice` when partially scanned. No `jszip`, no second request.
2. **`page_count`:** selected pages.
3. **`scanned_pages`:** 0-based internally; UI adds `+1`.
4. **Image placement:** end of each page's section for v1.
5. **Borderless tables:** ruled tables only; default `find_tables()`, no `strategy="text"`.
6. **Heading thresholds:** start with `1.8 / 1.45 / 1.25`; tune on the corpus.
7. **Remote images in preview:** strip them; allow `data:` only.
8. **`find_tables()` performance:** gate behind `if page.get_drawings():` so pure-text
   pages skip table detection.

---

## 12. Implementation order

1. [ ] Phase 0.5: `MAX_SOURCE_PAGES`, timeout config, magic/encryption helpers,
       per-page scan helper, `.md` media type, `DirectResult`.
2. [ ] Pure emitter + unit tests (`emit.py`, `tables.py`, `order.py`).
3. [ ] Engine extraction + fixture builders (headings, inline, lists, tables, columns,
       rotation, images).
4. [ ] Worker + runner + timeout/path-traversal/stdout tests.
5. [ ] Parent task + router + endpoint tests.
6. [ ] Frontend page + preview + tests.
7. [ ] Smoke/corpus/locks/docs.
8. [ ] Benchmark 300-page text and table-heavy PDFs; adjust caps/timeout.

---

## 13. Post-v1 heuristic fixes

1. **Compound hyphens at line breaks.** The line joiner now keeps a trailing hyphen
   attached to the next word: `S3 SSE-` + `KMS` → `S3 SSE-KMS`,
   `OpenAI-` + `compatible` → `OpenAI-compatible`. A genuinely split word that should
   lose its hyphen still needs a dictionary/character-level heuristic.
2. **Vector-drawn bullets.** When a list marker is a small filled circle/rectangle
   rather than text, the engine inspects `page.get_drawings()` for a shape immediately
   left of the first text line and emits `- `. This is intentionally conservative; a
   decorative square/icon in a chart can be a false positive.

## 14. Acceptance criteria

- [ ] Existing `155` backend tests pass; new tests pass.
- [ ] `npx tsc --noEmit`, `npm run lint`, `npm test` pass.
- [ ] `smoke_endpoints --fail-on-skip` passes in the container.
- [ ] `corpus_check` passes on text, scanned, table, image, and mixed documents.
- [ ] A 300-page text PDF completes within `HEAVY_TASK_TIMEOUT_SEC` (measure; adjust if not).
- [ ] 301 pages returns 400 with an actionable message.
- [ ] 200-image cap and `images_truncated` warning work.
- [ ] Redaction/Compare are not touched by this phase.
- [ ] No PyMuPDF execution in the request thread; every conversion runs in the worker.
- [ ] No worker stdout pollution in result parsing.
- [ ] No PDF text or PII appears in logs or `X-Job-Notice`.
- [ ] Markdown renders correctly in GFM for headings, bold/italic, lists, and tables.
