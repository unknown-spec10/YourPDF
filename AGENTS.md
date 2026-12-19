# AGENTS.md — YourPDF

Hosted web app: one container serves the Next.js static export and a FastAPI backend. Every
tool is one synchronous `POST` multipart → validate → process inline → stream bytes back.
No database, no queue, no result store, no bucket. Uploads live in `tmp/` for the duration of
the request and are deleted in a `finally` block.

The Windows desktop build (Tauri + frozen sidecar) has been **retired** — do not reintroduce
it, and do not add desktop-only branches, tokens or packaging.

## Entrypoints

| Path | What it is |
|---|---|
| `backend/app/main.py` | FastAPI app; routers mounted at **both** `/api` and `/api/v1` — keep both working |
| `backend/app/routers/` | `pdf.py`, `image.py`, `office.py`, `system.py` (health only) |
| `backend/app/tasks/` | All processing; `pdf/markdown`, `pdf/redact`, `pdf/compare`, `pdf/bookmarks` and `pdf/web_to_pdf` are worker-backed subpackages, and `pdf/workflow.py` spawns a worker for the whole chain. **No FastAPI imports** — they raise `DomainError` |
| `backend/app/limits.py` | Per-file, aggregate and render caps; raises `UploadTooLarge` / `RenderBudgetExceeded` |
| `backend/app/errors.py` | `DomainError` / `InvalidRequest`; `main.py` maps them to responses once |
| `backend/app/http_io.py` | `file_response()` + `MEDIA_TYPES` — the only way a router returns a file |
| `backend/app/storage.py` | `tmp_root()` / `ensure_tmp_dir()` — the single answer to where files live |
| `backend/app/validation.py` | `validate_pdf_upload()` / `validate_pdf_pair()` — the only upload gate; `test_architecture.py` fails if a PDF endpoint bypasses it |
| `backend/app/notices.py` | Every advisory code and its prose; routers emit `X-Job-Notice` **and** `X-Job-Code`. The UI branches on the code, never on the sentence |
| `backend/app/workers/protocol.py` | `serve(handler)` — the child-process protocol (argv, request, `version: 1` envelope, memory cap) shared by all workers |
| `backend/app/config.py` | Settings incl. `MAX_FILE_SIZE_MB`, `MAX_TOTAL_UPLOAD_MB`, `MAX_RENDER_PAGES`, `MAX_SOURCE_PAGES`, `HEAVY_TASK_TIMEOUT_SEC`, `WORKFLOW_TIMEOUT_SEC`, `MAX_CONCURRENT_HEAVY_JOBS`, `MAX_QUEUED_HEAVY_JOBS`, `API_QUEUE_TIMEOUT_SEC`, `MAX_CONCURRENT_LIGHT_JOBS`, `MAX_QUEUED_LIGHT_JOBS`, `API_LIGHT_QUEUE_TIMEOUT_SEC`, `LOG_FILE` |
| `web/serve.py` | Deployment entrypoint: static export at `/`, API at `/api*`, `$PORT` |
| `frontend/src/app/<tool>/page.tsx` | 44 client-component tool pages using `useFileJob` + `submitJob` |
| `frontend/src/components/tool/` | `ToolPageLayout` (frame + scrollport), `ToolShell` (file flow), `BatchWorkspace`/`BatchParts` (queue), `PreviewPane`, `ChainBar`, `AlertBanner` - new page code should compose these, not re-implement them |
| `frontend/src/components/pdf/` | `PdfFirstPage` (PDF.js page canvas, never an embedded document), `PdfPagePreview`, `PdfCanvasViewer` |
| `frontend/src/hooks/useBatchJob.ts` | per-file batch queue for 1-to-1 tools; client-side ZIP, isolation, cancel |

## Commands

**Backend** (from `backend/`, venv at repo-root `myenv`):
```powershell
..\myenv\Scripts\python.exe -m pip install -r requirements-dev.txt     # runtime + pytest + ruff + pre-commit
..\myenv\Scripts\python.exe -m pytest -q tests                          # full suite (real OCR/Office cases run when the tools are installed)
..\myenv\Scripts\python.exe -m pytest tests/test_service_limits.py -q   # limits only
```
**Python lint, format, and pre-commit** (from the repo root; matches CI):
```powershell
.\myenv\Scripts\ruff.exe check backend web
.\myenv\Scripts\ruff.exe format --check backend web
.\myenv\Scripts\pre-commit.exe install              # opt-in local hooks (CI is the gate)
.\myenv\Scripts\pre-commit.exe run --all-files
```
Pre-commit hooks are opt-in; if `npm` is not resolved in the hook environment on Windows, run with
`SKIP=frontend-eslint` (CI still enforces frontend lint).

