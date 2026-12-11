"""Request context: one id, one access line, zero buffering.

Pure ASGI on purpose. ``BaseHTTPMiddleware`` wraps the receive channel, and this app streams
multipart uploads and chunked downloads through it — the earlier token middleware in the
desktop build deadlocked exactly that way.

The id is echoed as ``X-Request-ID`` so a user's screenshot of an error screen maps to a log
line, which is the difference between "it failed" and a diagnosable report.
"""

from __future__ import annotations

import asyncio
from collections import deque
import logging
import time
import uuid
from collections.abc import Awaitable, Callable, MutableMapping
from typing import Any

from app.config import settings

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
            path = "".join(
                ch if " " <= ch <= "~" else "?"
                for ch in scope.get("path", "?")
            )[:512]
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


_BUSY_BODY = b'{"detail":"Server is busy processing another document. Please retry shortly."}'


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
                try:
                    self.waiters.remove(waiter)
                except ValueError:
                    pass
            return "queue_timeout"
        except asyncio.CancelledError:
            if waiter.done() and not waiter.cancelled():
                self.release()
            else:
                try:
                    self.waiters.remove(waiter)
                except ValueError:
                    pass
            raise

    def release(self) -> None:
        """Release an execution slot, transferring it directly to the next FIFO waiter."""
        while self.waiters:
            next_waiter = self.waiters.popleft()
            if not next_waiter.done():
                next_waiter.set_result(None)
                return
        self.active = max(0, self.active - 1)


class ApiConcurrencyMiddleware:
    """Serialize heavy ``/api/`` requests per container with a bounded, timed FIFO queue.

    Pure ASGI so multipart uploads and chunked downloads are never buffered, and queued or
    rejected requests never read multipart bodies before admission. ``/health``, ``OPTIONS``
    preflight requests, and all non-``/api/`` static routes mounted at ``/`` bypass the gate
    and stream concurrently on the asyncio event loop.

    Design properties:
    - **No import-time loop binding**: asyncio primitives are created lazily per running loop.
    - **Bounded & timed queue**: excess or timed-out requests fail fast with HTTP ``503`` and
      ``Retry-After`` well under Cloud Run's 900 s timeout so clients can retry onto a free
      instance instead of piling up behind a long OCR/``soffice`` job.
    - **Cancellation-safe for sync handlers**: heavy routes run in Starlette's threadpool and
      shell out to subprocesses. Once admitted, the inner ASGI call runs inside a shielded task
      whose ``finally`` releases the slot only after the worker thread actually exits, so an
      ASGI disconnect/cancellation cannot admit a second concurrent ``soffice`` process.
    """

    def __init__(
        self,
        app: ASGIApp,
        max_concurrent: int | None = None,
        max_queued: int | None = None,
        acquire_timeout_sec: float | None = None,
        retry_after_sec: int | None = None,
    ) -> None:
        self.app = app
        limit = settings.max_concurrent_api_jobs if max_concurrent is None else max_concurrent
        queued = settings.max_queued_api_jobs if max_queued is None else max_queued
        timeout = settings.api_queue_timeout_sec if acquire_timeout_sec is None else acquire_timeout_sec
        retry_after = settings.api_retry_after_sec if retry_after_sec is None else retry_after_sec

        self.max_concurrent = max(1, int(limit))
        self.max_queued = max(0, int(queued))
        self.acquire_timeout_sec = max(0.001, float(timeout))
        self.retry_after_sec = max(1, int(retry_after))

        self._loop: asyncio.AbstractEventLoop | None = None
        self._gate: _AdmissionGate | None = None

    def _get_gate(self) -> tuple[asyncio.AbstractEventLoop, _AdmissionGate]:
        loop = asyncio.get_running_loop()
        if self._loop is not loop or self._gate is None:
            self._loop = loop
            self._gate = _AdmissionGate(self.max_concurrent, self.max_queued)
        return loop, self._gate

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = (scope.get("method") or "").upper()
        if method == "OPTIONS" or not path.startswith("/api/"):
            await self.app(scope, receive, send)
            return

        loop, gate = self._get_gate()
        rejection = await gate.acquire(self.acquire_timeout_sec)
        if rejection is not None:
            concurrency_log.warning(
                "api_concurrency_rejected reason=%s path=%s active=%d queued=%d retry_after=%ds",
                rejection,
                path,
                gate.active,
                len(gate.waiters),
                self.retry_after_sec,
            )
            await _send_busy_response(send, self.retry_after_sec)
            return

        detached = False

        async def guarded_receive() -> Message:
            if detached:
                return {"type": "http.disconnect"}
            return await receive()

        async def guarded_send(message: Message) -> None:
            if detached:
                return
            await send(message)

        async def _run_inner() -> None:
            try:
                await self.app(scope, guarded_receive, guarded_send)
            except BaseException:
                if detached:
                    # Outer ASGI task already cancelled/disconnected; swallow so Python does
                    # not emit "Task exception was never retrieved" after the worker finishes.
                    return
                raise
            finally:
                gate.release()

        inner_task = loop.create_task(_run_inner())
        gate.background_tasks.add(inner_task)
        inner_task.add_done_callback(gate.background_tasks.discard)
        try:
            await asyncio.shield(inner_task)
        except asyncio.CancelledError:
            detached = True
            raise

