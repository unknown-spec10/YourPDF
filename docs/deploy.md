# Deploying YourPDF to Cloud Run

This is the runbook for the service that is live today. `docs/web-cloud-run.md` is the design
rationale (32 MiB envelope, h2c, IAP, sizing) - read it for *why*, not for *how*.

**Live:** <https://yourpdf-web-vhkjwky42a-el.a.run.app> — behind direct Cloud Run **IAP**
(Google sign-in; `roles/iap.httpsResourceAccessor` required), `max-instances 2`.

| Fact | Value |
|---|---|
| GCP project | `gen-lang-client-0977081292` (number `803645689505`, no Organization) |
| Region | `asia-south1` |
| Cloud Run service | `yourpdf-web` |
| Runtime service account | `803645689505-compute@developer.gserviceaccount.com` (project default) |
| CI deploy service account | `yourpdf-deploy@gen-lang-client-0977081292.iam.gserviceaccount.com` |
| Image (CI) | `docker.io/deepdocker2023/yourpdf-web:latest` |
| Workflow | `.github/workflows/deploy-web.yml` |

One image serves both halves of the app: the Next.js static export at `/` and the FastAPI backend at
`/api` and `/api/v1`, from the same origin. There is no bucket, database or queue — uploads live in
`/tmp` for the duration of one request and are deleted in a `finally` block.

## Two ways to deploy

1. **CI (normal path).** Push to `main` touching `web/**`, `backend/**`, `frontend/**` or the workflow
   itself, or run the workflow by hand (`gh workflow run "Deploy Web"`). It verifies, builds, smokes, deploys.
2. **Manual (break-glass).** Below. Use it when CI is broken or you need a one-off flag change.

### What a push does — and does not create

| Change pushed to `main` | Result |
|---|---|
| `web/**`, `backend/**`, `frontend/**`, `.github/workflows/deploy-web.yml` | CI verification, one image build, smoke gate, one deploy |
| anything else (`docs/**`, `AGENTS.md`, `README.md`, `site/**` unless a path above matches) | nothing — no build, no revision |

A deploy produces **one** image tag and **one** Cloud Run revision, never a new version per push:

- The build pushes only `$IMAGE_REPO:latest` (no `:<sha>`, no date suffix). The tag is overwritten in
  place, so the registry holds exactly one tag — verify with
  `curl -s https://hub.docker.com/v2/repositories/deepdocker2023/yourpdf-web/tags | jq .count` → `1`.
  The previous manifest becomes unreferenced and Docker Hub garbage-collects its layers on its own
  schedule.
- Cloud Run keeps a **revision object** per deploy (`00012-dt5`, `00013-…`). That is small platform
  metadata pointing at a digest, not another image copy, and it is what makes rollback a traffic
  shift. Old revisions can be pruned with `gcloud run revisions delete <name>`, but there is no need.

## Manual deploy

From the repo root, with `gcloud` authenticated against the project:

```bash
# 1. build a plain linux/amd64 image locally
docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
  -f web/Dockerfile -t "yourpdf-web:local" --load .

# 2. prove the image before pushing it to Docker Hub
docker run -d --name smoke -p 8090:8080 yourpdf-web:local
until curl -fsS http://127.0.0.1:8090/health >/dev/null; do sleep 1; done
docker exec smoke python -m web.tests.smoke_endpoints --base http://127.0.0.1:8080 --fail-on-skip
curl -fsS http://127.0.0.1:8090/ | grep -qi "YourPDF"
docker rm -f smoke

# 3. tag and push only after the smoke gate passes — ONE mutable tag, overwritten
docker tag yourpdf-web:local "<dockerhub-user>/yourpdf-web:latest"
docker push "<dockerhub-user>/yourpdf-web:latest"

# 4. deploy
gcloud run deploy yourpdf-web \
  --image "docker.io/<dockerhub-user>/yourpdf-web:latest" \
  --project gen-lang-client-0977081292 --region asia-south1 --platform managed \
  --port 8080 --cpu 2 --memory 4Gi --concurrency 8 --timeout 900 \
  --min-instances 0 --max-instances 2 --cpu-boost --execution-environment gen2 \
  --set-env-vars "YOURPDF_TMP=/tmp,HOME=/tmp,TMPDIR=/tmp,MAX_FILE_SIZE_MB=30,MAX_TOTAL_UPLOAD_MB=30,MAX_RENDER_PAGES=100,MAX_SOURCE_PAGES=300,HEAVY_TASK_TIMEOUT_SEC=60,WORKFLOW_TIMEOUT_SEC=60,LOG_FILE=/tmp/yourpdf.log,YOURPDF_OUT=/app/frontend/out,WEB_LOG_LEVEL=info" \
  --labels "commit=<sha>,managed-by=manual" --quiet

# 5. access: the service is IAP-protected — do NOT grant public access
# Granting allUsers roles/run.invoker makes the IAP gate cosmetic.
gcloud run services remove-iam-policy-binding yourpdf-web \
  --project gen-lang-client-0977081292 --region asia-south1 \
  --member=allUsers --role=roles/run.invoker --quiet
```