OCR tests need Tesseract + ocrmypdf, `pdf2image` tests need Poppler, Office tests need
LibreOffice; they **skip** when missing, so a green run can hide them. Run the dev server with
`--reload` (command under *Whole app, one origin*); it watches `backend/` and `web/` and
restarts on `.py` edits.

`requirements.txt` is the **runtime** set (what the container installs);
`requirements-dev.txt` adds pytest, ruff, and pre-commit and is what CI and your venv use. Do not
put a test- or lint-only package in `requirements.txt` — it ships in the image.

**Frontend** (from `frontend/`, Node 24 + `npm@11.6.1` with `npm ci`):
```powershell
npm i -g npm@11.6.1
npm ci --no-audit --no-fund
npm run dev -- --webpack --port 3000 --hostname 127.0.0.1
npx tsc --noEmit ; npm run lint ; npm test
$env:NEXT_PUBLIC_API_URL='' ; npm run build
```
`--webpack` is required: Turbopack dev 404s every sub-route. Open `http://localhost:3000`
(the CORS allow-list only contains `localhost:3000`), not `127.0.0.1:3000`.
Pin `npm@11.6.1` before `npm ci` so local installs match CI and `web/Dockerfile` (npm 10
fails `npm ci` with `Missing: @emnapi/runtime`). Leave `NEXT_PUBLIC_API_URL` empty for
same-origin static builds served by `web.serve`.

**Whole app, one origin** (from the repo root):
```powershell
# dev: same app as production, reloads on backend/ and web/ .py edits
.\myenv\Scripts\python.exe -m uvicorn web.serve:build_app --factory --no-proxy-headers --host 0.0.0.0 --port 8080 --reload --reload-dir backend --reload-dir web

# closest to production: one entrypoint, no reloader
.\myenv\Scripts\python.exe -m web.serve          # http://127.0.0.1:8080
.\myenv\Scripts\python.exe -m web.tests.smoke_endpoints --base http://127.0.0.1:8080
```
`--reload-dir` keeps the watcher out of `myenv/` and `frontend/`. `web.serve` itself has no
`--reload` flag: reload mode runs the same `build_app` factory through uvicorn.

**Corpus check** (real documents, every tool, needs the app running):
```powershell
.\myenv\Scripts\python.exe -m web.tests.corpus_check --dir test-corpus --base http://127.0.0.1:8080
```
Drop PDFs (plus optional docx/pptx/images) into `test-corpus/`; it writes `report.md` there with
one row per file x tool and exits non-zero on a failure. Unlike `smoke_endpoints.py` it checks
*structure* — page counts preserved, protect/unlock round trip, merge doubling pages, split
returning the pages asked for — so silent corruption fails. An encrypted PDF pairs with a sibling
`<name>.pdf.password` file.

**Container** (from the repo root — the context is the whole repo, filtered by `.dockerignore`):
```powershell
docker build -f web/Dockerfile -t yourpdf-web:local .
docker run -d --name yourpdf -p 8090:8080 yourpdf-web:local
docker exec yourpdf python -m web.tests.smoke_endpoints --base http://127.0.0.1:8080 --fail-on-skip
```
`--fail-on-skip` is the deploy gate: a missing native tool must fail the build, not quietly
reduce coverage. `backend/requirements-image.lock` is the Linux-resolved set; regenerate it on
the same base image if a dependency changes.

## Limits (do not regress these)

- **30 MB total per request.** `validate_total_size` in `app/limits.py`, called by the eight
  endpoints that accept more than one file (merge, images-to-pdf, merge-docx, merge-pptx,
  sign, compare/text, compare/visual and workflow/run), plus a per-file check on every endpoint. The host
  rejects an HTTP/1.1 request above 32 MiB *before* the app runs, so this must stay a little
  under that.
- **100 pages/slides per rasterising job.** `validate_render_budget` is called in
  `pdf_to_images_task` (on the *selection*, not the document), and in `docx_to_images_task` /
  `pptx_to_images_task` after LibreOffice conversion — a DOCX has no page count before layout.
- **5 MB of editor text** for `markdown-to-pdf` / `html-to-pdf` (`_web_content` in
  `routers/pdf.py`, and again in the worker). Larger content answers **413**.
- The upload and render caps are `0`-disablable via env for local experiments; production sets
  30/100. The 5 MB text cap is fixed. Rationale and derived caps: `docs/architecture.md` §4-5.
