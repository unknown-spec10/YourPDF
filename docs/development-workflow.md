# Development workflow — spec to ship

How we work on YourPDF: a **planning agent** writes a proposal, an **implementation agent**
checks it against the real codebase, decisions are locked, implementation happens in small
slices, and every phase ends with layered verification plus a manual check on real files.

The important rule: **a spec is a proposal, not the source of truth.** The codebase, the
installed libraries, and the running app decide what is actually true.

---

## 1. The loop at a glance

```text
Spec / idea
   ↓
Read the ground truth (AGENTS.md, architecture, routers, deps, locks, frontend patterns)
   ↓
Verification report: what fits, what conflicts, what is missing, what to probe
   ↓
Pre-coding review: blockers + edge cases + decisions needed
   ↓
Decisions locked by the human/planning agent
   ↓
Implementation in slices (foundations → pure logic → worker → API → UI → integration)
   ↓
Verification ladder (unit → full suite → build → smoke → browser → manual files)
   ↓
Docs / counts / lockfiles / generated assets
   ↓
Manual sign-off
   ↓
Commit (one coherent milestone per commit)
```

---

## 2. Read the ground truth first

Before assessing a spec, read the files that constrain it:

- `AGENTS.md` — the operational rules and known traps.
- `docs/architecture.md` — the service as built.
- `backend/app/config.py` — current limits and env names.
- `backend/app/limits.py` — what is enforced, where, and with which status.
- `backend/app/errors.py` + `main.py` — the error contract.
- `backend/app/http_io.py` — how files are returned.
- The relevant router(s) and task package.
- `frontend/src/lib/api.ts`, `useFileJob`, `ToolShell`, `lib/tools.ts`, `handoff.ts`.
- `backend/requirements-image.lock`, `frontend/package.json` / lockfile.
- `web/Dockerfile`, `docs/deploy.md` when the change affects deployment.
- Tests that enforce architecture or contracts (`test_architecture.py`,
  `test_service_limits.py`, `web/tests/smoke_endpoints.py`).

Do not assume a library API from memory. If the spec depends on an exact method or
version, inspect the installed package, read its type definitions, or run a tiny probe.

Examples of probes that caught real mistakes:

- PyMuPDF rotation/cropbox redaction coordinates.
- PyMuPDF `to_markdown` return shape and `page_chunks` semantics.
- PDF.js `TextLayer` / `page.render` signatures and worker file path.
- Whether `.mjs` is served as `text/javascript`.
- Whether `find_tables()` writes to stdout.

---

## 3. Write a verification report

The report should separate four things:

1. **Already exists** — do not rebuild it. Reuse `ToolShell`, `file_response`,
   `validate_pdf_magic`, `validate_source_pages`, `page_is_scanned`, `handoff`,
   the tool catalog, etc.
2. **Blocking conflicts** — things that cannot work as written (limits, host caps,
   error contract, dependency/version assumptions, incorrect coordinate math).
3. **Codebase-specific edge cases** — integration points that a generic spec would miss:
   - worker/thread safety,
   - parent/child import boundaries,
   - response size caps,
   - lockfile and Docker ordering,
   - static export and asset copying,
   - test architecture guards,
   - IndexedDB schema migration,
   - browser vs. jsdom behavior.
4. **Decisions needed** — only the choices that affect API shape, security, or scope.

A good report is concrete: file paths, current values, observed behaviour, and exact
consequences. Avoid “it depends” without saying what it depends on.

---

## 4. Lock decisions before coding

Do not start implementation while the contract is still moving. Record decisions in the
spec/checklist, for example:

- limits and status codes,
- error body shape,
- response schema (e.g. `rects` + `bbox`),
- timeout and partial-result behaviour,
- sanitize scope,
- dependency versions,
- what is intentionally out of scope for v1.

If a decision changes an existing contract, say exactly which tests/pages/docs must change.

---

## 5. Implement in slices

Preferred order:

1. **Foundations** — config, limits, validation, shared helpers, typed contracts.
2. **Pure logic** — regex/parsing/emitters with no framework or PDF dependency; easy tests.
3. **Worker/engine** — the heavy library in a child process when it is not thread-safe.
4. **Parent task + router** — no heavy library import here; map domain errors once.
5. **Frontend** — shared components first, then the page.
6. **Integration** — smoke/corpus/browser checks.
7. **Docs and counts** — update them in the same phase.

