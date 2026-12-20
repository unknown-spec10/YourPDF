# YourPDF — Architecture (as built)

A hosted web app: one container serves the Next.js static export and a FastAPI backend from a
single origin. Every tool is one synchronous `POST` multipart that validates, processes inline
and streams the result back. There is no database, no job queue, no result store and no object
storage; an upload lives in `tmp/` only for the duration of its request.

> The Windows desktop build (Tauri shell + frozen FastAPI sidecar on loopback) has been
> retired. `docs/web-cloud-run.md` keeps the deployment reasoning that still governs the service.

## 1. Stack

| Layer | Choice |
|---|---|
| Frontend | Next.js 16 App Router, TypeScript, Tailwind, Framer Motion, react-dropzone, Zustand; static export (`output: "export"`, `trailingSlash: true`, `images.unoptimized`) |
| Backend | Python 3.12, FastAPI + Uvicorn, pypdf (pikepdf only through ocrmypdf), Pillow, NumPy, img2pdf, pdf2image, pdf2docx, reportlab, python-docx, python-pptx, ocrmypdf, WeasyPrint/nh3 |
| Fonts | `fonts-noto-core` (includes Noto Sans/Serif Devanagari and Bengali) + `fonts-noto-mono`; CSS fallbacks name the script fonts explicitly |
| Native tools | Ghostscript, Poppler, Tesseract (English/Hindi/Bengali), ocrmypdf, LibreOffice - installed in the image, resolved from `PATH` |
| Job model | None - synchronous request/response, no Celery, no Redis, no polling |
| Storage | Process-local `tmp/`, wiped per request; no database, no bucket |
| Hosting | One Cloud Run service behind IAP (`docs/web-cloud-run.md`) |

The Hindi and Bengali Tesseract packs add about 2 MB installed, so Indic support stays well
inside the image budget without extra font packages.

## 2. Topology

```
Browser ── HTTPS ──► Cloud Run (one container, one origin)
                      ├─ StaticFiles(frontend/out, html=True)  → /            (Next.js export)
                      └─ FastAPI app (backend/app)             → /api, /api/v1, /health
                            └─ shells out to gs · pdftoppm · tesseract · ocrmypdf · soffice
```

Single origin is deliberate: no CORS preflight, no per-launch token, no second service to keep
in sync. `web/serve.py` imports `app.main:app` unchanged and adds the static mount plus the RSC
prefetch rewrite the Next.js 16 export needs.

The static layer also owns two policies:

- **Cache-Control** (`StaticCacheHeadersMiddleware`): route documents and RSC payloads
  (`/x/`, `*.html`, `*.txt`) are `no-cache`, `/_next/static/` is immutable for a year, other
  assets are public for an hour, 404s are `no-store`, and `/api*` is untouched. Without it
  Starlette sends no policy and a browser may keep rendering a stale tab after a rebuild.
- **JSON fallback** (`_api_fallback`): the static mount at `/` matches every path, so an
  unmatched `/api*` request would otherwise get the export's HTML 404. It answers JSON `405`
  with `Allow` when the path exists for another method, else JSON `404`.

## 3. Request flow

```
1. Tool page builds FormData (buildSingleFileFormData / buildMultiFileFormData)
2. useFileJob → submitJob('/api/<endpoint>', formData) → /api/v1/<endpoint>
3. Router validates: per-file cap, aggregate cap, extension allowlist, render budget
4. save_upload_file() writes upload_<uuid>.<ext> under tmp/
5. Task runs inline and returns (bytes, download_name)
6. Router returns a StreamingResponse with Content-Disposition: attachment
   (extract-text without export returns JSON; both accept page ranges and inline OCR)
7. finally: cleanup_paths(upload, output) — deleted on success and on failure
```

No `202 {job_id}`, no `GET /status/{id}`, no `GET /download/{filename}`, no expiry worker.

Every download is named `<operation>_<input stem><extension>` by
`app/tasks/common.py::output_filename`: `merged_quarterly.pdf`, `compressed_scan.pdf`,
`images_photo-set.zip`. The frontend preview uses the same rule from `lib/filenames.ts`, and a
missing upload name falls back to a deterministic `document` stem — never a UUID. The smoke
suite rejects a file response whose name lacks a known operation prefix or contains a UUID.

## 4. Upload and response size

The host caps an HTTP/1.1 request at 32 MiB and a **non-chunked** response at 32 MiB. Both
constrain the design:

