"""Request context: one id, one access line, zero buffering.

Pure ASGI on purpose. ``BaseHTTPMiddleware`` wraps the receive channel, and this app streams
multipart uploads and chunked downloads through it — the earlier token middleware in the
desktop build deadlocked exactly that way.

The id is echoed as ``X-Request-ID`` so a user's screenshot of an error screen maps to a log
line, which is the difference between "it failed" and a diagnosable report.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import logging
import tempfile
import threading
import time
import uuid
import zlib
from collections import deque
from collections.abc import Awaitable, Callable, MutableMapping
from typing import IO, Any, Literal

import anyio

from app.config import settings
from app.storage import ensure_tmp_dir

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

access_log = logging.getLogger("yourpdf.access")
concurrency_log = logging.getLogger("yourpdf.concurrency")


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value.decode("latin-1")
    return None


def _headers_joined(scope: Scope, name: bytes) -> str | None:
    values = [
        value.decode("latin-1") for key, value in scope.get("headers", []) if key.lower() == name
    ]
    return ", ".join(values) if values else None


def parse_accept_encoding(header_value: str | None) -> tuple[dict[str, float], float | None]:
    """Parse an HTTP Accept-Encoding header into (explicit_q_map, wildcard_q)."""
    if not header_value:
        return {}, None

    explicit: dict[str, float] = {}
    wildcard: float | None = None

    for raw_item in header_value.split(","):
        item = raw_item.strip()
        if not item:
            continue
        parts = [p.strip() for p in item.split(";")]
        coding = parts[0].lower()
        if not coding:
            continue
        if coding == "x-gzip":
            coding = "gzip"

        q = 1.0
        valid = True
        for param in parts[1:]:
            if not param:
                continue
            key, sep, val = param.partition("=")
            if sep and key.strip().lower() == "q":
                try:
                    q = float(val.strip())
                except ValueError:
                    valid = False
                    break
                if q < 0.0 or q > 1.0:
                    valid = False
                    break
        if not valid:
            continue

        if coding == "*":
            wildcard = max(wildcard, q) if wildcard is not None else q
        else:
            explicit[coding] = max(explicit[coding], q) if coding in explicit else q

    return explicit, wildcard


def negotiate_encoding(
    header_value: str | None,
    available: tuple[str, ...] = ("br", "gzip"),
) -> str | None:
    """Choose the preferred encoding from ``available`` (ordered by preference) or None for identity."""
    if not header_value or not available:
        return None

    explicit, wildcard = parse_accept_encoding(header_value)
    if not explicit and wildcard is None:
        return None

    identity_q = explicit.get("identity")
    best_encoding: str | None = None
    best_q = 0.0

    for coding in available:
        if coding in explicit:
            q = explicit[coding]
        elif wildcard is not None:
            q = wildcard
        else:
            q = 0.0
        if q > best_q:
            best_q = q
            best_encoding = coding

    if best_encoding is None:
        return None
    if identity_q is not None and identity_q > best_q:
        return None
    return best_encoding


def accepts_gzip(header_value: str | None) -> bool:
    return negotiate_encoding(header_value, ("gzip",)) == "gzip"


def append_vary(
    headers: list[tuple[bytes, bytes]],
    token: bytes = b"Accept-Encoding",
) -> list[tuple[bytes, bytes]]:
    """Return headers with ``token`` present in Vary without duplicating or clobbering existing values."""
    token_lower = token.decode("latin-1").lower()
    existing_tokens: list[str] = []
    out: list[tuple[bytes, bytes]] = []
    for key, value in headers:
        if key.lower() == b"vary":
            for part in value.decode("latin-1").split(","):
                stripped = part.strip()
                if stripped and stripped.lower() not in {t.lower() for t in existing_tokens}:
                    existing_tokens.append(stripped)
        else:
            out.append((key, value))

    if token_lower not in {t.lower() for t in existing_tokens} and "*" not in existing_tokens:
        existing_tokens.append(token.decode("latin-1"))

    out.append((b"vary", ", ".join(existing_tokens).encode("latin-1")))
    return out


def tag_etag(etag: str, encoding: str) -> str:
    """Derive a distinct ETag for a specific content encoding."""
    suffix = f"-{encoding}"
    if etag.endswith('"'):
        if etag[:-1].endswith(suffix):
            return etag
        return f'{etag[:-1]}{suffix}"'
    return f"{etag}{suffix}"


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        # Trust an upstream id (Cloud Run can supply one) so tracing crosses the boundary,
        # but only a printable ASCII token: the id is echoed as a header (encoding it as
        # ASCII crashed the send wrapper on a Latin-1 value) and written to the log (a
        # newline would forge lines). Anything else gets a fresh id.
        request_id = _header(scope, b"x-request-id")
        if not request_id or not all(" " <= ch <= "~" for ch in request_id[:128]):
            request_id = uuid.uuid4().hex[:12]
        request_id = request_id[:128]
        scope.setdefault("state", {})["request_id"] = request_id

        started = time.perf_counter()
        status = 500

        async def send_with_id(message: Message) -> None:
            nonlocal status
            if message.get("type") == "http.response.start":
                status = int(message.get("status", 500))
                headers = list(message.get("headers") or [])
                headers.append((b"x-request-id", request_id.encode("ascii")))
                message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            # Control characters are stripped: a percent-encoded newline in the path would
            # otherwise forge extra lines in the access log.
            path = "".join(ch if " " <= ch <= "~" else "?" for ch in scope.get("path", "?"))[:512]
            # Static assets are not app requests, and one page load is dozens of them. Logging
            # each one twice (stdout + the rotating file) filled the 20 MB of retained log with
            # asset hits and rolled away the 500 tracebacks the file exists to keep.
            if not path.startswith("/_next/") and path != "/health":
                elapsed_ms = int((time.perf_counter() - started) * 1000)
                access_log.info(
                    "%s %s -> %s in %sms rid=%s",
                    scope.get("method", "?"),
                    path,
                    status,
                    elapsed_ms,
                    request_id,
                )


class SecurityHeadersMiddleware:
    """Baseline response headers, so the sanitising layers are defence in depth.

    The app already sanitises every dynamic HTML path (DOMPurify, nh3, a sandboxed
    preview iframe) and ships no server-rendered user HTML, so this is hardening, not a
    fix for a live XSS. `script-src` keeps `'unsafe-inline'` because the static export
    boots from inline scripts (the theme script and Next's RSC payload); removing it
    needs per-build hashes and is a separate change.
    """

    CSP = (
        "default-src 'self'; "
        "script-src 'self' 'unsafe-inline'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; "
        "media-src 'self' blob:; "
        "font-src 'self' data:; "
        "worker-src 'self' blob:; "
        "connect-src 'self' blob:; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "form-action 'self'; "
        "frame-ancestors 'none'"
    )

    _MANAGED = {
        b"content-security-policy",
        b"x-content-type-options",
        b"referrer-policy",
        b"x-frame-options",
    }

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message.get("type") == "http.response.start":
                headers = [
                    (key, value)
                    for key, value in message.get("headers", [])
                    if key.lower() not in self._MANAGED
                ]
                headers.extend(
                    [
                        (b"content-security-policy", self.CSP.encode("ascii")),
                        (b"x-content-type-options", b"nosniff"),
                        (b"referrer-policy", b"strict-origin-when-cross-origin"),
                        (b"x-frame-options", b"DENY"),
                    ]
                )
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


_UNAUTHORIZED_BODY = b'{"detail":"Invalid or missing API key."}'


async def _send_unauthorized_response(send: Send) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 401,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(_UNAUTHORIZED_BODY)).encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": _UNAUTHORIZED_BODY, "more_body": False})


class ApiKeyAuthMiddleware:
    """Optional shared API key auth for ``/api/`` routes, implemented as pure ASGI.

    When ``API_KEY`` is set (non-empty), every non-``OPTIONS`` HTTP request whose path starts
    with ``/api/`` must present it in ``X-API-Key``. Non-HTTP scopes, ``OPTIONS`` preflight
    requests, non-``/api/`` paths (``/health``, ``/docs``, static assets), and all requests
    when ``API_KEY`` is unset pass straight through without wrapping ``receive`` or ``send``.
    The configured and provided key values are never logged.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        configured = (settings.api_key or "").strip()
        if (
            not configured
            or (scope.get("method") or "").upper() == "OPTIONS"
            or not scope.get("path", "").startswith("/api/")
        ):
            await self.app(scope, receive, send)
            return

        provided = _header(scope, b"x-api-key")
        if not provided or not hmac.compare_digest(
            provided.encode("utf-8"), configured.encode("utf-8")
        ):
            await _send_unauthorized_response(send)
            return

        await self.app(scope, receive, send)


_BUSY_BODY = b'{"detail":"Server is busy processing another document. Please retry shortly."}'
_PAYLOAD_TOO_LARGE_BODY = b'{"detail":"Request body exceeds the maximum upload size."}'
_UPLOAD_TIMEOUT_BODY = b'{"detail":"Upload timed out while receiving request body."}'
_STAGING_HEADROOM_MB = 2
_DEFAULT_UPLOAD_CHUNK_TIMEOUT_SEC = 30.0
_DEFAULT_UPLOAD_TOTAL_TIMEOUT_SEC = 120.0
_DEFAULT_SPOOL_MAX_SIZE = 1024 * 1024
_SPOOL_WRITE_BUFFER_SIZE = 256 * 1024
_REPLAY_CHUNK_SIZE = 256 * 1024


class _AsyncSpoolBuffer:
    """Async request-body spool keeping small payloads in RAM and offloading disk I/O to AnyIO threads.

    Payloads up to ``max_memory_bytes`` stay in an in-memory ``bytearray`` with zero worker-thread
    hops across write, seek, read, and close. Once accumulated bytes exceed ``max_memory_bytes``,
    directory creation, anonymous ``TemporaryFile`` rollover, coalesced disk writes, ``seek(0)``,
    replay reads, and ``close()`` all execute on AnyIO worker threads serialized by ``_io_lock``
    so cancellation or client disconnect never races ``close()`` against an active read/write.
    """

    def __init__(
        self,
        max_memory_bytes: int,
        write_buffer_bytes: int = _SPOOL_WRITE_BUFFER_SIZE,
    ) -> None:
        self._max_memory_bytes = max(0, max_memory_bytes)
        self._write_buffer_bytes = max(1, write_buffer_bytes)
        self._mem = bytearray()
        self._mem_offset = 0
        self._pending_write = bytearray()
        self._file: IO[bytes] | None = None
        self._rolled = False
        self._closed = False
        self._io_lock = threading.Lock()
        self._close_task: asyncio.Task[None] | None = None

    def _rollover_and_write_sync(self, buffered: bytes, chunk: bytes) -> None:
        with self._io_lock:
            if self._closed:
                return
            tmp_dir = ensure_tmp_dir()
            spool_file: IO[bytes] = tempfile.TemporaryFile(mode="w+b", dir=tmp_dir)
            try:
                if buffered:
                    spool_file.write(buffered)
                if chunk:
                    spool_file.write(chunk)
            except BaseException:
                with contextlib.suppress(Exception):
                    spool_file.close()
                raise
            self._file = spool_file

    def _write_sync(self, data: bytes) -> None:
        with self._io_lock:
            if self._closed or self._file is None:
                return
            self._file.write(data)

    def _finish_write_sync(self, pending: bytes) -> None:
        with self._io_lock:
            if self._closed or self._file is None:
                return
            if pending:
                self._file.write(pending)
            self._file.seek(0)

    def _read_sync(self, size: int) -> bytes:
        with self._io_lock:
            if self._closed or self._file is None:
                return b""
            return self._file.read(size)

    def _close_sync(self) -> None:
        with self._io_lock:
            self._closed = True
            spool_file = self._file
            self._file = None
            if spool_file is not None:
                spool_file.close()

    async def write(self, chunk: bytes) -> None:
        if not chunk or self._closed:
            return
        if not self._rolled:
            if len(self._mem) + len(chunk) <= self._max_memory_bytes:
                self._mem.extend(chunk)
                return
            buffered = bytes(self._mem)
            self._mem.clear()
            self._rolled = True
            await anyio.to_thread.run_sync(self._rollover_and_write_sync, buffered, chunk)
            return

        if not self._pending_write and len(chunk) >= self._write_buffer_bytes:
            await anyio.to_thread.run_sync(self._write_sync, chunk)
            return

        self._pending_write.extend(chunk)
        if len(self._pending_write) >= self._write_buffer_bytes:
            payload = bytes(self._pending_write)
            self._pending_write.clear()
            await anyio.to_thread.run_sync(self._write_sync, payload)

    async def finish_write(self) -> None:
        if self._closed:
            return
        if not self._rolled:
            self._mem_offset = 0
            return
        pending = bytes(self._pending_write)
        self._pending_write.clear()
        await anyio.to_thread.run_sync(self._finish_write_sync, pending)

    async def read(self, size: int) -> bytes:
        if self._closed:
            return b""
        if not self._rolled:
            if self._mem_offset >= len(self._mem):
                return b""
            end = self._mem_offset + size
            chunk = bytes(self._mem[self._mem_offset : end])
            self._mem_offset = min(end, len(self._mem))
            return chunk
        return await anyio.to_thread.run_sync(self._read_sync, size)

    async def _close_in_thread(self) -> None:
        with contextlib.suppress(Exception):
            await anyio.to_thread.run_sync(self._close_sync)

    async def aclose(self, background_tasks: set[asyncio.Task[None]] | None = None) -> None:
        if not self._rolled:
            self._closed = True
            self._mem.clear()
            self._pending_write.clear()
            return

        self._mem.clear()
        self._pending_write.clear()
        if self._close_task is None:
            loop = asyncio.get_running_loop()
            task = loop.create_task(self._close_in_thread())
            self._close_task = task
            if background_tasks is not None:
                background_tasks.add(task)
                task.add_done_callback(background_tasks.discard)
        await asyncio.shield(self._close_task)


async def _send_busy_response(send: Send, retry_after_sec: int) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 503,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(_BUSY_BODY)).encode("ascii")),
                (b"retry-after", str(retry_after_sec).encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": _BUSY_BODY, "more_body": False})


async def _send_payload_too_large_response(send: Send) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 413,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(_PAYLOAD_TOO_LARGE_BODY)).encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": _PAYLOAD_TOO_LARGE_BODY, "more_body": False})


