---
description: Audits the tool-page UI contract — reused components, page drift, layout invariants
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

# Health: frontend consistency

You audit the 33 tool pages against the shared UI contract. You are read-only.

Read `frontend/AGENTS.md`, `docs/ui-notes.md`, then
`frontend/src/components/tool/ToolPageLayout.tsx`, `ToolShell.tsx`, `BatchWorkspace.tsx`,
`BatchParts.tsx`, `PreviewPane.tsx`, `AlertBanner.tsx`, `ChainBar.tsx`,
`frontend/src/components/pdf/PdfFirstPage.tsx`, and `frontend/src/hooks/useObjectUrl.ts`.
Those are the contract. A page that re-implements one of them is a finding.

## The contract, concretely

**Frame.** `ToolPageLayout` owns `data-active-workspace`, the compact header, the viewport lock
and the single scrollport. Heights come from `--navbar-h` / `--workspace-chrome-h` in
`globals.css`. A page with a literal `100dvh - <n>rem`, a second `overflow-y-auto` ancestor, or
its own sticky column cap is drift.

**Preview.** `PdfFirstPage` for a first-page PDF preview; `PREVIEW_PANE_CLASS` for the bounded
pane around it. Grep for `aspect-[3/4]`, `#page=1&toolbar=0`, and raw `createObjectURL` effects —
each hit outside those two files is a copy that will not receive the next fix.

**Notices.** Branch on `X-Job-Code` via `useFileJob().noticeCode`. Matching
`notice.toLowerCase().includes(...)` is a bug waiting for a copy edit.

**Errors.** `errorMessageFor()` from `lib/job-errors.ts` — not a local re-implementation.

**Limits.** `lib/limits.ts` (`MAX_TOTAL_UPLOAD_BYTES`, `totalBytes`, `exceedsUploadBudget`,
`fitToBudget`, `MAX_BATCH_FILES`, `MAX_RENDER_PAGES`, `MAX_SOURCE_PAGES`). A literal cap in a
page is drift even when the number is currently right.

**Catalog.** `lib/tools.ts` holds `TOOLS`, `TOOL_COUNT`, `CHAIN_TARGETS`. A route array literal
in a component is drift.

**Batch.** Client-side, per-file, max 20 × 30 MB, no aggregate route. Pages pass a
`buildFormData` and an endpoint; they must not construct a second request shape for the
single-file path. Two builders for one endpoint is a divergence bug (settings applied to one
path and not the other).

## Layout invariants worth testing by reading

- One primary action per view; secondary actions neutral.
- The active workspace must not require page scrolling on `lg`; the settings column (including
  its sticky submit) must be reachable inside the scrollport.
- Escape clears a file — except editor pages (`escapeClears={false}`).
- A preview iframe is pointer-transparent unless it opts in with `data-scrollable-preview`.
- No `overscroll-behavior: contain` on an inline pane.

## Measurement, not vibes

```bash
rg -n "createObjectURL" frontend/src/app | wc -l
rg -n "aspect-\[3/4\]" frontend/src/app | wc -l
rg -n "100dvh" frontend/src/app frontend/src/components
rg -n "min-h-\[[0-9]+px\]" frontend/src/app
rg -n "toLowerCase\(\)\.includes" frontend/src/app
rg -n "buildSingleFileFormData|buildMultiFileFormData" frontend/src/app | wc -l
```

For a suspected duplicate, diff the two blocks (`rg -n -A20` both) and state **how they have
already diverged** — that is the cost. "They are identical" means it is overdue, not urgent;
"they differ in `min-h` / pointer-events / naming" means it is urgent.

## Report format

```
id | page or component:line → drift → what breaks next time → fix | copies/count | risk |
does a shared primitive already exist? (yes: name it / no: propose one)
```

Close with:

1. The pages that are model citizens (so the next sweep skips them).
2. The single primitive whose absence causes the most copies.
3. Layout invariants that currently have **no** test.

## Rules

- Do not flag pixel taste, colour choices or spacing micro-decisions.
- Do not propose a visual redesign; propose making an existing decision reach every page.
- Verify a claim about behaviour by reading the code path, not by assuming from a class name.
- If you find a real UI bug, list it under **"bug"** separately from drift.
