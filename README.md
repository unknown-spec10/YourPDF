# YourPDF

YourPDF is an open-source PDF, image and Office toolkit that runs as a hosted web app:
**44 tools, no stored documents.** Every tool is one synchronous `POST` that
returns the processed bytes in the same response — the upload and any temporary output are
deleted in a `finally` block the moment the task returns. There is no database, no job queue,
no result store and no storage bucket.

> Earlier versions shipped as a Windows desktop app (Tauri + a local FastAPI sidecar). That
> build has been retired: this repository is the hosted service.

## Limits

| Limit | Value | Why |
|---|---|---|
| Total upload | **30 MB per request** (all files together) | The app refuses before the host's 32 MiB wall, with an explainable error |
| Text content | **5 MB per request** (Markdown/HTML editor text or a `.md`/`.html` upload) | The editor is a form field, not a file |
| Rendered output | **100 pages/slides per job** | Keeps a small PDF from producing a giant download |
| Source pages | **300 pages per document** | Also caps one page selection or merge plan |

Downloads are streamed (chunked), so a result can be much larger than its upload. The
engineering rationale and every derived cap live in
[`docs/architecture.md`](docs/architecture.md) §4-5; the platform trade-offs in
[`docs/web-cloud-run.md`](docs/web-cloud-run.md) §2.

## Privacy

Files are uploaded, processed in `tmp`, and deleted after the response is produced. Nothing is
retained: no account records, no history, no bucket, no analytics on file contents. Treat it as a
processor you hand a file to — don't upload what you cannot share.

## What it does

44 tool pages under `frontend/src/app/`. Each is a client component that POSTs to the API and
downloads the result as a blob.

### PDF tools (`backend/app/routers/pdf.py`)

- **Merge** — append whole files, or mix page ranges across files (`"1-3, 5"`, `"all"`, open-ended `"3-"`) via a JSON `plan` of `{file, pages}` blocks.
- **Custom Workflows** — save a recipe of up to five allowlisted steps (merge, compress, rotate, watermark, page numbers, OCR, unlock, protect) and run the chain in one request; recipes live in the browser and share links carry no passwords.
- **Split** — extract page ranges.
- **Compress** — Ghostscript size reduction (`quality`). If the result would be larger, the original bytes are returned with an `X-Job-Notice` explaining it.
- **PDF to Images** — PNG/JPG per page (`format`, `dpi`, `pages`); one selected page returns a direct image, otherwise a ZIP.
- **Images to PDF** — PNG/JPG to PDF via img2pdf.
- **Extract Text** - layout-preserving extraction with page ranges and inline OCR (`auto`/`always`/`off`, scan cleanup); JSON in the browser, or a `.txt` download when `export_txt=true`.
- **PDF to Markdown** — headings, lists, tables and optional images from the native text layer; scanned pages are reported so you can OCR first.
- **Compare PDF** — page-aligned word diff (text mode) or a 150 DPI pixel diff (visual mode) between two versions, with changed regions highlighted and a per-pair change count.
- **Markdown to PDF** — GFM Markdown with task lists, tables and three CSS presets, rendered by WeasyPrint.
- **HTML to PDF** — sanitized HTML/CSS with print page geometry; remote images are blocked unless explicitly enabled and are still SSRF-filtered.
- **PDF to Word / PDF to PowerPoint** � via `pdf2docx` (Word); both support page-range selection and inline OCR (`auto`/`always`/`off`). Scanned PDFs are deskewed/shadow-cleaned automatically before OCR in Auto mode, and editable PowerPoint keeps embedded graphics while OCR-adds text.
- **Word to PDF**, **PPT to PDF** — via LibreOffice.
- **Protect / Unlock** — password encrypt/decrypt, in memory.
- **Rotate** — any angle, `-360…360` excluding `0`; multiples of 90 use the fast `/Rotate` path.
- **Organize** — reorder/delete pages.
- **Edit Bookmarks** — inspect, create, rename, nest, reorder, and delete multi-level PDF bookmarks with a live page preview.
- **Watermark** — text overlay with colour, opacity, rotation, font size and per-page targeting.
- **Add Page Numbers** - stamp up to six header/footer zones with page, total, filename, date, file-counter, and zero-padded Bates tokens; batch mode stamps each PDF individually with optional continuous numbering across the queue.
- **OCR** — via ocrmypdf/Tesseract; English, Hindi, Bengali and English + Hindi/Bengali (`language`, default `eng`). Optional scan cleanup (`preprocess`) deskews, removes shadows, and preserves digital pages before recognition.
- **Sign** - draw, type or upload a signature; drag, resize, any-angle rotation, optional date line.
- **True Redact** - auto-detect PII (email, phone, card, SSN, Aadhaar, PAN, IP) or draw boxes, then apply irreversible redaction with metadata stripping.
- **PDF Info** - `{ num_pages }`, used by the merge/watermark pages.