- **Request-shaped work is capped too, not only uploaded bytes.** One page selection may name at
  most the source-page cap of pages; a merge plan gets 200 blocks / 3000 output pages; an Office
  archive may unpack to at most 200 MB per part / 400 MB total / 4096 parts; an SVG's intrinsic
  size is capped at 8000 px per side before resvg allocates anything (a viewBox counts as an
  intrinsic size). These live in `app/limits.py`; a ~200 KB request used to be able to pin the
  request thread for minutes or OOM the instance.
- Size failures answer **413**; invalid input answers **400**. `tests/test_architecture.py`
  enforces the call sites so a new multi-file endpoint cannot forget the aggregate check.

## Traps (each of these bit us)

- **Output filenames follow one convention: `<operation>_<input stem><ext>`.** All tasks call
  `app/tasks/common.py::output_filename`; page previews call the mirror in
  `frontend/src/lib/filenames.ts`. Do not reintroduce per-task suffix names or UUID fallbacks —
  a missing upload name must fall back to `document`.
- **Batch mode is client-side per-file, never one aggregate upload.** `useBatchJob` sends one
  existing endpoint request per file (max 20, 30 MB each) and `ToolShell` renders the queue when
  more than one file is dropped. Do not add a backend batch route or feed it through
  `validate_total_size`; `X-Batch-Job: true` is the only marker.
- **Unhandled 500s are persisted with their request id.** `app/logging_setup.py` adds a stdout
  handler and a 5 MiB rotating file (`LOG_FILE`, default `<tmp>/yourpdf.log`, 3 backups). Do
  not remove the file handler or rely on Cloud Run stdout alone for `X-Request-ID` lookups.
- **All file responses go through `app/http_io.file_response`.** It streams, deliberately: a
  length-delimited response is capped at 32 MiB by the host, and a rasterised ZIP is routinely
  larger than its upload. The image router once had its own copy of this helper and lost the
  streaming — that is exactly why the helper is shared and why
  `test_architecture.py::test_no_router_builds_a_length_delimited_response` exists.
- **Empty required form fields arrive as `422`, not the endpoint's own `400`.** The multipart
  parser drops empty values, so a `if not value: raise 400` branch is unreachable over HTTP.
- **LibreOffice needs a writable `HOME`/`APPDATA`.** Without one it exits `0xC0000409` and every
  Office conversion 500s while the pure-Python merges still pass.
- **ocrmypdf needs a writable `TMPDIR`.** It copies its input into a `mkdtemp` folder; a
  read-only temp dir turns every OCR into "The file couldn't be written".
- **`/tmp` is in-memory on Cloud Run and counts against the memory limit.** Uploads, outputs and
  the streamed body all live in RAM, so memory sizing is not just about LibreOffice.
- **Cloud Run runs ingress concurrency 8 only because `ApiConcurrencyMiddleware` gates `/api/` across two bounded FIFO lanes.** Static assets, Next.js RSC payloads, and `/health` stream concurrently on the asyncio event loop, while `POST /api/*` routes are classified via `API_ROUTE_LANES` into a **heavy** lane (`MAX_CONCURRENT_HEAVY_JOBS=1`, `MAX_QUEUED_HEAVY_JOBS=2`, `API_QUEUE_TIMEOUT_SEC=60`) for subprocess/worker jobs (and any unclassified route by default) and a **light** lane (`MAX_CONCURRENT_LIGHT_JOBS=2`, `MAX_QUEUED_LIGHT_JOBS=4`, `API_LIGHT_QUEUE_TIMEOUT_SEC=60`) for low-memory in-process PDF/image routes. Excess or timed-out requests fail fast per lane with `503` + `Retry-After: 5` (retried client-side in `submitJob`/batch). Slots release at `http.response.start` so slow download streams do not hold compute capacity, while pre-header execution stays shielded so client disconnects mid-processing cannot admit a second concurrent `soffice`/`ocrmypdf` subprocess. Ingress stays at 8 (not 32) so Cloud Run's utilization-based autoscaler still scales out; never raise `--concurrency` without keeping `ApiConcurrencyMiddleware` active — `tests/test_architecture.py` enforces this coupling and route registry coverage.
- **Overlay merges must target writer-attached pages.** pypdf 7 removed
  `PageObject.replace_contents()`, which `merge_page` on an unattached reader page used
  internally; `annotate.py` attaches via `writer.add_page(page)` first and merges onto that
  page. Don't reintroduce `merge_page` on reader pages. pypdf is capped `<8` for the same
  reason majors are audited deliberately (see `backend/requirements.txt`).
