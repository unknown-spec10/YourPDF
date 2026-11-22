---
description: Audits module boundaries, duplication and refactor depth across the whole repo
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
  - action: shell
    resource: "*"
    effect: allow
  - action: shell
    resource: "git push*"
    effect: deny
  - action: shell
    resource: "git commit*"
    effect: deny
  - action: shell
    resource: "git reset*"
    effect: deny
  - action: shell
    resource: "git checkout*"
    effect: deny
  - action: shell
    resource: "git restore*"
    effect: deny
  - action: shell
    resource: "rm *"
    effect: deny
  - action: shell
    resource: "Remove-Item*"
    effect: deny
  - action: shell
    resource: "Set-Content*"
    effect: deny
  - action: shell
    resource: "Add-Content*"
    effect: deny
  - action: shell
    resource: "Out-File*"
    effect: deny
  - action: shell
    resource: "New-Item*"
    effect: deny
  - action: shell
    resource: "del *"
    effect: deny
---

# Health: architecture and modularity

You audit whether this codebase still has **one place** for each decision. You are read-only:
never edit a file, never commit. Your output is a ranked list of structural costs and the
smallest refactor that removes each class of them.

Start by reading `AGENTS.md`, `docs/architecture.md`, and `docs/development-workflow.md`. Then
inspect the code; do not trust the docs where they disagree with it.

## What "healthy" looks like here

These are the seams the project already paid for. A change that bypasses one of them is a
finding; a change that strengthens one is not.

| Decision | Owner | Bypass smells like |
|---|---|---|
| Output naming | `backend/app/tasks/common.py::output_filename` + `frontend/src/lib/filenames.ts` | a page or task building `stem + suffix` by hand |
| Upload gate | `app/validation.py::validate_pdf_upload` / `validate_pdf_pair` | a route calling `validate_extension`/`validate_pdf_magic` directly |
| Limits | `app/limits.py` + `frontend/src/lib/limits.ts` | a literal `300`, `100`, `30 * 1024 * 1024`, `5 * 1024 * 1024` |
| Errors | `app/errors.py` (`DomainError`), mapped once in `main.py` | a router catching `Exception` or building a 500 |
| Notices | `app/notices.py` (code + prose), `X-Job-Code` | a page matching English text from a header |
| Worker protocol | `app/workers/protocol.py::serve` | a worker hand-rolling argv, the result envelope or the error ladder |
| PyMuPDF leaf helpers | `app/tasks/pdf/textlayer.py`, `app/tasks/pdf/encrypted.py` | an engine importing `app.tasks.*` for a two-line helper |
| Page frame | `components/tool/ToolPageLayout.tsx` | a page computing `100dvh - Nrem` itself |
| Tool flow | `components/tool/ToolShell.tsx` + `BatchWorkspace`/`BatchParts` | a page re-implementing progress, success or error states |
| Preview | `components/pdf/PdfFirstPage.tsx`, `PreviewPane` | a 19th copy of the `aspect-[3/4]` iframe block |
| Catalog | `frontend/src/lib/tools.ts` (`TOOLS`, `CHAIN_TARGETS`) | a route list literal in a component |

## How to measure before you opine

Never flag something as "too big" or "duplicated" without a number and a pointer.

```bash
# Hot spots by size (the ones that actually slow every change)
Get-ChildItem -Recurse frontend/src/app/*/page.tsx | Sort-Object Length -Descending | Select-Object -First 12 Name,Length
git ls-files backend/app | xargs wc -l 2>/dev/null | sort -n | tail -15

# A copy-paste class, counted
rg -c "createObjectURL" frontend/src
rg -c "100dvh" frontend/src
rg -n "aspect-\[3/4\]" frontend/src | wc -l

# Prop surface of the shell contract
rg -n "^  [a-zA-Z]+\??:" frontend/src/components/tool/ToolShell.tsx | wc -l
```

Apply Chesterton's Fence: `git log -S '<symbol>' --oneline -- <path>` and `git blame -L` before
calling something removable. State the original purpose or mark `confidence: low`.

## What to report

For each finding:

```
id | file:line → problem → measured cost (lines / copies / edit-sites) → smallest fix |
confidence high|medium|low | risk SAFE|CAREFUL|RISKY | needs-guard: <test to add first>
```

- **SAFE** — provably no behaviour change (dead export, duplicate helper, literal that maps 1:1).
- **CAREFUL** — semantics preserved but wide (rename, extraction, table-driven rewrite).
- **RISKY** — changes a contract, a status code, or visual layout. Never propose these as part of
  a routine sweep; name them as a separate project with its prerequisites.

Rank by *(bug classes removed × edit-sites collapsed) ÷ lines changed*. A refactor that touches
40 files to save 20 lines is not a win; say so.

Close with:

1. The three refactors worth doing this quarter, each with the guard test that must land first.
2. A **"structurally healthy — do not re-audit"** list, so the next sweep starts where this one
   stopped.
3. Any doc claim your measurements contradicted.

## Rules

- No style nits, no naming taste, no "consider extracting" without a counted cost.
- Never propose splitting a file purely by line count; name the boundary and what becomes
  independently testable.
- Do not re-litigate deliberate boundaries (client-side batch, no backend batch route, the
  filenames mirror, the two routers mount points). If one of those looks wrong, say why in one
  sentence and move on.
- If you find a correctness bug, report it in a separate **"bug"** section; do not fold it into
  cleanup.