- **Uploads:** 30 MB total per request (`validate_total_size`, applied to the eight multi-file
  endpoints) plus the existing 30 MB per-file check. That leaves ~2 MiB of headroom for
  multipart framing under the platform ceiling.
- **Text content:** Markdown/HTML input is capped at 5 MB in the router and again in the
  worker, because the editor text is a form field rather than a file upload.
- **Remote images** (opt-in, SSRF-filtered): only ports 80/443 on public addresses, 3 redirects
  re-validated at every hop, 5 MB per asset and 20 assets per document.
- **Responses:** every file response is a `StreamingResponse` (chunked, no `Content-Length`),
  which the response cap does not apply to. This is what allows a 30 MB PDF to produce a
  300 MB ZIP of page images. The body is still built in memory by the task, so the practical
  ceiling is instance memory and the browser's blob buffer — which is why the render budget
  exists.

Content is validated as well as size: `validate_image_content` actually decodes an upload and
caps each side at 8000 px (above the working size it reads the header only, so a 12 000 px
compress input is decoded once, by the task that downscales it), `validate_office_content`
requires the DOCX/PPTX package markers and refuses an archive whose declared contents exceed
the unpack budgets (a 30 MB zip can expand ~1000:1), and `require_pypdf_unlocked` refuses
encrypted or unreadable input before a pypdf-based task touches it. All three raise
`InvalidRequest`, so malformed input answers 400/422 with actionable detail instead of a
generic 500. An SVG's intrinsic size (declared size or viewBox) is capped before resvg
allocates anything. Image geometry and watermark opacity are bounded at the same gate. Editor
text additionally rejects a single line over 100,000 characters before the 60 s worker deadline.

`protect` encrypts with AES-256 explicitly - pypdf's default is RC4-128, which PDF 2.0 removed
and commodity tooling cracks quickly. `unlock`'s password is optional: restriction-only files
(an owner password but no open password) open without one, since an empty multipart field is
unrepresentable.

**Compression has two modes.** `quality` keeps the original Ghostscript presets
(low/medium/high). `target_kb` searches a short resolution ladder (150 → 45 DPI) with
Ghostscript and stops at the first output at or below the target, refining by at most two
attempts. Every attempt re-reads the original upload, never the previous output, so JPEG
artifacts cannot compound. The search is bounded to ~35 s and returns the smallest attempt with
`X-Target-Reached: false` plus the `TARGET_NOT_REACHED` notice when the PDF has a physical floor
(for example a text-only file). The response also carries `X-Original-Bytes`,
`X-Compressed-Bytes`, `X-Target-Bytes` and `X-Compression-Strategy`.

## 5. Render budget

`validate_render_budget` (default 100 pages/slides per job, `MAX_RENDER_PAGES`) is enforced at
every place that renders or runs inline OCR, each at the earliest point the count is knowable:

| Tool | When |
|---|---|
| `pdf-to-images` | after parsing the page spec, on the **selection** - rendering 2 of 500 pages is fine |
| `pptx-to-images` | after LibreOffice conversion, counted from the converted PDF |
| `docx-to-images` | after LibreOffice conversion - a DOCX has no page count before layout |
| `extract-text` inline OCR | on the selected pages before scan cleanup/OCR; skipped when OCR is off |
| `pdf-to-docx` / `pdf-to-xlsx` / `pdf-to-pptx` inline OCR | on the selected pages/slides before scan cleanup/OCR; skipped when OCR is off |

`pdf-to-images` renders the selection in contiguous runs of at most 10 pages and writes each
page into the output as it arrives, so rendering peak memory is one chunk rather than every
page at 300 DPI (a single A4 page is ~26 MB in RGB). The finished archive is then read once to
stream it, so the output itself still lives in memory - the render budget sizes that.

The rejected job still deletes its upload (`cleanup_paths` runs in `finally`), so a 400 leaves
no debris.

Standalone `POST /ocr` is intentionally capped by `MAX_SOURCE_PAGES` (default 300) rather than
the 100-page render budget. Text-only jobs use a separate `MAX_SOURCE_PAGES` cap (default 300). It is enforced inside the
worker for PDF→Markdown, redaction and comparison, after the document is opened and its real
page count is known. Comparison renders only one page pair per visual request, so that endpoint
checks page bounds instead of a document-wide budget. The same number caps one page selection
(`1,` repeated 100,000 times used to ask for a 100,000-page output from a 2 KB upload) and a
merge plan (200 blocks / 3000 output pages).

