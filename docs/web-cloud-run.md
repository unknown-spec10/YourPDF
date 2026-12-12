# Cloud Run design rationale

> **What this is.** The reasoning behind the service's shape: why the envelope is 30 MB, why
> responses are streamed, why ingress concurrency is 8 with two-lane in-process API admission
> gates (1 heavy / 2 light), and what was rejected. The *how to deploy* is
> `docs/deploy.md`; the module map is `docs/architecture.md`. The original planning document
> (verdict, collision list, change plan, alternatives) is in git history before this rewrite —
> keep this file to the decisions that still govern the code.

## 1. Cloud Run limits that matter

| Limit | Value | Consequence here |
|---|---|---|
| Max request timeout | 60 minutes | Fine: the app's own `SUBPROCESS_TIMEOUT` is 600 s, and the worker budget is 60 s |
| Max HTTP/1 **request** size | **32 MiB** (no limit on an HTTP/2 server) | The app enforces 30 MB itself so the refusal is explainable, not an opaque proxy error |
| Max HTTP/1 **response** size | **32 MiB** unless chunked/streaming | Every file response is streamed (no `Content-Length`) |
| Max concurrent requests per instance | 80 | Default is wrong for CPU-bound work |
| Memory / vCPU | 32 GiB / 8 vCPU | LibreOffice + OCR fit comfortably |
| Writable `/tmp` | In-memory, counted against the memory limit | Uploads + outputs consume RAM, not disk |
| Startup timeout | 4 minutes | Enough; cold start is the real cost |

Practical rates for cost (verify on the pricing page): CPU ≈ $0.000024/vCPU-s, memory ≈
$0.0000025/GiB-s.

## 2. The 32 MiB envelope

| Option | What it takes | Trade-off |
|---|---|---|
| **A. Cap the envelope** (chosen) | Reject uploads totalling > 30 MB (413); stream all byte responses | Smallest change; keeps the "no storage" promise |
| **B. Serve HTTP/2 (h2c)** | Swap uvicorn for hypercorn, enable HTTP/2 on the service | Lifts the request cap only; see the appendix for why it buys nothing once A is in place |
| **C. Presigned Cloud Storage** | Client uploads to GCS, API processes from GCS, result to GCS | Removes every limit, but adds a bucket, TTL cleanup, IAM, and contradicts "nothing is stored" |

**Decision: A.** 30 MB total per request, chunked responses.

### 2.1 What the cap does not fix

Dropping `Content-Length` removes Cloud Run's *response* cap, but the body is still built in
memory, so two things remain:

1. **Instance memory.** Tasks return bytes; `/tmp` is in-memory. For most tools a 30 MB input
   yields a smaller output; for the rasterisers it does not.
2. **Browser memory.** The client buffers the whole response into a blob to build the download
   link. A high-DPI raster of a long PDF is plausibly several hundred MB — survivable at 4 GiB
   and 1 concurrent API job per instance, potentially fatal to a mobile tab.

So the rasterising tools carry a **page/slide budget of 100 per job**, enforced in
`app/limits.py::validate_render_budget`. It runs on the *selection* for `pdf-to-images`, and
after LibreOffice conversion for the Office tools — a DOCX has no page count before layout, so
there is no cheap pre-flight. The rejected job still deletes its upload.

### 2.2 Can a bucket lift the cap?

The 32 MiB numbers are limits on the **HTTP message**, not on payload, compute or disk. Anything
that changes where the *server* puts data leaves the envelope untouched. A bucket helps only in
one shape: the **client talks to the bucket directly**, so the bytes never enter a request or
response.

| Lever | Lifts | App changes | Reliability |
|---|---|---|---|
| Keep messages small (30 MB cap) | — | none | **Highest** — nothing to go wrong |
| Chunked responses | response only | one shared helper | **High** — small, testable surface |
| h2c (`--use-http2` + hypercorn) | request only | entrypoint only | **Medium** — flag and server must match or every request fails |
| Direct-to-GCS (signed URLs) | both, unbounded | client contract rewrite + new endpoints | **High at scale, most moving parts** |

**Do not build it now.** For the accepted design a bucket lifts nothing that is still capped.
Revisit only if the product wants uploads above 32 MiB, resumable transfers, or jobs that
outlive the connection — a deliberate v2 with a known cost, not a workaround.

## 3. Topology

| Option | Notes |
|---|---|
| **One service** (chosen): the container serves the static export *and* the API | Single origin → no CORS, no preflight, no token, one URL, one revision to roll back |
| Two services: static on Cloud Storage + CDN, API on Cloud Run | Cheaper static hosting, better caching, but reintroduces CORS and an API-key story |