Keep the seam explicit:

- routers validate and return responses,
- tasks orchestrate and may not import FastAPI,
- workers own PyMuPDF/other non-thread-safe heavy libraries,
- `file_response` is the only file response path.

---

## 6. Verification ladder

Run the cheapest checks first, then broaden. A phase is not done because one test passes.

### Backend

From the repo root (matches CI):

```powershell
.\myenv\Scripts\ruff.exe check backend web
.\myenv\Scripts\ruff.exe format --check backend web
.\myenv\Scripts\pre-commit.exe install              # opt-in local hooks (CI is the gate)
.\myenv\Scripts\pre-commit.exe run --all-files
```

Pre-commit hooks are opt-in; if `npm` does not resolve in the hook environment (e.g. on Windows), set `SKIP=frontend-eslint` and rely on `npm run lint` / CI.

Unit and contract tests:

```powershell
cd backend
..\myenv\Scripts\python.exe -m pytest -q tests
```

For a focused change:

```powershell
..\myenv\Scripts\python.exe -m pytest tests/test_pdf_redact.py -q
```

Add tests for:

- pure logic (mapping, regex, Markdown, table escaping),
- worker success/timeout/error mapping,
- endpoint success and every 4xx/5xx path,
- real-library geometry/rotation/encryption/widgets,
- architecture guards (no FastAPI in tasks, no PyMuPDF in parent redaction modules,
  aggregate limits, streaming responses).

### Frontend

```powershell
cd frontend
npx tsc --noEmit
npm run lint
npm test -- --run
```

For a static build:

```powershell
$env:NEXT_PUBLIC_API_URL=''
npm run build
```

The empty API URL is important for `web.serve`: `.env.local` may point at
`http://localhost:8000`, while `web.serve` serves the UI **and** API on `:8080`. A build
made with the wrong value produces “Could not reach the server” in the browser.

### Whole app

```powershell
# from the repo root, after the same-origin build
$env:PORT='8080'
.\myenv\Scripts\python.exe -m web.serve
```

Wait for `/health`, then run the smoke suite. Do not start smoke before the server is
actually listening; the first requests can fail with transport errors and look like
regressions.

```powershell
.\myenv\Scripts\python.exe -m web.tests.smoke_endpoints --base http://127.0.0.1:8080
```

With real documents:

```powershell
.\myenv\Scripts\python.exe -m web.tests.corpus_check --dir test-corpus --base http://127.0.0.1:8080
```

### Interactive UI

For PDF.js/canvas/selection/upload flows, unit tests are not enough. Use a real browser
check (or hand the app to the user) and verify:

- the document loads,
- pages render (count canvases/text spans),
- upload/drop works,
- draw/select modes behave,
- detected overlays appear,
- apply produces a download,
- no console/page errors.

A headless Chrome/Puppeteer check is acceptable for automated evidence; the dependency
does not need to be committed if it is only a verification tool.

---

## 7. Debug loop

When a user reports a failure:

1. **Read the server log** before guessing. Look for the exact request, status and time.
2. Reproduce with the smallest possible file or a synthetic benchmark.
3. Measure the expensive step; do not “fix” a timeout by only increasing the timeout.
4. Fix the root cause, then re-run the full ladder.
5. Restart the app with the final build and verify `/health`.
6. Add a regression test that would have failed before the fix.

Examples from this project:

- A 504 on detect-PII came from `rawdict` on every page. Fix: plain-text prefilter,
  `dict` fallback for dense pages, candidate caps, and a partial-result time budget.
- “Could not reach the server” came from a static build baked with
  `NEXT_PUBLIC_API_URL=http://localhost:8000` while `web.serve` ran on `:8080`.
- Docker `npm ci` runs `postinstall` before the full frontend is copied, so any
  script used by `postinstall` must be copied first.

---

## 8. Manual review and bug intake

The human/planning agent tests real documents and reports concrete symptoms. Treat those
reports as primary evidence:

- read the actual PDF layout when text alignment is wrong,
- distinguish a text bullet from a vector circle,
- distinguish a compound hyphen from a split word,
- check the browser at the URL the user is using.