PDF→Markdown uses pure geometry over the PyMuPDF text dict. `margins.py` detects running
headers/footers across the selected pages (top/bottom 10% bands, normalised page numbers,
alternating odd/even heads, table-excluded lines) and drops them at line level. `order.py`
treats full-width text, tables and placed images as horizontal barriers and emits left column
then right column inside each band; it falls back to top-to-bottom when the two-column evidence
is weak. Both modules are dependency-free and unit-tested with synthetic geometry plus a real
PyMuPDF fixture.

### OCR scan cleanup

`POST /ocr` accepts an optional `preprocess=true` (plus `mode`, `deskew`, `remove_shadows`,
`only_scanned_pages` and `dpi`; defaults are `ocr_clean`, true, true, true and 300). When set,
the upload first goes through `app.workers.pdf_enhance_scan_worker`: scanned pages are deskewed,
illumination-normalized and denoised, while pages with a text layer (and vector-only/blank
pages) are copied through unchanged. The cleaned PDF is then handed to ocrmypdf with `--skip-text --output-type pdf
--optimize 0`, so preserved digital pages do not raise `PriorOcrFoundError` and the cleaned
rasters are not JPEG-recompressed before recognition. The response carries
`X-Enhance-Mode`, `X-Pages-Processed`, `X-Pages-Skipped-Digital` and `X-Max-Deskew-Deg`.
The worker caps a job at 40 cleaned pages, 16 MP per rendered page and a 45-second cooperative
budget under the 60-second hard deadline. OCR keeps this behind an explicit checkbox; PDF→Word
runs it automatically for the full-scan branch. In both paths a cap, timeout or cleanup failure
falls back to the original PDF and emits `CLEANUP_SKIPPED`, so the optimization never turns a
valid OCR job into a hard failure. Digital, OCR-layer and mixed PDFs keep their existing paths.

### Custom workflows

`POST /workflow/run` takes one upload set plus a JSON `steps` array and runs up to five
allowlisted steps (`merge`, `compress`, `rotate`, `watermark`, `page_numbers`, `ocr`, `unlock`,
`protect`) in order. `merge` may only be first and `protect` only last. The router validates the
recipe, per-file and aggregate sizes; the chain itself runs in `app.workers.workflow_worker`
under `WORKFLOW_TIMEOUT_SEC`, so one slow step consumes the whole chain's budget and the runner
answers **504**. An OCR step with `preprocess: true` raises that chain deadline to 120 seconds,
because it is a cleanup pass plus recognition. Intermediate PDFs stay in the worker's temp root and are deleted with it; only
the final PDF crosses the wire. Recipes and share links are a browser concern (`localStorage`
and `#r=<base64url>`), and passwords are stripped from both.

### Client-side batch mode

One-to-one tools can process up to **20 files** without a backend batch endpoint. `ToolShell`
owns a `useBatchJob` queue: each file is its own existing single-file `POST`, two workers run by
default (three for rotate/protect/watermark), and a failure marks only that row. That
keeps every request under the 30 MB envelope and avoids the 32 MiB aggregate cap; requests carry
`X-Batch-Job: true` for future rate limiting. Successful results stay as Blobs in the browser and
`Download All (.zip)` bundles them with `fflate`, deduplicating names. A one-file drop keeps the
normal single-file shell, including preview, handoff and chaining. Interactive/multi-input tools
(merge, split, redact, compare, images-to-pdf) and the editor-based Markdown/HTML tools do not
opt in, because their existing multi-file/editor semantics are the point of those pages.

## 6. Auth, trust, state