Why each flag (full reasoning in [`docs/web-cloud-run.md`](web-cloud-run.md) §4):
`--concurrency 8` lets static assets, Next.js RSC payloads, and `/health` stream concurrently on
the asyncio event loop while `ApiConcurrencyMiddleware` splits `POST /api/*` routes into a heavy
lane (1 active + 2 FIFO-queued, 60 s timeout) and a light lane (2 active + 4 FIFO-queued, 15 s
timeout), failing fast per lane with `503` + `Retry-After: 5` (retried client-side), releasing
slots at `http.response.start`, and shielding pre-header work on disconnect; `--timeout 900`
exceeds both the 600 s in-process command cap and the 120 s OCR-cleanup workflow chain;
`--memory 4Gi` because `/tmp` is in-memory; `--cpu-boost` and gen2 cut cold start.

The worker-backed tools are different: `HEAVY_TASK_TIMEOUT_SEC=60` and
`WORKFLOW_TIMEOUT_SEC=60` are their *whole-job* budget, because a spawned worker owns one
killable process group. 60 s is deliberate — a 300-page DBSCAN-free PyMuPDF pass finishes well
inside it, and the alternative (a 600 s hung worker holding the only slot) is worse than a clean
504. Raise both together if a real corpus needs more; a 300-page redact or Markdown conversion
is the workload to measure against.

Client-side batch mode sends up to 2–3 concurrent per-file requests. One container accepts 1 active
+ 2 queued `/api/` jobs (failing fast with `503` + `Retry-After` beyond that or after 60 s), while
`--max-instances 2` caps total spend. Raise `--max-instances` (and watch CPU/memory) before
advertising batch mode to multiple users.

Every unhandled 500 writes its traceback with the request id to
`/tmp/yourpdf.log` (5 MiB, 3 backups) as well as stdout, so an `X-Request-ID` from a response
is searchable after Cloud Run rotates its own log view.

The entrypoint also reads `YOURPDF_SERVE_STATIC` (`0` serves the API only), and for local runs
`WEB_HOST` / `WEB_PORT`; none of them belong in `--set-env-vars` on Cloud Run.

**Never put `PORT` in `--set-env-vars`.** Cloud Run reserves it and the deploy fails with
`The following reserved env names were provided: PORT`.

**Do not set `WORKER_MEMORY_LIMIT_MB`.** It is unset on purpose: `RLIMIT_AS` caps *virtual*
address space, and WeasyPrint (Pango font maps), the compare pixel diff (NumPy/OpenBLAS) and the
workflow chain reserve far more than they use. A 1 GiB value made those four endpoints die in
the container ("worker exited without a result") while every test passed on Windows, where the
limit is skipped. The process-group timeout and the 4 GiB instance limit are the real guards.
The startup banner prints `worker_memory_limit=off|N` so a revision's log states it.

**Worker pool kill-switch (`WORKER_POOL_MAX_PROCS`).** By default each instance keeps up to
`WORKER_POOL_MAX_PROCS=2` warm per-module worker processes in an LRU pool, retiring a worker after
`WORKER_MAX_JOBS=50` jobs or when its post-job RSS exceeds `WORKER_MAX_RSS_MB=768` MiB (as well as
on timeouts, crashes, or internal errors). Warm workers preserve process isolation and per-request
temp directories, but retain native-library caches (WeasyPrint/fontconfig, OpenCV, MuPDF) across
jobs until retired. Set `WORKER_POOL_MAX_PROCS=0` via `--update-env-vars` as a kill-switch to
revert immediately to pure one-shot per-request workers without redeploying code.