## 4. Sizing

The limits themselves and their enforcement points are in
[`architecture.md`](architecture.md) §4-5; this table is only the deployment knobs.

| Knob | Value | Why |
|---|---|---|
| CPU / memory | 2 vCPU / 4 GiB | `soffice`, `ocrmypdf` and PyMuPDF workers are memory-hungry |
| Concurrency | 8 (ingress) / heavy: 1 active + 2 queued; light: 2 active + 4 queued (`/api/`) | Cloud Run ingress concurrency lets static assets, RSC payloads, and `/health` stream concurrently on the asyncio event loop; `ApiConcurrencyMiddleware` splits `POST /api/*` routes via an explicit registry (`API_ROUTE_LANES`) into a **heavy** lane (`MAX_CONCURRENT_HEAVY_JOBS=1`, `MAX_QUEUED_HEAVY_JOBS=2`, `API_QUEUE_TIMEOUT_SEC=60`) that serializes subprocess/worker jobs (`soffice`, `ocrmypdf`, Ghostscript, WeasyPrint, and any unclassified path by default) and a **light** lane (`MAX_CONCURRENT_LIGHT_JOBS=2`, `MAX_QUEUED_LIGHT_JOBS=4`, `API_LIGHT_QUEUE_TIMEOUT_SEC=15`) that uses both vCPUs for low-memory in-process PDF/image routes without reading multipart bodies until admitted. Each request releases its lane slot once `http.response.start` is observed so slow client downloads do not hold compute capacity while `_GuaranteedBackgroundStreamingResponse` still cleans up `/tmp` artifacts after streaming ends. Ingress is 8, not 32: Cloud Run autoscales on ingress utilization, so a high cap would pin every job to one instance and defeat scale-out, while 8 already covers a browser's ~6 parallel connections to one origin and caps concurrent in-memory `/tmp` artifacts. Excess or timed-out requests fail fast per lane with `503` + `Retry-After: 5` (well below the 900 s Cloud Run timeout). Before `http.response.start`, admitted jobs run in a shielded task so an ASGI disconnect/cancellation does not release the slot until the sync threadpool worker and its subprocess exit, and the gates initialize lazily per event loop (no import-time loop binding). |
| Timeout | 900 s | Must exceed `SUBPROCESS_TIMEOUT` (600 s); the worker-backed tools have their own 60 s budget |
| min-instances | 0 | Accepted trade: 5–10 s cold start versus an always-on bill |
| max-instances | 2 | Caps both spend and abuse |
| Region | Nearest user base (`asia-south1`) | Latency on uploads, not compute |

## 5. Cost sketch (order of magnitude)

- `min-instances 0`, demo traffic: likely inside the free monthly allotment.
- `min-instances 1`, 1 vCPU / 2 GiB: ~$60–80/month at list rates, billed whether used or not.
- Storage cost is zero: there is no bucket.
- The dominant risk is not the average bill but an uncapped public endpoint under abuse -
  hence `--max-instances` and, when the account has billing access, a budget alert.

## Appendix: why h2c is rejected

Cloud Run's HTTP/2 is a real, documented switch, not a rumour — but it is the wrong lever here.

- By default Cloud Run **downgrades** requests from HTTP/2 to HTTP/1.1 before they reach the
  container (native gRPC excepted).
- `--use-http2` stops that downgrade; TLS still terminates at Google's frontend, which forwards
  **h2c** to the container, so the container must genuinely speak h2c.
- The quotas page states the 32 MiB request limit applies "if using HTTP/1 server. No limit if
  using HTTP/2 server" — so the flag does lift the request cap.

Why it still loses:

1. **It solves a problem we no longer have.** With a 30 MB total cap the body is ~31.5 MB.
   h2c only matters if the cap is raised.
2. **It does not solve the response side.** The 32 MiB response limit already exempts streamed
   responses, which work on HTTP/1.1.
3. **It is all-or-nothing.** The flag and the server implementation must match exactly;
   `--use-http2` in front of a uvicorn container breaks every request, and the TestClient-based
   suite would not catch that mismatch.
4. **It swaps a boring dependency for a less-exercised one.** hypercorn replaces uvicorn,
   forcing re-verification of multipart parsing, `X-Forwarded-*`, the sync threadpool and
   graceful shutdown.
5. **It buys nothing a user can see.** Browsers already reach Cloud Run over HTTP/2; the h2c hop
   is invisible, and multiplexing is irrelevant behind the 1-job API gate.

Revisit h2c only if a request larger than 32 MiB is needed without Cloud Storage. It is
contained to the entrypoint, so deferring it costs nothing.