| Concern | Behaviour |
|---|---|
| Access | **Identity-Aware Proxy** in front of the service: Google sign-in at the edge, no auth code in the app |
| Trust inside | The container trusts its caller because IAP is the only ingress; no token middleware, no API key by default (`API_KEY` exists for a locked-down alternative) |
| CORS | Irrelevant in the deployed shape (one origin); `CORS_ORIGINS` still supports a split static/API deployment |
| State | Stateless per request; any instance can serve any request; no affinity needed |
| Cleanup | `cleanup_paths()` in a `finally` block; the entrypoint also prunes `upload_*`/`output_*` debris at startup |
| Logs | stdout plus a 5 MiB rotating file (`LOG_FILE`, default `<tmp>/yourpdf.log`); a 500's `X-Request-ID` maps to a persisted traceback |
| Unlock limiter | `/unlock` (and unlock workflow steps) decrypts with a user password, so it is also a cracking oracle: 20 **failed** attempts per 60 s per client (`rate_limit.py`), keyed on the rightmost `X-Forwarded-For` entry (the leftmost are spoofable). Failed attempts remain in the 60 s sliding window until they expire naturally so a decoy unlock cannot reset the counter. In-process, so each Cloud Run instance has its own window |
| Headers | Every response carries CSP (`frame-ancestors 'none'`, `object-src 'none'`, `connect-src 'self' blob:` - PDF.js fetches its blob URL), `X-Content-Type-Options: nosniff`, a referrer policy and `X-Frame-Options: DENY`. `'unsafe-inline'` for script/style is known debt (the static export boots from inline scripts) |

## 7. Concurrency and sizing

The heavy document work is CPU- and memory-bound and shells out to single-threaded tools, so Cloud
Run runs with **ingress concurrency 8** (letting static assets, Next.js RSC payloads, and `/health`
stream concurrently on the asyncio event loop) paired with `ApiConcurrencyMiddleware` splitting
`POST /api/*` routes across two bounded FIFO lanes: **heavy** (1 active, 2 queued, 60 s timeout)
for subprocess/worker jobs and any unclassified path, and **light** (2 active, 4 queued, 60 s
timeout) for low-memory in-process PDF/image routes — each failing fast with `503` +
`Retry-After: 5` on overflow or timeout. Slots release at `http.response.start` so slow downloads
do not hold compute capacity, while pre-header work stays shielded so disconnects cannot overlap
two `soffice`/`ocrmypdf` subprocesses. `tmp/` is an in-memory filesystem there and counts against
the memory limit, so the upload, the output and the streamed body are all RAM. Sizing table and
cost sketch: `docs/web-cloud-run.md` §4.

## 8. Layout

```
backend/app/
├── main.py            # wiring: 4 routers × (/api, /api/v1), /health, domain-error handler
├── config.py          # CORS, API key, upload/render caps, MAX_CONCURRENT_API_JOBS / queue limits
├── errors.py          # DomainError / InvalidRequest → responses, mapped once in main.py
├── logging_setup.py   # stdout + 5 MiB rotating file (LOG_FILE); X-Request-ID lookups
├── middleware.py      # request id + access log; security headers; bounded /api/ concurrency gate
├── rate_limit.py      # failed-unlock limiter (per client, per process)
├── svg_size.py        # SVG intrinsic size (width/height/viewBox), shared by gate and task
├── pdf_signatures.py  # digital-signature detection for the invalidation notice
├── process.py         # subprocess runner: timeout, kill-tree, env
├── limits.py          # per-file, aggregate, render budget; raises UploadTooLarge / RenderBudgetExceeded
├── http_io.py         # file_response() (streamed) + MEDIA_TYPES — routers never build responses
├── storage.py         # tmp_root() / ensure_tmp_dir() — one answer to where files live
├── notices.py         # advisory codes + prose; X-Job-Notice and X-Job-Code
├── validation.py      # validate_pdf_upload / validate_pdf_pair — the only upload gate
├── uploads.py         # persist uploads into the tmp dir
├── pdf_security.py    # protect/unlock, in-memory
├── routers/           # pdf.py, image.py, office.py, system.py — thin: parse → limits → task → file_response
├── tasks/             # image_tasks.py, office_tasks.py, common.py — no FastAPI imports
│   ├── pdf/           # the synchronous PDF tasks (merge, split, compress, OCR, text, …)
│   ├── pdf/encrypted.py # EncryptedPdf + open_unlocked — one password signal for every engine
│   ├── pdf/textlayer.py # page_text_flags / page_is_scanned; imports nothing from app.tasks
│   ├── pdf/markdown/  # native PDF→Markdown converter (PyMuPDF 1.27; no pymupdf4llm)
│   ├── pdf/redact/    # PII detection + irreversible redaction (worker-only PyMuPDF)
│   ├── pdf/compare/   # page alignment + word diff; 150 DPI pixel diff (worker-only PyMuPDF/NumPy)
│   ├── pdf/bookmarks/ # outline inspection, heading detection and TOC writing (worker-only PyMuPDF)
│   ├── pdf/web_to_pdf/ # Markdown/HTML → PDF; nh3 sanitizer, presets, SSRF-safe fetcher (worker-only WeasyPrint)
│   ├── pdf/enhance_scan/ # OCR scan cleanup: pure options, parent task and worker-only OpenCV engine
│   ├── pdf/workflow_spec.py # allowlist, ordering and per-step options for custom workflows
│   ├── pdf/workflow.py # parent: spawns the worker, names the result (no task imports)
│   └── pdf/workflow_engine.py # child: the chain engine, the only module importing the other tasks
└── workers/           # protocol.py (shared child contract) + seventeen entrypoints + timeout/result runner

frontend/src/
├── app/               # 44 tool pages + tools index + how-it-works (all client components)
├── components/tool/   # ToolPageLayout (frame + scrollport), ToolShell, BatchWorkspace, BatchParts,
│                      # PreviewPane, ZoomDialog, ToolHeader, ChainBar, AlertBanner — compose these
├── components/pdf/    # PdfFirstPage (PDF.js page canvas, no embedded viewer), PdfPagePreview,
│                      # PdfCanvasViewer, usePdfDocument
├── hooks/useFileJob.ts# POST → branch on content-type → blob URL or JSON
├── hooks/useObjectUrlMap.ts # keyed blob URLs for list previews, revoked on key removal
├── hooks/useBatchJob.ts# per-file queue, worker pool, cancel, client-side ZIP
├── lib/tools.ts       # tool catalog; TOOL_COUNT derived from the arrays
└── lib/api.ts         # API_URL (same origin), resolveApiPath, submitJob, FormData builders

web/
├── serve.py           # entrypoint: static mount + API + $PORT
└── tests/smoke_endpoints.py  # live 69-case suite
```

