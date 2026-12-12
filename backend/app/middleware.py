"""Request context: one id, one access line, zero buffering.

Pure ASGI on purpose. ``BaseHTTPMiddleware`` wraps the receive channel, and this app streams
multipart uploads and chunked downloads through it — the earlier token middleware in the
desktop build deadlocked exactly that way.

The id is echoed as ``X-Request-ID`` so a user's screenshot of an error screen maps to a log
line, which is the difference between "it failed" and a diagnosable report.
"""

from __future__ import annotations

import logging
import time
import uuid
import zlib
from collections.abc import Awaitable, Callable, MutableMapping
from typing import Any

import anyio

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

access_log = logging.getLogger("yourpdf.access")


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value.decode("latin-1")
    return None


def _headers_joined(scope: Scope, name: bytes) -> str | None:
    values = [
        value.decode("latin-1")
        for key, value in scope.get("headers", [])
        if key.lower() == name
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


def _compress_gzip_buffer(data: bytes, compresslevel: int) -> bytes:
    comp = zlib.compressobj(compresslevel, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
    return comp.compress(data) + comp.flush()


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
                out = compressor.compress(body) if body else b""
                if not more_body:
                    out += compressor.flush()
                if out or not more_body:
                    await send({"type": "http.response.body", "body": out, "more_body": more_body})
                return

            buffer.extend(body)
            if not more_body:
                assert start_message is not None
                if len(buffer) <= self.minimum_size:
                    passthrough = True
                    await send(start_message)
                    await send({"type": "http.response.body", "body": bytes(buffer), "more_body": False})
                    buffer.clear()
                    return

                # Offload the (potentially large) first-buffer compression off the
                # event loop; later chunks are inner-app sized and stay inline.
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
                compressor = zlib.compressobj(self.compresslevel, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
                out = compressor.compress(bytes(buffer))
                buffer.clear()
                compressing = True
                await send(_build_compressed_start(start_message, None))
                if out:
                    await send({"type": "http.response.body", "body": out, "more_body": True})

        await self.app(scope, receive, send_with_gzip)