- **WeasyPrint needs a native Pango/Cairo stack, not just the Python wheel.** The image installs
  `libpango*`, `libgdk-pixbuf`, `shared-mime-info` and Noto fonts. On Windows, `render.py` looks
  for a GTK runtime via `WEASYPRINT_DLL_DIR` and falls back to Tesseract's bundled DLLs; without
  one the worker cannot start. Remote images are off unless requested and always go through the
  SSRF-safe fetcher.
- **OCR language is a closed registry, never a raw form value.** `app/tasks/pdf/ocr_languages.py`
  validates ≤3 `+`-joined codes from its ISO registry (deduped) and gates on the locally
  installed Tesseract packs, returning an actionable 400 before spawning `ocrmypdf`; the
  image installs a curated bundle of `tessdata_fast` packs via `TESSERACT_LANGS` in
  `web/Dockerfile` (build fails loudly if a package name is wrong). `GET /api/v1/ocr/languages`
  reports what this server actually has. Run ocrmypdf as `[sys.executable, "-m", "ocrmypdf"]` —
  the venv console script is not on PATH when the service is started through `python -m`.
- **OCR scan cleanup is a checkbox-controlled layer (`preprocess=true`), not a separate tool.**
  It runs in `app.workers.pdf_enhance_scan_worker` (OpenCV/PyMuPDF), then ocrmypdf. Workflow OCR
  must keep `--skip-text` because cleanup preserves digital pages; preprocessing also needs the
  120-second workflow deadline. If cleanup hits a cap/timeout, OCR falls back to the original and
  emits `CLEANUP_SKIPPED`; do not turn that optimization into a hard failure. Do not reintroduce
  a standalone enhance-scan endpoint or tool page.
- PDF→Word classifies the text layer and supports `ocr_mode` (`auto`, `always`, `off`), `language`,
  and `preprocess` scan cleanup with UI controls. `auto` OCRs full scans and mixed PDFs (`--skip-text`),
  `always` forces OCR on all pages (`--force-ocr`), and `off` skips OCR (preserving mixed-page images
  and 422 on unreadable scans), keeping the `CLEANUP_SKIPPED` fallback and `X-OCR-Applied` / `X-Job-Notice` headers.
- **Cancelling a job only aborts the browser's fetch.** The server keeps working; there is no
  cross-instance cancellation channel. Do not advertise server-side cancel without building it.
- **Do not cap worker address space.** `WORKER_MEMORY_LIMIT_MB` is unset by default, and that is
  deliberate: `RLIMIT_AS` counts reserved *virtual* memory, which Pango, OpenBLAS/NumPy and
  PyMuPDF reserve far in excess of what they use. A 1 GiB default killed exactly the tools that
  allocate most — WeasyPrint (Markdown/HTML→PDF), the compare pixel diff and workflows — inside
  the container, while every test passed on Windows because the limit is skipped there. The real
  guards are the process-group timeout and the instance's memory limit.

## Keeping it maintainable

Five read-only health subagents live in `.opencode/agents/` (versioned; the `.opencode/skills/` entries stay personal and git-ignored):
`health-architecture`, `health-frontend`, `health-backend`, `health-docs`, `health-tests`.
Run `/health-sweep` to launch all five in parallel and get one prioritized plan; each also runs
alone when you only touched one layer. They report, they do not edit — guards land before
refactors, and nothing is committed without review.

`backend/tests/test_architecture.py` is the machine version of the same rules: it fails on the
*shape* of the code (a PDF route bypassing `validate_pdf_upload`, a task importing FastAPI, a
router building a 500, a worker parent importing its engine). When you add an endpoint, a task
or a worker, expect one of these to fail until the shared seam is used.

## More context

- `docs/development-workflow.md` - **how we work**: spec verification, pre-coding edge cases, decision locks, implementation slices, verification ladder, manual review and commit discipline.
- `docs/architecture.md` - the service as built.
- `docs/deploy.md` - the runbook: live facts, manual + CI deploy, WIF setup, verification, rollback, traps.
- `docs/web-cloud-run.md` — design rationale: why the envelope is 30 MB, why responses stream, why ingress concurrency is 8 with a bounded in-process API concurrency gate of 1, and why h2c and a bucket were rejected. `docs/deploy.md` is how to deploy.
- `frontend/AGENTS.md` — this Next.js 16 differs from training data; consult
  `frontend/node_modules/next/dist/docs/` before writing Next code.