The HTTP/processing seam is deliberate: a task fails only by raising a `DomainError`, `main.py`
maps those to status codes once, and the render budget can therefore be enforced *inside* a task
— after a DOCX has actually been paginated. `tests/test_architecture.py` holds the line: no
`Response(content=…)` in routers, no `fastapi` import in tasks (recursively, including every
worker-backed subpackage), an aggregate cap on every multi-file endpoint, the PDF upload gate on
every PDF endpoint, and the media table covering every extension a task can emit.

Advisories take the same shape. A task returns a **notice code** (`app/notices.py`), the router
sends `X-Job-Notice` (prose) plus `X-Job-Code` (stable), and the UI branches on the code — so
rewording "this PDF is already optimized" cannot change which result card the user sees.

## 9. Tests

- `backend/tests` - the pytest suite (current count in `AGENTS.md`): endpoint roundtrips,
  validation, limits (`test_service_limits.py`),
  signing geometry, merge plans, layout extraction, comparison alignment/word diff/pixel diff,
  Markdown/HTML sanitization and SSRF policy, custom-workflow step rules and encryption
  handling, versioned/legacy path parity, plus
  `test_architecture.py` guards on the module seams described above.
- `web/tests/smoke_endpoints.py` — every endpoint against a running server; native-tool cases
  SKIP when the binary is absent.
- `test_qa_sweep_2026_12.py` - one guard per finding of the 2026-12 sweep (each was red
  before its fix); `test_rate_limit.py`, `test_svg_size.py`, `test_office_routes.py` and
  `test_markdown_*_gaps.py` cover the second pass; `test_markdown_margins.py` and
  `test_markdown_order.py` the extraction heuristics.
- `frontend` - `tsc --noEmit`, ESLint, Vitest (incl. `limits.test.ts`, `api-routes.test.ts`
  and `form-fields.test.ts`, which check the frontend's mirror of the backend contract).

A green suite is not a green app when the change concerns headers, the static export or preview
delivery: a correct CSP header can still break a runtime fetch (it did - `connect-src` without
`blob:` broke every PDF preview while all tests passed). Drive the built app in a browser for
those changes; the 2026-12 evidence is in `dogfood-output/adversarial-2026-12-07/regression-check.md`.

## 10. Retired with the desktop build

Local/offline processing and its "files never leave the machine" promise, the NSIS installer and
updater, the per-launch loopback token, the frozen PyInstaller sidecar, the Windows-only Word
COM fallback, and the CDP-driven smoke suite. None of them are missed by the service; the
privacy statement changed from "nothing is uploaded" to "uploaded, processed, deleted".
