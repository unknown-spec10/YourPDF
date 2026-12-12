import hmac
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import settings
from app.errors import DomainError
from app.logging_setup import configure_logging
from app.middleware import (
    ApiConcurrencyMiddleware,
    RequestContextMiddleware,
    SecurityHeadersMiddleware,
    SelectiveGzipMiddleware,
)
from app.routers import health_router, image_router, office_router, pdf_router
from app.workers.runner import shutdown_worker_pool

logger = logging.getLogger(__name__)

# Both handlers before the app starts serving: stdout for Cloud Run and a rotating file so a
# request id in a 500 body still has a traceback the operator can find after the fact.
configure_logging()


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    try:
        yield
    finally:
        shutdown_worker_pool()


app = FastAPI(
    title="YourPDF API",
    description="Backend processing engine for YourPDF tools.",
    version="1.0.0",
    lifespan=_lifespan,
)

# Gate /api/ jobs per container across separate heavy (serialized) and light (2-way parallel)
# bounded FIFO lanes while letting /health, OPTIONS, and static assets stream. Slots release at
# http.response.start so slow downloads never hold compute capacity. Placed inside CORSMiddleware
# so 503 responses still carry CORS headers in split-origin setups, while api_key_auth runs
# outside so 401s never consume a concurrency slot.
app.add_middleware(
    ApiConcurrencyMiddleware,
    max_concurrent_heavy=settings.max_concurrent_heavy_jobs,
    max_queued_heavy=settings.max_queued_heavy_jobs,
    heavy_acquire_timeout_sec=settings.api_queue_timeout_sec,
    max_concurrent_light=settings.max_concurrent_light_jobs,
    max_queued_light=settings.max_queued_light_jobs,
    light_acquire_timeout_sec=settings.api_light_queue_timeout_sec,
    retry_after_sec=settings.api_retry_after_sec,
)

# Enable CORS for a split deployment (static export on another origin).
# Use explicit origins from settings instead of "*" because wildcard origins
# combined with credentials expose the API to any site and browsers reject it.
# In the shipped single-origin shape this middleware does nothing.
_cors_origins = settings.cors_origins_list
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=bool(_cors_origins),
    allow_methods=["*"],
    allow_headers=["*"],
    # Cross-origin JS cannot read these unless they are explicitly exposed, and without
    # them the client cannot name the downloaded file or show the job notice.
    expose_headers=[
        "Content-Disposition",
        "Retry-After",
        "X-Job-Notice",
        "X-Job-Code",
        "X-OCR-Applied",
        "X-Request-ID",
        "X-Changed-Percent",
        "X-Original-Bytes",
        "X-Compressed-Bytes",
        "X-Target-Bytes",
        "X-Target-Reached",
        "X-Compression-Strategy",
        "X-Enhance-Mode",
        "X-Pages-Processed",
        "X-Pages-Skipped-Digital",
        "X-Max-Deskew-Deg",
    ],
)

# Selective pure-ASGI gzip for dynamic text/JSON/SVG API responses (>500 B); skips binary streams.
app.add_middleware(SelectiveGzipMiddleware)
# One id per request, echoed as X-Request-ID and included in every access log line.
app.add_middleware(RequestContextMiddleware)
# Baseline hardening headers (CSP, nosniff, referrer policy, frame denial) on every response.
app.add_middleware(SecurityHeadersMiddleware)

app.include_router(health_router)
# Legacy paths: /api/* (backward compatible).
# Canonical versioned paths: /api/v1/*.
app.include_router(pdf_router, prefix="/api")
app.include_router(image_router, prefix="/api")
app.include_router(office_router, prefix="/api")
app.include_router(pdf_router, prefix="/api/v1")
app.include_router(image_router, prefix="/api/v1")
app.include_router(office_router, prefix="/api/v1")


@app.exception_handler(DomainError)
async def domain_error_handler(request, exc: DomainError):
    """One mapping from a domain refusal to a response.

    Registered at the app level because these are raised inside tasks — after the page count is
    knowable, after a DOCX is paginated — so a limit hit three layers down must still answer
    413/400 instead of falling into a router's generic 500.
    """
    content = {"detail": exc.detail or str(exc)}
    if getattr(exc, "code", None):
        content["code"] = exc.code
    return JSONResponse(status_code=exc.http_status, content=content)


@app.exception_handler(Exception)
async def unhandled_exception_handler(request, exc: Exception):
    """Last resort: log the real error, tell the client nothing that leaks internals.

    Routers used to catch ``Exception`` and return ``str(e)`` — twenty-five copies of that, and
    it exposed temp paths and native-tool banners to users. The id in the body is the link back
    to the traceback in the logs.
    """
    request_id = getattr(request.state, "request_id", "-")
    logger.exception("unhandled error rid=%s path=%s", request_id, request.url.path)
    # Starlette's ServerErrorMiddleware is outermost, so this response bypasses
    # RequestContextMiddleware's send_with_id. Add the header here or a 500 has the id only
    # in its body while a screenshot of the response headers cannot be traced to the log.
    return JSONResponse(
        status_code=500,
        content={
            "detail": "The request could not be completed. Please try again.",
            "request_id": request_id,
        },
        headers={"X-Request-ID": request_id},
    )


# Optional shared API key auth. Rule: when API_KEY is set (non-empty), every
# request whose path starts with /api/ must present it as X-API-Key. All other
# paths (notably GET /health and /docs) stay open so load balancers
# and the interactive docs keep working. The frontend holds the same key and
# sends it on every API call, so no per-route exemption under /api/* is
# needed. Wrong or missing key -> 401 with a generic message. The key value is
# never logged.
@app.middleware("http")
async def api_key_auth(request, call_next):
    configured = (settings.api_key or "").strip()
    # CORS preflight requests never carry custom headers like X-API-Key,
    # so let OPTIONS through; the real request is still checked below.
    if configured and request.method != "OPTIONS" and request.url.path.startswith("/api/"):
        provided = request.headers.get("x-api-key", "")
        if not provided or not hmac.compare_digest(provided, configured):
            return JSONResponse(
                status_code=401,
                content={"detail": "Invalid or missing API key."},
            )
    return await call_next(request)