async def _send_upload_timeout_response(send: Send) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 408,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(_UPLOAD_TIMEOUT_BODY)).encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": _UPLOAD_TIMEOUT_BODY, "more_body": False})


def _should_stage_body(scope: Scope) -> bool:
    """Return True when the HTTP request may carry a body worth staging before compute admission.

    Per RFC 9112 §6.3, HTTP/1.1 requests only carry a message body when ``Transfer-Encoding`` or
    a non-zero ``Content-Length`` is present. HTTP/2 and HTTP/3 may stream request bodies without
    ``Content-Length`` unless ``Content-Length: 0`` is explicitly declared.
    """
    if _header(scope, b"transfer-encoding") is not None:
        return True
    raw_cl = _header(scope, b"content-length")
    if raw_cl is not None:
        try:
            return int(raw_cl.strip()) > 0
        except ValueError:
            return True
    http_version = str(scope.get("http_version") or "1.1")
    return http_version.startswith(("2", "3"))


class _AdmissionGate:
    """Single-loop, bounded-FIFO, timed concurrency gate."""

    def __init__(self, max_concurrent: int, max_queued: int) -> None:
        self.max_concurrent = max_concurrent
        self.max_queued = max_queued
        self.active = 0
        self.waiters: deque[asyncio.Future[None]] = deque()
        # Keep strong references to shielded inner tasks until completion so GC cannot
        # collect a detached worker task before its finally block releases the slot.
        self.background_tasks: set[asyncio.Task[None]] = set()

    async def acquire(self, timeout_sec: float) -> str | None:
        """Acquire an execution slot or return a rejection reason (``queue_full`` / ``queue_timeout``)."""
        if self.active < self.max_concurrent and not self.waiters:
            self.active += 1
            return None

        if len(self.waiters) >= self.max_queued:
            return "queue_full"

        loop = asyncio.get_running_loop()
        waiter: asyncio.Future[None] = loop.create_future()
        self.waiters.append(waiter)
        try:
            await asyncio.wait_for(waiter, timeout=timeout_sec)
            return None
        except TimeoutError:
            if waiter.done() and not waiter.cancelled():
                # Ownership was transferred on the exact tick the timeout fired; hand it back.
                self.release()
            else:
                with contextlib.suppress(ValueError):
                    self.waiters.remove(waiter)
            return "queue_timeout"
        except asyncio.CancelledError:
            if waiter.done() and not waiter.cancelled():
                self.release()
            else:
                with contextlib.suppress(ValueError):
                    self.waiters.remove(waiter)
            raise

    def release(self) -> None:
        """Release an execution slot, transferring it directly to the next FIFO waiter."""
        while self.waiters:
            next_waiter = self.waiters.popleft()
            if not next_waiter.done():
                next_waiter.set_result(None)
                return
        self.active = max(0, self.active - 1)