### Image tools (`backend/app/routers/image.py`)

Compress, Resize, Crop, Convert (JPG/PNG/WEBP/BMP/TIFF), Rotate, Watermark.

### Office tools (`backend/app/routers/office.py`)

Merge Word, Word to Images, PPT to PDF, PPT to Images, Merge PPT.

## How it is built

```
Browser ── HTTPS ──► Cloud Run (one container, one origin)
                      ├─ static Next.js export at  /
                      └─ FastAPI at                /api + /api/v1
                           └─ shells out to  Ghostscript · Poppler · Tesseract · ocrmypdf · LibreOffice
```

- The export and the API share an origin, so there is no CORS preflight and no client token.
- Every tool is synchronous: `POST` multipart → validate → process inline → bytes.
- File responses are `StreamingResponse`s, so the host's 32 MiB length-delimited response cap
  never applies, and downloads start as soon as the task returns.
- Downloads are named `<operation>_<input stem><ext>` (for example `merged_report.pdf`,
  `compressed_scan.pdf`); a missing input name falls back to `document`, never a UUID.
- One-to-one tools support client-side batch mode: up to 20 files, 30 MB each, with per-file
  error isolation and a ZIP download. No backend batch endpoint exists.
- Limits live in `backend/app/config.py` / `validation.py`; there is no adapter layer.

## Repository layout

```
YourPDF/
├── backend/
│   ├── app/
│   │   ├── main.py            # FastAPI app: routers at /api + /api/v1, /health
│   │   ├── config.py          # settings incl. MAX_TOTAL_UPLOAD_MB, MAX_RENDER_PAGES
│   │   ├── validation.py      # size caps, extension allowlists, render budget
│   │   ├── uploads.py         # tmp-dir persistence helpers
│   │   ├── pdf_security.py    # protect/unlock (pypdf, in-memory)
│   │   ├── routers/           # pdf.py, image.py, office.py, system.py
│   │   └── tasks/             # per-tool packages (pdf/markdown, pdf/redact, pdf/compare, pdf/web_to_pdf, pdf/workflow), no FastAPI imports
│   └── tests/                 # pytest suite
├── frontend/                  # Next.js 16 App Router, static export
│   └── src/
│       ├── app/               # 44 tool pages + tools index + how-it-works
│       └── lib/api.ts         # submitJob (direct POST → Response), FormData builders
├── web/                       # deployment layer
│   ├── serve.py               # entrypoint: static export + API on one origin, $PORT
│   ├── fixtures/              # shared smoke-test fixtures
│   └── tests/smoke_endpoints.py  # live smoke suite: every endpoint, plus extra cases
├── site/                      # static marketing page published to GitHub Pages (pages.yml)
└── docs/                      # architecture.md, deploy.md (runbook), web-cloud-run.md, development-workflow.md, ui-notes.md
```

## Request flow