**`--no-traffic` is rejected when the service does not exist yet** (`--no-traffic not supported when
creating a new service`). It is only usable on updates, e.g. to stage a canary:

```bash
gcloud run deploy yourpdf-web ... --no-traffic --tag canary      # staging only
curl -fsS https://canary---yourpdf-web-vhkjwky42a-el.a.run.app/health
gcloud run services update-traffic yourpdf-web --region asia-south1 --to-latest
gcloud run services update-traffic yourpdf-web --region asia-south1 --remove-tags canary
```

## What CI does

`.github/workflows/deploy-web.yml`, three jobs:

**verify** — calls the reusable `.github/workflows/deploy.yml` workflow (`workflow_call`) before any
container build starts. It runs both `Backend Tests` (`python -m pytest tests` and
`python -c "import web.serve; web.serve.build_app()"`) and `Frontend Lint & Tests` (Node 24 with
`npm@11.6.1`, `npm ci --no-audit --no-fund`, `npx tsc --noEmit`, `npm run lint`, and `npm run test`),
matching the local verification commands in `AGENTS.md`. If any check fails, the pipeline stops
before touching Docker Hub or Cloud Run.

**build-and-push** — depends on `verify`, runs `docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load`
to load the image into the local Docker daemon, starts it locally, runs the smoke suite inside the
container with `--fail-on-skip` (a missing LibreOffice Impress or tessdata pack must fail here, not
on a user's `.pptx`), and asserts the static export is in the image. Only after the smoke gate passes
does it log into Docker Hub (`DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` secrets), push a **single
mutable tag, `:latest`** (overwriting the previous build), and confirm the remote manifest digest
with `docker buildx imagetools inspect`. There are no per-commit or date-stamped tags: the registry
holds exactly one tag per repo, and the exact bytes of every deploy live in the Cloud Run revision,
not in a pile of tags. `--provenance=false --sbom=false` are load-bearing: a default buildx build
produces an OCI index with an attestation entry, and Cloud Run's `mirror.gcr.io` rejects that layout
with a misleading `Image '...' not found`.

**deploy** — skipped while `vars.GCP_PROJECT_ID` is empty. Otherwise: WIF auth, resolve `:latest` to
a digest with `docker buildx imagetools inspect`, deploy `repo@sha256:...` (no `--iap` flag: the
service-level IAP setting persists across revisions), then verify the revision is Ready **and** that
CI requests `/` and accepts `200`, `401`/`403` or a `302` to `accounts.google.com`, recording which
mode it saw - with IAP on, `/health` can never return 200 to CI, so the redirect is the success
condition there. It never grants `allUsers`.
URL, revision, digest and gate status go to the run summary.

The deploy retries up to 6 times, 60 s apart, re-resolving the digest on each attempt. That loop
exists because the Docker Hub mirror lags a fresh push: the first 1–3 attempts answer
`Image 'mirror.gcr.io/<user>/<repo>:<tag>' not found` even though the tag is live on Docker Hub and
`hub.docker.com/v2/.../tags/<tag>` returns it. The 2026-11-17 CI run failed attempts 1 and 2 and
succeeded on attempt 3, with the identical digest each time — that is the signature of lag, not a bad
push. **Do not rebuild to "fix" it.**

## GitHub setup for CI (already done — recreate only if lost)

```bash
PROJECT=gen-lang-client-0977081292; PN=803645689505

gcloud services enable sts.googleapis.com --project $PROJECT

gcloud iam workload-identity-pools create github --location=global \
  --display-name="GitHub Actions" --project $PROJECT

gcloud iam workload-identity-pools providers create-oidc github \
  --location=global --workload-identity-pool=github --display-name="GitHub OIDC" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository=='unknown-spec10/YourPDF' && assertion.ref=='refs/heads/main'" \
  --project $PROJECT

gcloud iam service-accounts create yourpdf-deploy --display-name="YourPDF CI deploy" --project $PROJECT
SA=yourpdf-deploy@$PROJECT.iam.gserviceaccount.com

# run.admin, not run.developer: the workflow also sets an IAM policy on the service
gcloud projects add-iam-policy-binding $PROJECT --member="serviceAccount:$SA" --role="roles/run.admin"
gcloud iam service-accounts add-iam-policy-binding \
  803645689505-compute@developer.gserviceaccount.com \
  --member="serviceAccount:$SA" --role="roles/iam.serviceAccountUser" --project $PROJECT
gcloud iam service-accounts add-iam-policy-binding $SA \
  --member="principalSet://iam.googleapis.com/projects/$PN/locations/global/workloadIdentityPools/github/attribute.repository/unknown-spec10/YourPDF" \
  --role="roles/iam.workloadIdentityUser" --project $PROJECT
```

Repository **variables** (Settings → Secrets and variables → Actions → Variables):

| Variable | Value |
|---|---|
| `GCP_PROJECT_ID` | `gen-lang-client-0977081292` |
| `GCP_REGION` | `asia-south1` |
| `GCP_SERVICE_NAME` | `yourpdf-web` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/803645689505/locations/global/workloadIdentityPools/github/providers/github` |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | `yourpdf-deploy@gen-lang-client-0977081292.iam.gserviceaccount.com` |
| `PUBLIC_SITE_URL` | `https://yourpdf-web-vhkjwky42a-el.a.run.app` |

Secrets already present: `DOCKERHUB_USERNAME` = `deepdocker2023`, `DOCKERHUB_TOKEN` = a Docker Hub PAT
for that account (Read/Write/Delete). Rotate the token by writing a new secret — the image path is
built from `DOCKERHUB_USERNAME`, so no workflow edit is needed when the account changes.

## Verifying a deploy

```bash
URL=https://yourpdf-web-vhkjwky42a-el.a.run.app
curl -fsS "$URL/health"            # {"status":"ok","service":"yourpdf-backend"}
curl -sI "$URL/" | head -3         # 200 text/html — the Next export, not an API error
```

A `200 /health` proves almost nothing on its own (it is a static JSON with no dependency checks), so
check one real tool as well:

```bash
curl -sS -o out.jpg -w '%{http_code} %{size_download}\n' \
  -F "file=@web/fixtures/sample.png" -F "target_format=jpg" "$URL/api/image/convert"
```

Route paths have **no `/pdf` segment**: merge is `/api/merge`, info is `/api/pdf-info`, splitting
takes `mode` + `pages_spec` (not `pages`). Streaming is expected — a ZIP-producing call returns
`Transfer-Encoding: chunked` and no `content-length`, which is how outputs larger than the 32 MiB
HTTP/1.1 response cap get through.

Limits to spot-check: two 16 MB files → the app's own JSON **413** with a friendly message; two 20 MB
files → Cloud Run's HTML 413 (the host rejects above 32 MiB before Python runs); `pages=all` on a
PDF over 100 pages → **400** from the render budget (while `pages=1-999` on a small PDF is a 400 from the page-range parser: page 999 does not exist).

## Switching accounts (IAP)

There is **no app session**. IAP owns the session in an `HttpOnly` `GCP_IAP_UID` cookie scoped to
the `*.run.app` host, so clearing React state, deleting a local token or posting to a "logout"
endpoint would change nothing: the next request is authenticated again by the same cookie.

IAP exposes one control, and the app uses it as a plain link in the header (and in the mobile
menu):

```
/current-page?gcp-iap-mode=CLEAR_LOGIN_COOKIE
```

That request clears the cookie (`GCP_IAP_UID=none`, expired 1970) and bounces through
`accounts.google.com/o/oauth2/v2/auth?...&prompt=select_account` -- Google's account chooser.
Picking a different account signs in as that identity. The link carries the current page, so the
user lands back where they were.

- **It is built only where IAP exists.** `NEXT_PUBLIC_IAP_ENABLED=1` is passed as a build arg by
  the deploy workflow; a local `web.serve` omits the link because the parameter does nothing
  without IAP in front of it.
- **It is "switch account", not "logout".** The Google session itself is untouched, so choosing
  the same account signs straight back in. Naming it logout would promise a private browser that
  this does not provide.
- **No backend, no cookie handling, nothing to keep in sync.** One anchor; deleting the feature
  is deleting that anchor.

### Testing the gate

`curl` only proves the gate exists: an unauthenticated request gets a `302` to
`accounts.google.com`, which says nothing about *who* is allowed in. To prove it discriminates:

1. Open the service in a **private window** (or click "Switch account") and sign in with a Google
   account that does **not** hold `roles/iap.httpsResourceAccessor`.
2. Expect Google's `403` -- "You don't have access to this resource."

That 403 is the proof. A successful sign-in from an account that *does* have the role proves the
happy path; only the refusal proves the gate.

### Giving someone access (one place)

Grant the role — that is the whole procedure:

```bash
gcloud projects add-iam-policy-binding gen-lang-client-0977081292 \
  --member=user:them@gmail.com --role=roles/iap.httpsResourceAccessor
# revoke: same command with remove-iam-policy-binding
```

Or Console → IAM & Admin → IAM → Grant access → **IAP-secured Web App User**.

This is the *only* place it has to be done because the OAuth consent screen is **published (In
production)** as of 2026-11-18. While it was in Testing, every user also had to be added under
Google Auth Platform → Audience → Test users, and those grants expired every 7 days; publishing
removed that second list, the 7-day re-consent and the 100-test-user limit.

To publish, the Branding page needed three things that are worth knowing before touching it:
app name, **user support email**, and **developer contact email** — plus, because the user type is
External, an **application home page** and **privacy policy link**, whose domains must appear in
**Authorised domains** (subdomains of `run.app` are accepted). Missing any of them leaves "Publish
app" greyed out with only "complete your configuration on the Branding page" as the hint.

Apps published without verification still carry a **100-user grant cap** — irrelevant at this
scale, but it means a public launch needs verification, not just a publish.

## Rollback

```bash
gcloud run revisions list --service yourpdf-web --region asia-south1 --format='table(name,active)'
gcloud run services update-traffic yourpdf-web --region asia-south1 --to-revisions <previous-revision>=100
```

A revision that cannot pull its image never receives traffic, so a failed deploy leaves the previous
one serving. Prefer rolling traffic back over deleting revisions.

## Traps

- **Docker Hub mirror lag** — see above; retry, never rebuild.
- **One Docker Hub account, one tag.** `DOCKERHUB_USERNAME` is `deepdocker2023`, and CI publishes only
  a mutable `:latest` that each build overwrites. There are deliberately no per-commit or date-stamped
  tags: the exact bytes of a deploy live in the Cloud Run revision (`spec.containers[0].image` shows
  `repo@sha256:...`), so rollback is a traffic shift, not a hunt through tags. The account
  `unknowndockerishere` was emptied and retired on 2026-11-17 (all 8 of its images deleted); do not
  push there again.
- **IAP works here, but only through a Console-created OAuth client.** Direct Cloud Run IAP needs no
  load balancer and costs nothing beyond normal request usage, but on a project without an
  Organization the API path is closed (`GET .../projects/803645689505/brands` answers `Project must
  belong to an organization`; `clientauthconfig.googleapis.com` refuses to enable). The working route:
  create a **Web application** OAuth client in the Console, add the redirect
  `https://iap.googleapis.com/v1/oauth/clientIds/<CLIENT_ID>:handleRedirect`, then attach it with
  `gcloud alpha iap settings set iap.yaml --resource-type=cloud-run --service=yourpdf-web`
  (`accessSettings.oauthSettings.clientId` / `clientSecret`), and only then enable IAP. Toggling IAP
  *before* the client is attached makes every request return **502 `Empty Google Account OAuth client
  ID(s)/secret(s)`** while the revision still reports Ready.
  Verify the secret without a browser: POST to `https://oauth2.googleapis.com/token` with a bogus
  code — `invalid_grant` means the client id, secret and redirect are all valid, `invalid_client`
  means the secret is wrong, `redirect_uri_mismatch` means the redirect was never registered.
- **`allUsers` defeats IAP.** With `allUsers` → `roles/run.invoker` the sign-in page still appears but
  the gate is bypassable. Never re-add it.
- **`/tmp` is RAM.** Uploads, intermediate files and the finished output all count against the 4 GiB.
- **Cold starts are 5–10 s** with `--min-instances 0`; that is the accepted trade for cost.
- **`gcloud run services update` has no `--allow-unauthenticated`** — it prints help and exits 1. With
  IAP on, public access is never granted; the service policy carries only the IAP service agent.
- **`--no-traffic` is not accepted at service creation**, only on updates.
- **The build is ~1.34 GB and takes 4–6 min**; a push over a slow uplink takes several more. Run long
  builds in the background and watch the log file's mtime — a log that has not grown for ~10 minutes
  while a package install runs is hung, not slow.
- **Budget alerting is not configured.** The project bills to a billing account
  (`billingAccounts/014BB7-734838-D1BD80`) that the current login cannot see, so
  `gcloud billing budgets create` fails with `INVALID_ARGUMENT` rather than a permission error.