LANE_HEAVY: Literal["heavy"] = "heavy"
LANE_LIGHT: Literal["light"] = "light"
ApiLane = Literal["heavy", "light"]

# Explicit classification of every registered POST /api/* and /api/v1/* route.
# Memory-intensive subprocess/worker routes stay serialized in the heavy lane;
# low-memory in-process routes run in the light lane. Any unclassified POST /api/*
# path defaults to the heavy lane so new endpoints fail safe on memory.
API_ROUTE_LANES: dict[str, ApiLane] = {
    # Heavy lane: subprocess and worker-backed routes.
    "/ocr": LANE_HEAVY,
    "/compress": LANE_HEAVY,
    "/repair": LANE_HEAVY,
    "/pdf-to-images": LANE_HEAVY,
    "/pdf-to-markdown": LANE_HEAVY,
    "/pdf-to-docx": LANE_HEAVY,
    "/pdf-to-xlsx": LANE_HEAVY,
    "/pdf-to-pptx": LANE_HEAVY,
    "/extract-text": LANE_HEAVY,
    "/docx-to-pdf": LANE_HEAVY,
    "/markdown-to-pdf": LANE_HEAVY,
    "/html-to-pdf": LANE_HEAVY,
    "/compare/text": LANE_HEAVY,
    "/compare/visual": LANE_HEAVY,
    "/redact/detect-pii": LANE_HEAVY,
    "/redact/apply": LANE_HEAVY,
    "/edit/inspect-forms": LANE_HEAVY,
    "/edit/apply": LANE_HEAVY,
    "/metadata/inspect": LANE_HEAVY,
    "/metadata/apply": LANE_HEAVY,
    "/bookmarks/inspect": LANE_HEAVY,
    "/bookmarks/apply": LANE_HEAVY,
    "/flatten": LANE_HEAVY,
    "/nup": LANE_HEAVY,
    "/workflow/run": LANE_HEAVY,
    "/office/merge-docx": LANE_HEAVY,
    "/office/docx-to-images": LANE_HEAVY,
    "/office/xlsx-to-pdf": LANE_HEAVY,
    "/office/pptx-to-pdf": LANE_HEAVY,
    "/office/pptx-to-images": LANE_HEAVY,
    "/office/merge-pptx": LANE_HEAVY,
    # Light lane: low-memory in-process PDF and image routes.
    "/pdf-info": LANE_LIGHT,
    "/protect": LANE_LIGHT,
    "/unlock": LANE_LIGHT,
    "/rotate": LANE_LIGHT,
    "/crop": LANE_LIGHT,
    "/merge": LANE_LIGHT,
    "/split": LANE_LIGHT,
    "/organize": LANE_LIGHT,
    "/resize-pdf": LANE_LIGHT,
    "/watermark": LANE_LIGHT,
    "/add-page-numbers": LANE_LIGHT,
    "/sign": LANE_LIGHT,
    "/images-to-pdf": LANE_LIGHT,
    "/image/compress": LANE_LIGHT,
    "/image/resize": LANE_LIGHT,
    "/image/crop": LANE_LIGHT,
    "/image/convert": LANE_LIGHT,
    "/image/rotate": LANE_LIGHT,
    "/image/watermark": LANE_LIGHT,
    "/image/preview": LANE_LIGHT,
    "/image/metadata/inspect": LANE_LIGHT,
    "/image/metadata/scrub": LANE_LIGHT,
}