When a reported issue is a v1 limitation, record it explicitly; do not silently ignore it.
When it is a bug, fix it, add a regression test, and rerun the ladder.

---

## 9. Docs, counts, locks, generated assets

In the same phase:

- update `AGENTS.md` if commands/architecture/traps changed,
- update `docs/architecture.md` for module layout and how coverage is organised,
- update `README.md` for tool counts/behaviour,
- update `docs/deploy.md` and `web/Dockerfile` for env changes,
- put a **runtime** dependency in `backend/requirements.txt` and a **test-only** one in
  `backend/requirements-dev.txt`; regenerate `backend/requirements-image.lock` (Linux base)
  when Python deps change,
- update `frontend/package.json` / `package-lock.json` when frontend deps change,
- keep generated assets (e.g. `public/pdf.worker.min.mjs`) out of git if a build script
  creates them, but make sure the Docker/`npm ci` path creates them,
- update smoke/corpus cases so the deploy gate covers the new endpoint.

Counts must be real: run the suite and quote what it printed. The count has one owner
(`AGENTS.md`); other docs should describe what is covered rather than restate a number that
changes with every feature.

---

## 10. Commit discipline

Commit only after manual sign-off unless the user explicitly asks for an intermediate
commit.

- One coherent milestone per commit.
- Do not mix unrelated cleanup with a feature.
- Include tests and docs with the feature.
- Do not commit generated caches, `out/`, `node_modules`, or copied worker assets.
- After committing, confirm the working tree is clean except intentional generated files.

Suggested message shape:

```text
feat(redact): true redaction with PDF.js review UI

- worker-only PyMuPDF PII detection and redaction
- page.rect coordinate mapping + widget/scrub handling
- PDF.js viewer, overlays, PII review, handoff TTL
- backend and frontend suites green (quote the counts you actually saw), smoke suite green
```

---

## 11. Definition of done

A phase is done when all of these are true:

- [ ] Decisions are recorded and the implementation matches them.
- [ ] Backend full suite passes.
- [ ] Frontend `tsc`, lint, tests and static build pass.
- [ ] The app runs from the final build and `/health` is green.
- [ ] Smoke suite has 0 failures (expected local skips are stated).
- [ ] Corpus check passes when real documents are available.
- [ ] Interactive features were checked in a real browser or by the user.
- [ ] New 4xx/5xx paths have tests.
- [ ] Architecture guards still hold.
- [ ] Limits, statuses and error bodies match the locked contract.
- [ ] Docs, counts, env examples and lockfiles are in sync.
- [ ] No secrets, raw PII, or extracted document text are logged.
- [ ] The working tree contains only intended changes.

---

## 12. Spec review checklist

Use this for every new spec:

- [ ] Dependencies exist at the proposed version; locks and Docker agree.
- [ ] Host caps and existing service limits are respected.
- [ ] Error status/body is consistent with `DomainError` / `detail` / `code`.
- [ ] Upload validation order is size → extension → magic → worker checks.
- [ ] Heavy/non-thread-safe library work is in a worker, not the request thread.
- [ ] Parent modules do not import the engine; import guards exist.
- [ ] Response can exceed 32 MiB? File responses stream; JSON needs caps/pagination.
- [ ] Worker timeout fits the expected worst case; partial-result behaviour is defined.
- [ ] Coordinates account for rotation/CropBox and match the frontend viewport.
- [ ] User data (PII) is masked in responses and absent from logs.
- [ ] Frontend dependencies/build assets work with `output: "export"`.
- [ ] jsdom tests mock canvas/worker APIs rather than rendering real PDFs.
- [ ] Docker `npm ci` ordering and postinstall scripts are safe.
- [ ] Smoke/corpus/architecture tests and docs are part of the plan.
- [ ] Out-of-scope items are explicitly recorded.

---

## 13. Why this works

- We discover incompatibilities **before** writing code.
- We keep the API contract stable and accepted by the existing frontend.
- We reuse the seams the app already has instead of creating parallel ones.
- We test at the layer where the failure can actually occur.
- We look at real logs and real documents, not just unit-test shapes.
- We leave the codebase and its documentation in a state the next agent can trust.