```
1. Tool page builds FormData (buildSingleFileFormData / buildMultiFileFormData)
2. useFileJob calls submitJob('/api/<endpoint>', formData)
   → resolveApiPath() rewrites to /api/v1/<endpoint>
3. Router validates (per-file cap, aggregate cap, extension, render budget),
   saves to tmp, runs the sync task inline
4. Task returns bytes; router returns a streamed response with
   Content-Disposition: attachment (extract-text without export returns JSON)
5. Frontend branches on content-type: JSON → render; bytes → blob URL → download
6. finally: cleanup_paths() deletes the upload and temp output
```

## Running it locally

```bash
# API + built frontend, one origin (closest to production)
.\myenv\Scripts\python.exe -m web.serve        # http://127.0.0.1:8080

# Or the usual two-process dev loop (backend restarts on .py edits)
cd backend && ..\myenv\Scripts\python.exe -m uvicorn app.main:app --port 8000 --reload
cd frontend && npm run dev -- --webpack        # http://localhost:3000
```

`--webpack` is required for the dev server to serve sub-routes in this Next.js version. The
backend's default CORS allow-list contains `http://localhost:3000`, so use `localhost`, not
`127.0.0.1`, in the browser during development.

Native tools are needed on the host for the features that shell out: Ghostscript, Poppler,
Tesseract, `ocrmypdf` and LibreOffice. LibreOffice needs a writable `HOME`/`APPDATA` and
ocrmypdf a writable `TMPDIR`; both are set in the container.

## Tests

```bash
cd backend && ..\myenv\Scripts\python.exe -m pytest -q
cd frontend && npx tsc --noEmit && npm run lint && npm test

# Against a running server (every endpoint, twice-built PDF fixture):
.\myenv\Scripts\python.exe -m web.tests.smoke_endpoints --base http://127.0.0.1:8080
```

The smoke suite reports missing native tools as SKIP rather than FAIL, so a green run means
the transport and the app agree — not that this machine has LibreOffice.

## Deployment

One container serves the export and the API; it is built from `web/Dockerfile` (Node stage builds
the export in-image, Python stage carries Ghostscript, Poppler, Tesseract, LibreOffice and
ocrmypdf) and deployed by `.github/workflows/deploy-web.yml`.

```bash
docker build -f web/Dockerfile -t yourpdf-web:local .
docker run -d -p 8080:8080 yourpdf-web:local
docker exec <container> python -m web.tests.smoke_endpoints --base http://127.0.0.1:8080 --fail-on-skip
```

The workflow builds, pushes to Docker Hub, runs that same suite **inside the image** and
refuses to deploy if any case is skipped — a missing LibreOffice Impress module or tessdata pack
fails there instead of on the first user's `.pptx`. Cloud Run runs it with concurrency **1**,
2 vCPU / 4 GiB, a 900 s timeout (the app's own subprocess limit is 600 s), `MAX_TOTAL_UPLOAD_MB=30`
and `MAX_RENDER_PAGES=100`, behind **Identity-Aware Proxy** with anonymous access disabled.

Sizing rationale, the 32 MiB/h2c analysis and the IAM shape are in
[`docs/web-cloud-run.md`](docs/web-cloud-run.md); the code as built is in
[`docs/architecture.md`](docs/architecture.md).

## Development workflow

See [`docs/development-workflow.md`](docs/development-workflow.md) for the spec → verification →
decision-lock → implementation → test ladder → manual review → commit loop used on this project.

## License

YourPDF is MIT (see `LICENSE`). The service runs Ghostscript (AGPL-3.0), Poppler (GPL-2.0),
LibreOffice (MPL-2.0) and Tesseract (Apache-2.0) as separate programs inside the container;
they are installed from the distribution's packages rather than vendored into this repository.

## Fonts

Typed signatures use three bundled open-source fonts in `frontend/public/fonts/`: Caveat and
Great Vibes under the SIL Open Font License 1.1, and Homemade Apple under the Apache License 2.0.