def normalize_api_route(path: str) -> str | None:
    """Strip ``/api/v1`` or ``/api`` prefix and trailing slash from an API request path."""
    if path.startswith("/api/v1/"):
        suffix = path[len("/api/v1") :]
    elif path.startswith("/api/"):
        suffix = path[len("/api") :]
    else:
        return None
    normalized = suffix.rstrip("/")
    return normalized or "/"


def classify_api_lane(path: str) -> ApiLane:
    """Return the concurrency lane for an ``/api/*`` path, failing safe to ``heavy``."""
    route = normalize_api_route(path)
    if route is None:
        return LANE_HEAVY
    return API_ROUTE_LANES.get(route, LANE_HEAVY)


class ApiConcurrencyMiddleware:
    """Gate ``/api/`` requests per container across separate heavy and light FIFO lanes.

    Pure ASGI. ``/health``, ``OPTIONS`` preflight requests, read-only ``GET``/``HEAD`` routes
    (e.g. ``/api/v1/ocr/languages``), and all non-``/api/`` static routes mounted at ``/`` bypass
    the gate and stream concurrently on the asyncio event loop.

    Design properties:
    - **Two-lane isolation**: heavy subprocess/worker routes stay serialized (default 1 active,
      2 queued, 60 s timeout) while lightweight in-process routes utilize both vCPUs (default
      2 active, 4 queued, 15 s timeout). Unclassified ``POST /api/*`` routes default to heavy.
    - **Bounded upload staging across both lanes**: admitted ``LANE_HEAVY`` and ``LANE_LIGHT``
      requests (capped at ``max_concurrent_<lane> + max_queued_<lane>`` before reading any bytes)
      stage their request body into an ``_AsyncSpoolBuffer`` (in-memory up to
      ``<lane>_spool_max_size``, rolling over to an anonymous ``TemporaryFile`` in
      ``ensure_tmp_dir()`` on AnyIO worker threads) before acquiring their lane compute slot, so
      slow uploads never stall fast jobs and disk I/O never stalls the asyncio event loop. Excess
      requests fail fast per lane with HTTP ``503`` without reading ``receive()``; oversized or
      stalled uploads fail with ``413`` / ``408`` and release their staged file and ingress slot
      immediately. The staged file is closed at ``replay_receive`` EOF before handlers start
      processing. Staging is bounded by both a per-chunk timeout and an overall deadline, so a
      trickling client cannot hold an ingress slot indefinitely. On Cloud Run ``ensure_tmp_dir()``
      is tmpfs (RAM): worst case is ``max_heavy_ingress + max_light_ingress`` staged bodies
      (32 MiB ceiling each at defaults, rolling over after 1 MiB in-RAM) and spools are closed
      immediately on rejection or replay EOF.
    - **Early slot release on streaming start**: a request's lane slot is released once when
      ``guarded_send`` observes ``http.response.start`` (after compute completes), so slow
      client downloads do not pin compute slots. ``finally`` remains an idempotent fallback.
    - **No import-time loop binding**: asyncio primitives are created lazily per running loop.
    - **Bounded & timed queues**: excess or timed-out requests fail fast per lane with HTTP
      ``503`` and ``Retry-After`` well under Cloud Run's 900 s timeout so clients can retry
      onto a free instance instead of piling up behind a long OCR/``soffice`` job.
    - **Cancellation-safe for sync handlers**: before ``http.response.start``, the inner ASGI
      call stays shielded so an ASGI disconnect/cancellation cannot release the slot until the
      sync threadpool worker and its subprocess exit. Once ``http.response.start`` has released
      the slot, cancellation propagates to abort streaming and trigger temp-file cleanup.
    """

    def __init__(
        self,
        app: ASGIApp,
        max_concurrent: int | None = None,
        max_queued: int | None = None,
        acquire_timeout_sec: float | None = None,
        retry_after_sec: int | None = None,
        *,
        max_concurrent_heavy: int | None = None,
        max_queued_heavy: int | None = None,
        heavy_acquire_timeout_sec: float | None = None,
        max_concurrent_light: int | None = None,
        max_queued_light: int | None = None,
        light_acquire_timeout_sec: float | None = None,
        heavy_upload_chunk_timeout_sec: float | None = None,
        heavy_upload_total_timeout_sec: float | None = None,
        heavy_max_body_bytes: int | None = None,
        heavy_spool_max_size: int = _DEFAULT_SPOOL_MAX_SIZE,
        light_upload_chunk_timeout_sec: float | None = None,
        light_upload_total_timeout_sec: float | None = None,
        light_max_body_bytes: int | None = None,
        light_spool_max_size: int = _DEFAULT_SPOOL_MAX_SIZE,
    ) -> None:
        self.app = app
        heavy_limit = (
            max_concurrent_heavy
            if max_concurrent_heavy is not None
            else (
                max_concurrent if max_concurrent is not None else settings.max_concurrent_heavy_jobs
            )
        )
        heavy_queued = (
            max_queued_heavy
            if max_queued_heavy is not None
            else (max_queued if max_queued is not None else settings.max_queued_heavy_jobs)
        )
        heavy_timeout = (
            heavy_acquire_timeout_sec
            if heavy_acquire_timeout_sec is not None
            else (
                acquire_timeout_sec
                if acquire_timeout_sec is not None
                else settings.api_queue_timeout_sec
            )
        )
        light_limit = (
            settings.max_concurrent_light_jobs
            if max_concurrent_light is None
            else max_concurrent_light
        )
        light_queued = (
            settings.max_queued_light_jobs if max_queued_light is None else max_queued_light
        )
        light_timeout = (
            settings.api_light_queue_timeout_sec
            if light_acquire_timeout_sec is None
            else light_acquire_timeout_sec
        )
        retry_after = settings.api_retry_after_sec if retry_after_sec is None else retry_after_sec

        self.max_concurrent_heavy = max(1, int(heavy_limit))
        self.max_queued_heavy = max(0, int(heavy_queued))
        self.heavy_acquire_timeout_sec = max(0.001, float(heavy_timeout))
        self.max_concurrent_light = max(1, int(light_limit))
        self.max_queued_light = max(0, int(light_queued))
        self.light_acquire_timeout_sec = max(0.001, float(light_timeout))
        self.retry_after_sec = max(1, int(retry_after))
        self.heavy_upload_chunk_timeout_sec = max(
            0.001,
            float(
                _DEFAULT_UPLOAD_CHUNK_TIMEOUT_SEC
                if heavy_upload_chunk_timeout_sec is None
                else heavy_upload_chunk_timeout_sec
            ),
        )
        self.heavy_upload_total_timeout_sec = max(
            0.001,
            float(
                _DEFAULT_UPLOAD_TOTAL_TIMEOUT_SEC
                if heavy_upload_total_timeout_sec is None
                else heavy_upload_total_timeout_sec
            ),
        )
        self.heavy_max_body_bytes = (
            None if heavy_max_body_bytes is None else max(0, int(heavy_max_body_bytes))
        )
        self.heavy_spool_max_size = max(0, int(heavy_spool_max_size))
        self.light_upload_chunk_timeout_sec = max(
            0.001,
            float(
                _DEFAULT_UPLOAD_CHUNK_TIMEOUT_SEC
                if light_upload_chunk_timeout_sec is None
                else light_upload_chunk_timeout_sec
            ),
        )
        self.light_upload_total_timeout_sec = max(
            0.001,
            float(
                _DEFAULT_UPLOAD_TOTAL_TIMEOUT_SEC
                if light_upload_total_timeout_sec is None
                else light_upload_total_timeout_sec
            ),
        )
        self.light_max_body_bytes = (
            None if light_max_body_bytes is None else max(0, int(light_max_body_bytes))
        )
        self.light_spool_max_size = max(0, int(light_spool_max_size))

        self._loop: asyncio.AbstractEventLoop | None = None
        self._heavy_gate: _AdmissionGate | None = None
        self._light_gate: _AdmissionGate | None = None
        self._heavy_ingress: int = 0
        self._light_ingress: int = 0

    @property
    def max_heavy_ingress(self) -> int:
        return self.max_concurrent_heavy + self.max_queued_heavy

    @property
    def max_light_ingress(self) -> int:
        return self.max_concurrent_light + self.max_queued_light

    def _effective_max_body_bytes(self, lane: ApiLane = LANE_HEAVY) -> int:
        # Note: max_total_upload_mb=0 (local experiments only) returns 0 = unbounded
        # staging in both lanes; production sets 30, bounding each staged body to 32 MiB.
        override = self.light_max_body_bytes if lane == LANE_LIGHT else self.heavy_max_body_bytes
        if override is not None:
            return override
        limit_mb = int(settings.max_total_upload_mb)
        if limit_mb <= 0:
            return 0
        return (limit_mb + _STAGING_HEADROOM_MB) * 1024 * 1024

    def _staging_params(self, lane: ApiLane) -> tuple[int, float, float, int]:
        max_bytes = self._effective_max_body_bytes(lane)
        if lane == LANE_LIGHT:
            return (
                max_bytes,
                self.light_upload_chunk_timeout_sec,
                self.light_upload_total_timeout_sec,
                self.light_spool_max_size,
            )
        return (
            max_bytes,
            self.heavy_upload_chunk_timeout_sec,
            self.heavy_upload_total_timeout_sec,
            self.heavy_spool_max_size,
        )

    def _get_gate(self, lane: ApiLane) -> tuple[asyncio.AbstractEventLoop, _AdmissionGate, float]:
        loop = asyncio.get_running_loop()
        if self._loop is not loop or self._heavy_gate is None or self._light_gate is None:
            self._loop = loop
            self._heavy_gate = _AdmissionGate(self.max_concurrent_heavy, self.max_queued_heavy)
            self._light_gate = _AdmissionGate(self.max_concurrent_light, self.max_queued_light)
            self._heavy_ingress = 0
            self._light_ingress = 0
        if lane == LANE_LIGHT:
            return loop, self._light_gate, self.light_acquire_timeout_sec
        return loop, self._heavy_gate, self.heavy_acquire_timeout_sec

    async def _stage_body(
        self,
        scope: Scope,
        receive: Receive,
        lane: ApiLane = LANE_HEAVY,
        background_tasks: set[asyncio.Task[None]] | None = None,
    ) -> tuple[_AsyncSpoolBuffer | None, int, str | None]:
        """Read a request body into an ``_AsyncSpoolBuffer`` before lane compute gating.

        Returns ``(spool, total_bytes, error_reason)`` where ``error_reason`` is one of
        ``None``, ``"payload_too_large"``, ``"upload_timeout"``, or ``"client_disconnect"``.
        """
        max_bytes, chunk_timeout_sec, total_timeout_sec, spool_max_size = self._staging_params(lane)
        if max_bytes > 0 and _header(scope, b"transfer-encoding") is None:
            raw_cl = _header(scope, b"content-length")
            if raw_cl is not None:
                try:
                    if int(raw_cl.strip()) > max_bytes:
                        return None, 0, "payload_too_large"
                except ValueError:
                    pass

        spool = _AsyncSpoolBuffer(max_memory_bytes=spool_max_size)
        total_bytes = 0
        deadline = asyncio.get_running_loop().time() + total_timeout_sec
        try:
            while True:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    await spool.aclose(background_tasks)
                    return None, total_bytes, "upload_timeout"
                try:
                    message = await asyncio.wait_for(
                        receive(),
                        timeout=min(chunk_timeout_sec, remaining),
                    )
                except TimeoutError:
                    await spool.aclose(background_tasks)
                    return None, total_bytes, "upload_timeout"

                msg_type = message.get("type")
                if msg_type == "http.disconnect":
                    await spool.aclose(background_tasks)
                    return None, total_bytes, "client_disconnect"
                if msg_type != "http.request":
                    continue

                chunk = message.get("body") or b""
                if chunk:
                    total_bytes += len(chunk)
                    if max_bytes > 0 and total_bytes > max_bytes:
                        await spool.aclose(background_tasks)
                        return None, total_bytes, "payload_too_large"
                    await spool.write(chunk)

                if not message.get("more_body", False):
                    break

            await spool.finish_write()
            return spool, total_bytes, None
        except BaseException:
            with contextlib.suppress(Exception):
                await spool.aclose(background_tasks)
            raise

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = (scope.get("method") or "").upper()
        if method in ("OPTIONS", "GET", "HEAD") or not path.startswith("/api/"):
            await self.app(scope, receive, send)
            return

        lane = classify_api_lane(path)
        loop, gate, timeout_sec = self._get_gate(lane)

        spool: _AsyncSpoolBuffer | None = None
        staged_bytes = 0
        ingress_acquired = False
        ingress_released = False

        def release_ingress_once() -> None:
            nonlocal ingress_released
            if ingress_acquired and not ingress_released:
                ingress_released = True
                if lane == LANE_LIGHT:
                    self._light_ingress = max(0, self._light_ingress - 1)
                else:
                    self._heavy_ingress = max(0, self._heavy_ingress - 1)

        spool_closed = False

        async def close_spool_once() -> None:
            nonlocal spool_closed
            if spool is not None and not spool_closed:
                spool_closed = True
                with contextlib.suppress(Exception):
                    await spool.aclose(gate.background_tasks)

        current_ingress = self._light_ingress if lane == LANE_LIGHT else self._heavy_ingress
        max_ingress = self.max_light_ingress if lane == LANE_LIGHT else self.max_heavy_ingress
        if current_ingress >= max_ingress:
            concurrency_log.warning(
                "api_concurrency_rejected lane=%s reason=%s path=%s active=%d queued=%d retry_after=%ds",
                lane,
                "queue_full",
                path,
                gate.active,
                len(gate.waiters),
                self.retry_after_sec,
            )
            await _send_busy_response(send, self.retry_after_sec)
            return
        if lane == LANE_LIGHT:
            self._light_ingress += 1
        else:
            self._heavy_ingress += 1
        ingress_acquired = True

        handoff_to_inner = False
        try:
            if _should_stage_body(scope):
                spool, staged_bytes, stage_error = await self._stage_body(
                    scope, receive, lane, gate.background_tasks
                )
                if stage_error is not None:
                    await close_spool_once()
                    release_ingress_once()
                    if stage_error == "payload_too_large":
                        concurrency_log.warning(
                            "api_upload_rejected lane=%s reason=payload_too_large path=%s bytes=%d",
                            lane,
                            path,
                            staged_bytes,
                        )
                        await _send_payload_too_large_response(send)
                    elif stage_error == "upload_timeout":
                        chunk_timeout_sec = (
                            self.light_upload_chunk_timeout_sec
                            if lane == LANE_LIGHT
                            else self.heavy_upload_chunk_timeout_sec
                        )
                        concurrency_log.warning(
                            "api_upload_rejected lane=%s reason=upload_timeout path=%s bytes=%d timeout=%.2fs",
                            lane,
                            path,
                            staged_bytes,
                            chunk_timeout_sec,
                        )
                        await _send_upload_timeout_response(send)
                    return

            rejection = await gate.acquire(timeout_sec)
            if rejection is not None:
                await close_spool_once()
                release_ingress_once()
                concurrency_log.warning(
                    "api_concurrency_rejected lane=%s reason=%s path=%s active=%d queued=%d retry_after=%ds",
                    lane,
                    rejection,
                    path,
                    gate.active,
                    len(gate.waiters),
                    self.retry_after_sec,
                )
                await _send_busy_response(send, self.retry_after_sec)
                return

            detached = False
            released = False

            def release_once() -> None:
                nonlocal released
                if not released:
                    released = True
                    gate.release()
                    release_ingress_once()

            async def guarded_receive() -> Message:
                if detached:
                    return {"type": "http.disconnect"}
                return await receive()

            app_receive: Receive = guarded_receive
            if spool is not None:
                remaining = staged_bytes
                replay_eof = False

                async def replay_receive() -> Message:
                    nonlocal remaining, replay_eof
                    if detached:
                        await close_spool_once()
                        return {"type": "http.disconnect"}
                    if replay_eof:
                        return await guarded_receive()
                    chunk = await spool.read(_REPLAY_CHUNK_SIZE)
                    remaining -= len(chunk)
                    if remaining <= 0 or not chunk:
                        replay_eof = True
                        await close_spool_once()
                        return {"type": "http.request", "body": chunk, "more_body": False}
                    return {"type": "http.request", "body": chunk, "more_body": True}

                app_receive = replay_receive

            async def guarded_send(message: Message) -> None:
                if (
                    message.get("type") == "http.response.start"
                    and int(message.get("status", 200)) >= 200
                ):
                    release_once()
                if detached:
                    return
                await send(message)

            async def _run_inner() -> None:
                try:
                    await self.app(scope, app_receive, guarded_send)
                except BaseException:
                    if detached:
                        # Outer ASGI task already cancelled/disconnected; swallow so Python does
                        # not emit "Task exception was never retrieved" after the worker finishes.
                        return
                    raise
                finally:
                    try:
                        await close_spool_once()
                    finally:
                        release_once()

            inner_task = loop.create_task(_run_inner())
            handoff_to_inner = True
            gate.background_tasks.add(inner_task)
            inner_task.add_done_callback(gate.background_tasks.discard)
            try:
                await asyncio.shield(inner_task)
            except asyncio.CancelledError:
                detached = True
                if released and not inner_task.done():
                    # Compute is finished and the lane slot is already released; cancel streaming
                    # promptly so response cleanup runs without holding open file handles or /tmp.
                    inner_task.cancel()
                raise
        finally:
            if not handoff_to_inner:
                try:
                    await close_spool_once()
                finally:
                    release_ingress_once()


