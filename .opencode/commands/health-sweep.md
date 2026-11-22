---
description: Runs all five health subagents in parallel and returns one prioritized plan
---

Run a whole-application code-health sweep of this repository.

Launch **all five health subagents in parallel**, one `subagent` call each in a single message:

- `health-architecture` — module boundaries, duplication, refactor depth
- `health-frontend` — tool-page contract, reused primitives, layout invariants
- `health-backend` — router/task/worker seams, limits, cleanup hygiene
- `health-docs` — docs and in-app copy against the code
- `health-tests` — guards, invariants without a test, soft or drifted checks

Pass each the same scope line. Default scope when the argument is empty: **the whole working
tree (committed and uncommitted) plus the last 20 commits**.

Scope: $ARGUMENTS

While they run, do not duplicate their work and do not edit anything.

## When all five report

Merge and dedupe. Two reviewers naming the same line is one finding. Then output exactly this:

**1. Scorecard** — one line per dimension, each with the single number that proves the verdict:

```
architecture  healthy | drift | at risk   — <number, e.g. "largest page 1271 lines">
frontend      …                            — <e.g. "19 preview copies">
backend       …                            — <e.g. "0 unused imports in touched files">
docs          …                            — <e.g. "3 false statements">
tests         …                            — <e.g. "2 invariants unguarded">
```

**2. Top 10 findings**, ordered by *(bug classes removed × edit-sites collapsed) ÷ lines
changed*:

```
# | area | file:line | problem (one clause) | measured cost | fix | risk | guard-first
```

**3. Three refactors worth doing this month.** For each: the boundary, what becomes
independently testable, and the guard test that must land before the refactor.

**4. Verified healthy** — the list each agent marked "do not re-audit", so the next sweep starts
further in.

**5. Docs that are now false**, with the measured value and the owning file.

## Applying fixes

Only if the user asked for fixes in this message. Then:

- Apply **SAFE** findings only (dead code, one-to-one extractions, a literal replaced by its
  constant, a corrected doc number).
- Land the guard test **before** the refactor it protects, in the same change.
- Run, after each slice: `pytest -q` in `backend/`, `npx tsc --noEmit`, `npm run lint`,
  `npm test -- --run --maxWorkers=1` in `frontend/`.
- Restart the server and re-run `python -m web.tests.smoke_endpoints` if a backend file changed.
- Leave everything uncommitted and report what changed. Never `git commit` or push.

Do not apply CAREFUL or RISKY findings without asking; present them with their blast radius and
let the user choose.