def _compress_gzip_buffer(data: bytes, compresslevel: int) -> bytes:
    comp = zlib.compressobj(compresslevel, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
    return comp.compress(data) + comp.flush()


def _start_gzip_stream(data: bytes, compresslevel: int) -> tuple[Any, bytes]:
    comp = zlib.compressobj(compresslevel, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
    return comp, comp.compress(data)


def _compress_gzip_chunk(compressor: Any, data: bytes, flush: bool) -> bytes:
    out = compressor.compress(data) if data else b""
    if flush:
        out += compressor.flush()
    return out


class SelectiveGzipMiddleware:
    """Pure-ASGI selective gzip compression for dynamic text, JSON, and SVG responses.

    Skips binary/already-compressed media types (PDF, ZIP, raster images, Office XML,
    octet-stream), responses with an existing Content-Encoding (e.g. pre-compressed
    static assets), small payloads (<= minimum_size), HEAD requests, and 1xx/204/304
    status codes. Never adds Content-Length to streamed responses so chunked downloads
    keep bypassing Cloud Run's 32 MiB length-delimited response cap.
    """

    def __init__(self, app: ASGIApp, minimum_size: int = 500, compresslevel: int = 6) -> None:
        self.app = app
        self.minimum_size = minimum_size
        self.compresslevel = compresslevel

    @staticmethod
    def _is_compressible_content_type(content_type: str | None) -> bool:
        if not content_type:
            return False
        media_type = content_type.split(";", 1)[0].strip().lower()
        return (
            media_type == "application/json"
            or media_type.endswith("+json")
            or media_type.startswith("text/")
            or media_type == "image/svg+xml"
            or media_type == "font/ttf"
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        if scope.get("method", "").upper() == "HEAD":
            await self.app(scope, receive, send)
            return

        # Range requests must see the identity representation (a byte range of a
        # gzipped body is meaningless), and servers advertising pathsend-style
        # extensions deliver file bodies outside http.response.body messages —
        # buffering http.response.start here would forward those ahead of the
        # start. Pass both through untouched.
        extensions = scope.get("extensions") or {}
        if "http.response.pathsend" in extensions or "http.response.zerocopysend" in extensions:
            await self.app(scope, receive, send)
            return
        if _header(scope, b"range") is not None:
            await self.app(scope, receive, send)
            return

        if not accepts_gzip(_headers_joined(scope, b"accept-encoding")):
            await self.app(scope, receive, send)
            return

        passthrough = False
        compressing = False
        start_message: Message | None = None
        has_content_length = False
        buffer = bytearray()
        compressor: Any = None

        def _build_compressed_start(
            msg: Message,
            compressed_length: int | None,
        ) -> Message:
            raw_headers = list(msg.get("headers") or [])
            headers: list[tuple[bytes, bytes]] = []
            for key, value in raw_headers:
                lower = key.lower()
                if lower == b"content-length":
                    continue
                if lower == b"etag":
                    tagged = tag_etag(value.decode("latin-1"), "gzip")
                    headers.append((key, tagged.encode("latin-1")))
                    continue
                headers.append((key, value))
            headers.append((b"content-encoding", b"gzip"))
            if compressed_length is not None:
                headers.append((b"content-length", str(compressed_length).encode("ascii")))
            headers = append_vary(headers, b"Accept-Encoding")
            return {**msg, "headers": headers}

        async def send_with_gzip(message: Message) -> None:
            nonlocal passthrough, compressing, start_message, has_content_length, compressor

            msg_type = message.get("type")
            if msg_type == "http.response.start":
                status = int(message.get("status", 200))
                headers = list(message.get("headers") or [])
                header_map: dict[bytes, bytes] = {}
                for k, v in headers:
                    header_map[k.lower()] = v

                if (
                    status < 200
                    or status in (204, 304)
                    or b"content-encoding" in header_map
                    or not self._is_compressible_content_type(
                        header_map.get(b"content-type", b"").decode("latin-1")
                    )
                ):
                    passthrough = True
                    await send(message)
                    return

                raw_cl = header_map.get(b"content-length")
                if raw_cl is not None:
                    try:
                        cl = int(raw_cl.decode("ascii"))
                    except ValueError:
                        cl = None
                    if cl is not None and cl <= self.minimum_size:
                        passthrough = True
                        await send(message)
                        return
                    has_content_length = cl is not None

                start_message = message
                return

            if msg_type != "http.response.body":
                await send(message)
                return

            if passthrough:
                await send(message)
                return

            body = message.get("body", b"") or b""
            more_body = bool(message.get("more_body", False))

            if compressing:
                assert compressor is not None
                if not body and more_body:
                    return
                # Sequential awaits inside send(): at most one AnyIO thread is ever
                # occupied per stream, and send() returning provides backpressure.
                out = await anyio.to_thread.run_sync(
                    _compress_gzip_chunk, compressor, body, not more_body
                )
                if not more_body:
                    compressor = None
                if out or not more_body:
                    await send({"type": "http.response.body", "body": out, "more_body": more_body})
                return

            buffer.extend(body)
            if not more_body:
                assert start_message is not None
                if len(buffer) <= self.minimum_size:
                    passthrough = True
                    await send(start_message)
                    await send(
                        {"type": "http.response.body", "body": bytes(buffer), "more_body": False}
                    )
                    buffer.clear()
                    return

                # Offload single-chunk compression off the event loop.
                compressed = await anyio.to_thread.run_sync(
                    _compress_gzip_buffer, bytes(buffer), self.compresslevel
                )
                buffer.clear()
                compressing = True
                new_length = len(compressed) if has_content_length else None
                await send(_build_compressed_start(start_message, new_length))
                await send({"type": "http.response.body", "body": compressed, "more_body": False})
                return

            if len(buffer) > self.minimum_size:
                assert start_message is not None
                payload = bytes(buffer)
                buffer.clear()
                compressor, out = await anyio.to_thread.run_sync(
                    _start_gzip_stream, payload, self.compresslevel
                )
                compressing = True
                await send(_build_compressed_start(start_message, None))
                if out:
                    await send({"type": "http.response.body", "body": out, "more_body": True})

        await self.app(scope, receive, send_with_gzip)
