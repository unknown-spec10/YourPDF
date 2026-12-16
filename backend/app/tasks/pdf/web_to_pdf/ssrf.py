"""SSRF-safe URL fetcher for WeasyPrint resources and public HTML/CSS pages.

The fetcher is deliberately opinionated:

* inline base64 image data URLs, HTTP(S) images when the caller opts in, and public
  HTTP(S) HTML documents plus bounded linked CSS stylesheets for URL conversion;
* HTTP(S) hostnames are resolved once, every address must be globally routable, and the
  connection is pinned to that address (no second DNS lookup / rebinding window);
* redirects are followed manually, at most three hops, re-validating scheme, DNS and IP;
* only ports 80 and 443 are reachable (any port made this a port-scanning oracle);
* each image/HTML document is capped at 5 MB, each document at 20 remote images, and
  URL conversions at 10 linked stylesheets of 1 MB each.

Everything here is pure Python and unit-testable without WeasyPrint.
"""

from __future__ import annotations

import base64
import concurrent.futures
import contextlib
import http.client
import ipaddress
import re
import socket
import ssl
import threading
import zlib
from collections.abc import Iterable
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

from app.errors import InvalidRequest
from app.limits import WEB_CONTENT_MAX_MB

MAX_ASSET_BYTES = 5 * 1024 * 1024
MAX_HTML_BYTES = WEB_CONTENT_MAX_MB * 1024 * 1024
MAX_REMOTE_ASSETS = 20
MAX_STYLESHEETS = 10
MAX_STYLESHEET_BYTES = 1 * 1024 * 1024
MAX_REDIRECTS = 3
TIMEOUT_SEC = 5.0
MAX_URL_CHARS = 8192

_DATA_URL_RE = re.compile(
    r"^data:(image/(?:png|jpeg|webp|gif|svg\+xml));base64,", re.IGNORECASE | re.DOTALL
)
_CHARSET_RE = re.compile(r"charset\s*=\s*['\"]?([A-Za-z0-9._-]+)", re.IGNORECASE)
_REDIRECT_STATUSES = {301, 302, 303, 307, 308}
_HTML_MIME_TYPES = frozenset({"text/html", "application/xhtml+xml"})
_CSS_MIME_TYPES = frozenset({"text/css"})
_READ_CHUNK_BYTES = 16 * 1024
_REDIRECT_DRAIN_BYTES = 4 * 1024
_MAX_IDLE_CONNS_PER_KEY = 8


class SsrfError(ValueError):
    """A resource URL that the renderer must not fetch."""


def validate_public_http_url(url: str) -> HttpUrl:
    """Pure syntax/scheme/port validation for router-side URL checks (no DNS/network I/O)."""
    if len(url) > MAX_URL_CHARS:
        raise InvalidRequest(f"URL must be at most {MAX_URL_CHARS} characters.")
    try:
        parsed = parse_http_url(url, allow_remote=True)
    except SsrfError as exc:
        raise InvalidRequest(str(exc)) from exc
    # Fast-fail IP literals router-side: a private/reserved literal would otherwise be
    # rejected only after spawning the heavy worker's resolver.
    try:
        ipaddress.ip_address(parsed.host)
    except ValueError:
        return parsed
    if not is_public_ip(parsed.host):
        raise InvalidRequest("URL host is a private or special-purpose address.")
    return parsed


def _decode_text(body: bytes, content_type_header: str) -> str:
    match = _CHARSET_RE.search(content_type_header or "")
    encoding = match.group(1).strip() if match else "utf-8"
    try:
        return body.decode(encoding, errors="replace")
    except LookupError:
        return body.decode("utf-8", errors="replace")


def is_public_ip(value: str) -> bool:
    """True only for globally routable, non-special-purpose addresses."""
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False

    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped

    return (
        address.is_global
        and not address.is_private
        and not address.is_loopback
        and not address.is_link_local
        and not address.is_multicast
        and not address.is_reserved
        and not address.is_unspecified
    )


@dataclass(frozen=True)
class HttpUrl:
    scheme: str
    host: str
    port: int
    path: str
    host_header: str


def parse_http_url(url: str, *, allow_remote: bool) -> HttpUrl:
    """Validate an HTTP(S) resource URL and return the pieces needed to fetch it."""
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise SsrfError("Invalid resource URL.") from exc

    scheme = (parts.scheme or "").lower()
    if scheme not in {"http", "https"}:
        raise SsrfError("Only http(s) resources are supported.")
    if not allow_remote:
        raise SsrfError("Remote images are disabled for this document.")
    if parts.username or parts.password:
        raise SsrfError("Resource URLs with credentials are not allowed.")

    hostname = (parts.hostname or "").strip().rstrip(".")
    if not hostname:
        raise SsrfError("Resource URL has no host.")

    try:
        port = parts.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise SsrfError("Resource URL has an invalid port.") from exc
    if not (1 <= port <= 65535):
        raise SsrfError("Resource URL has an invalid port.")
    if port not in (80, 443):
        # Any port turned the image fetcher into a slow port-scanning oracle against
        # arbitrary public hosts from this instance's egress address. Web images live on
        # 80/443; anything else is refused with a message that says so.
        raise SsrfError("Image URLs must use port 80 or 443.")

    try:
        ipaddress.ip_address(hostname)
        ascii_host = hostname
    except ValueError:
        try:
            ascii_host = hostname.encode("idna").decode("ascii")
        except UnicodeError as exc:
            raise SsrfError("Resource URL has an invalid host.") from exc

    default_port = 443 if scheme == "https" else 80
    host_for_header = f"[{ascii_host}]" if ":" in ascii_host else ascii_host
    host_header = host_for_header if port == default_port else f"{host_for_header}:{port}"
    path = parts.path or "/"
    if parts.query:
        path = f"{path}?{parts.query}"

    return HttpUrl(
        scheme=scheme,
        host=ascii_host,
        port=port,
        path=path,
        host_header=host_header,
    )


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host: str, port: int, pinned_ip: str, **kwargs):
        super().__init__(host, port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        sock = socket.create_connection(
            (self._pinned_ip, self.port), self.timeout, self.source_address
        )
        with contextlib.suppress(OSError):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.sock = sock


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, port: int, pinned_ip: str, **kwargs):
        super().__init__(host, port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        sock = socket.create_connection(
            (self._pinned_ip, self.port), self.timeout, self.source_address
        )
        with contextlib.suppress(OSError):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if self._tunnel_host:
            self.sock = sock
            self._tunnel()
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class SafeUrlFetcher:
    """Callable with WeasyPrint's ``url_fetcher`` signature."""

    def __init__(
        self,
        allow_remote: bool = False,
        *,
        timeout: float = TIMEOUT_SEC,
        max_bytes: int = MAX_ASSET_BYTES,
        max_assets: int = MAX_REMOTE_ASSETS,
        max_html_bytes: int = MAX_HTML_BYTES,
        max_stylesheets: int = MAX_STYLESHEETS,
        max_stylesheet_bytes: int = MAX_STYLESHEET_BYTES,
        resolver=None,
    ):
        self.allow_remote = bool(allow_remote)
        self.timeout = timeout
        self.max_bytes = max_bytes
        self.max_assets = max_assets
        self.max_html_bytes = max_html_bytes
        self.max_stylesheets = max_stylesheets
        self.max_stylesheet_bytes = max_stylesheet_bytes
        self._resolver = resolver or socket.getaddrinfo
        self._remote_assets = 0
        self._remote_stylesheets = 0
        self._counter_lock = threading.Lock()
        # Built on the first HTTPS fetch and reused: create_default_context() re-reads and
        # re-parses the CA bundle, and a document may fetch up to 20 remote images.
        self._ssl_context: ssl.SSLContext | None = None
        self._ssl_lock = threading.Lock()
        # Per-document DNS cache with single-flight deduplication across worker threads.
        self._dns_lock = threading.Lock()
        self._dns_cache: dict[tuple[str, int], tuple[tuple[int, str], ...]] = {}
        self._dns_inflight: dict[tuple[str, int], threading.Event] = {}
        # Per-document keep-alive connection pool keyed by (scheme, host, port, pinned_ip).
        self._pool_lock = threading.Lock()
        self._pool: dict[tuple[str, str, int, str], list[http.client.HTTPConnection]] = {}
        self._closed = False
        # Per-document prefetched remote image results (dict or SsrfError).
        self._prefetch_lock = threading.Lock()
        self._prefetched: dict[str, dict | SsrfError] = {}
        self._prefetch_inflight: set[str] = set()

    def __enter__(self) -> SafeUrlFetcher:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def close(self) -> None:
        """Close all pooled keep-alive sockets for this document fetcher."""
        with self._pool_lock:
            self._closed = True
            pooled_connections = [conn for conns in self._pool.values() for conn in conns]
            self._pool.clear()
        for connection in pooled_connections:
            with contextlib.suppress(Exception):
                connection.close()

    def __call__(self, url: str, **kwargs) -> dict:
        if url.startswith("data:"):
            return self._data_url(url)
        return self._remote(url)

    def fetch_html_document(self, url: str) -> tuple[str, str]:
        """Fetch a public HTML/XHTML webpage safely and return ``(html_text, final_url)``."""
        body, raw_content_type, final_url = self._fetch_with_redirects(
            url,
            allow_remote=True,
            accept="text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            max_bytes=self.max_html_bytes,
            allowed_mime_types=_HTML_MIME_TYPES,
            resource_label="the webpage",
            use_image_fetch=False,
        )
        return _decode_text(body, raw_content_type), final_url

    def fetch_stylesheet(self, url: str) -> tuple[str, str]:
        """Fetch a linked external CSS stylesheet safely and return ``(css_text, final_url)``."""
        with self._counter_lock:
            self._remote_stylesheets += 1
            count = self._remote_stylesheets
        if count > self.max_stylesheets:
            raise SsrfError("Too many external stylesheets in one document.")

        body, raw_content_type, final_url = self._fetch_with_redirects(
            url,
            allow_remote=True,
            accept="text/css,*/*;q=0.1",
            max_bytes=self.max_stylesheet_bytes,
            allowed_mime_types=_CSS_MIME_TYPES,
            resource_label="a stylesheet",
            use_image_fetch=False,
        )
        return _decode_text(body, raw_content_type), final_url

    def _reserve_prefetch_slot(self, url: str) -> bool:
        with self._prefetch_lock:
            if url in self._prefetched or url in self._prefetch_inflight:
                return False
            if len(self._prefetched) + len(self._prefetch_inflight) >= self.max_assets:
                return False
            self._prefetch_inflight.add(url)
            return True

    def _fetch_reserved_image(self, url: str) -> None:
        outcome: dict | SsrfError | None = None
        try:
            try:
                outcome = self._fetch_remote_image(url)
            except SsrfError as exc:
                outcome = exc
            except Exception:
                # Worker-thread failures must replay as SsrfError (400), never propagate raw.
                outcome = SsrfError("Could not fetch the remote image.")
        finally:
            with self._prefetch_lock:
                self._prefetch_inflight.discard(url)
                if outcome is not None:
                    self._prefetched.setdefault(url, outcome)

    def prefetch_image(self, url: str) -> None:
        """Fetch and cache one remote image URL into the document prefetch map.

        Thread-safe and bounded by ``max_assets`` across concurrent callers. Failures are stored
        as ``SsrfError`` instances and replayed only if WeasyPrint actually requests the URL.
        """
        if not self.allow_remote or not url:
            return
        if not self._reserve_prefetch_slot(url):
            return
        self._fetch_reserved_image(url)

    def prefetch_images(self, urls: Iterable[str], *, max_workers: int = 4) -> None:
        """Concurrently prefetch up to ``max_assets`` remote image URLs into the document map.

        Failures are stored as ``SsrfError`` instances and replayed only if WeasyPrint actually
        requests the URL, so unused CSS ``url(...)`` references never cause false failures.
        Accounting note: prefetches are validated fetches bounded by ``max_assets``; a replayed
        success is counted again by ``_remote``'s asset counter, so total validated fetches per
        document stay within 2x ``max_assets`` and every byte still passes the same caps.
        """
        if not self.allow_remote:
            return

        to_fetch: list[str] = []
        with self._prefetch_lock:
            for raw_url in urls:
                if not raw_url:
                    continue
                if raw_url in self._prefetched or raw_url in self._prefetch_inflight:
                    continue
                if len(self._prefetched) + len(self._prefetch_inflight) >= self.max_assets:
                    break
                self._prefetch_inflight.add(raw_url)
                to_fetch.append(raw_url)

        if not to_fetch:
            return

        worker_count = max(1, min(max_workers, len(to_fetch)))
        if worker_count == 1:
            for target_url in to_fetch:
                self._fetch_reserved_image(target_url)
        else:
            try:
                with concurrent.futures.ThreadPoolExecutor(max_workers=worker_count) as executor:
                    futures = [executor.submit(self._fetch_reserved_image, u) for u in to_fetch]
                    for future in futures:
                        future.result()
            except BaseException:
                with self._prefetch_lock:
                    for target_url in to_fetch:
                        self._prefetch_inflight.discard(target_url)
                raise

    # --- data: -----------------------------------------------------------------------

    def _data_url(self, url: str) -> dict:
        match = _DATA_URL_RE.match(url)
        if not match:
            raise SsrfError("Only base64 PNG, JPEG, WEBP, GIF or SVG data URLs are allowed.")
        mime = match.group(1).lower()
        payload = re.sub(r"\s+", "", url[match.end() :])
        if len(payload) > (self.max_bytes * 4 // 3) + 8:
            raise SsrfError("Inline image is too large.")
        try:
            data = base64.b64decode(payload, validate=True)
        except Exception as exc:
            raise SsrfError("Inline image is not valid base64.") from exc
        if not data:
            raise SsrfError("Inline image is empty.")
        if len(data) > self.max_bytes:
            raise SsrfError("Inline image is too large.")
        return {"string": data, "mime_type": mime}

    # --- http(s) ---------------------------------------------------------------------

    def _remote(self, url: str) -> dict:
        parse_http_url(url, allow_remote=self.allow_remote)

        with self._counter_lock:
            self._remote_assets += 1
            count = self._remote_assets
        if count > self.max_assets:
            raise SsrfError("Too many remote images in one document.")

        with self._prefetch_lock:
            cached = self._prefetched.get(url)
        if cached is not None:
            if isinstance(cached, SsrfError):
                raise cached
            return dict(cached)

        return self._fetch_remote_image(url)

    def _fetch_remote_image(self, url: str) -> dict:
        parse_http_url(url, allow_remote=self.allow_remote)
        body, raw_content_type, _final_url = self._fetch_with_redirects(
            url,
            allow_remote=self.allow_remote,
            accept="image/*,*/*;q=0.1",
            max_bytes=self.max_bytes,
            mime_prefix="image/",
            resource_label="an image",
            use_image_fetch=True,
        )
        content_type = raw_content_type.split(";")[0].strip().lower()
        return {"string": body, "mime_type": content_type}

    def _fetch_with_redirects(
        self,
        url: str,
        *,
        allow_remote: bool,
        accept: str,
        max_bytes: int,
        allowed_mime_types: frozenset[str] | None = None,
        mime_prefix: str | None = None,
        resource_label: str,
        use_image_fetch: bool = False,
    ) -> tuple[bytes, str, str]:
        current = url
        parsed = parse_http_url(current, allow_remote=allow_remote)

        for hop in range(MAX_REDIRECTS + 1):
            addresses = self._resolve(parsed)
            if use_image_fetch:
                status, headers, body = self._fetch(parsed, addresses)
            else:
                status, headers, body = self._fetch_http(
                    parsed, addresses, accept=accept, max_bytes=max_bytes
                )

            if status in _REDIRECT_STATUSES:
                if hop >= MAX_REDIRECTS:
                    raise SsrfError(f"Too many redirects while fetching {resource_label}.")
                location = headers.get("location")
                if not location:
                    raise SsrfError(f"Redirect while fetching {resource_label} had no Location.")
                try:
                    current = urljoin(current, location)
                except ValueError as exc:
                    raise SsrfError(
                        f"Redirect while fetching {resource_label} was invalid."
                    ) from exc
                # Re-validate before the next hop; this is what stops a redirect to a
                # private address or a non-http scheme.
                parsed = parse_http_url(current, allow_remote=allow_remote)
                continue

            if status != 200:
                raise SsrfError(f"Request for {resource_label} returned HTTP {status}.")

            raw_content_type = headers.get("content-type") or ""
            content_type = raw_content_type.split(";")[0].strip().lower()
            if mime_prefix is not None and not content_type.startswith(mime_prefix):
                raise SsrfError("Remote resource is not an image.")
            if allowed_mime_types is not None and content_type not in allowed_mime_types:
                allowed_list = ", ".join(sorted(allowed_mime_types))
                raise SsrfError(
                    f"Unsupported content type for {resource_label}: expected {allowed_list}."
                )

            declared = headers.get("content-length")
            if declared:
                try:
                    declared_size = int(declared)
                except ValueError:
                    declared_size = None
                if declared_size is not None and declared_size > max_bytes:
                    raise SsrfError(f"Remote resource ({resource_label}) is too large.")
            if len(body) > max_bytes:
                raise SsrfError(f"Remote resource ({resource_label}) is too large.")

            return body, raw_content_type, current

        raise SsrfError(f"Too many redirects while fetching {resource_label}.")

    def _resolve(self, parsed: HttpUrl) -> list[tuple[int, str]]:
        key = (parsed.host, parsed.port)
        while True:
            with self._dns_lock:
                cached = self._dns_cache.get(key)
                if cached is not None:
                    return list(cached)
                inflight = self._dns_inflight.get(key)
                if inflight is None:
                    inflight = threading.Event()
                    self._dns_inflight[key] = inflight
                    owner = True
                else:
                    owner = False

            if not owner:
                inflight.wait()
                continue

            try:
                try:
                    infos = self._resolver(parsed.host, parsed.port, type=socket.SOCK_STREAM)
                except OSError as exc:
                    raise SsrfError("Could not resolve the target host.") from exc

                addresses: list[tuple[int, str]] = []
                for family, _type, _proto, _canonname, sockaddr in infos:
                    ip = str(sockaddr[0])
                    if not is_public_ip(ip):
                        raise SsrfError(
                            "Target host resolves to a private or special-purpose address."
                        )
                    pair = (family, ip)
                    if pair not in addresses:
                        addresses.append(pair)
                if not addresses:
                    raise SsrfError("Target host did not resolve to an address.")

                with self._dns_lock:
                    self._dns_cache[key] = tuple(addresses)
                return addresses
            finally:
                with self._dns_lock:
                    self._dns_inflight.pop(key, None)
                    inflight.set()

    def _fetch(
        self,
        parsed: HttpUrl,
        addresses: list[tuple[int, str]],
    ) -> tuple[int, dict[str, str], bytes]:
        return self._fetch_http(
            parsed,
            addresses,
            accept="image/*,*/*;q=0.1",
            max_bytes=self.max_bytes,
        )

    def _acquire_connection(
        self, parsed: HttpUrl, pinned_ip: str
    ) -> tuple[http.client.HTTPConnection, bool]:
        key = (parsed.scheme, parsed.host, parsed.port, pinned_ip)
        with self._pool_lock:
            if not self._closed:
                bucket = self._pool.get(key)
                if bucket:
                    return bucket.pop(), True
        return self._connection(parsed, pinned_ip), False

    def _release_connection(
        self,
        key: tuple[str, str, int, str],
        connection: http.client.HTTPConnection,
        *,
        reusable: bool,
    ) -> None:
        if reusable and getattr(connection, "sock", None) is not None:
            with self._pool_lock:
                if not self._closed:
                    bucket = self._pool.setdefault(key, [])
                    if len(bucket) < _MAX_IDLE_CONNS_PER_KEY:
                        bucket.append(connection)
                        return
        with contextlib.suppress(Exception):
            connection.close()

    @staticmethod
    def _parse_content_length(headers: dict[str, str]) -> int | None:
        declared = headers.get("content-length")
        if not declared:
            return None
        try:
            return int(declared)
        except ValueError:
            return None

    @staticmethod
    def _read_response_body(
        response: http.client.HTTPResponse,
        headers: dict[str, str],
        max_bytes: int,
    ) -> bytes:
        content_encoding = (headers.get("content-encoding") or "").strip().lower()
        if content_encoding in ("", "identity"):
            output = bytearray()
            while len(output) <= max_bytes:
                to_read = min(_READ_CHUNK_BYTES, max_bytes - len(output) + 1)
                chunk = response.read(to_read)
                if not chunk:
                    break
                output.extend(chunk)
            return bytes(output)

        if content_encoding in ("gzip", "x-gzip"):
            decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
            allow_raw_deflate_fallback = False
        elif content_encoding == "deflate":
            decompressor = zlib.decompressobj(zlib.MAX_WBITS)
            allow_raw_deflate_fallback = True
        else:
            raise SsrfError(f"Unsupported content encoding: {content_encoding}.")

        compressed_total = 0
        decompressed_total = 0
        output = bytearray()
        first_chunk = True

        try:
            while True:
                to_read = min(_READ_CHUNK_BYTES, max_bytes - compressed_total + 1)
                chunk = response.read(to_read)
                if not chunk:
                    break
                compressed_total += len(chunk)
                if compressed_total > max_bytes:
                    raise SsrfError("Remote resource is too large.")

                data = chunk
                if first_chunk and allow_raw_deflate_fallback:
                    first_chunk = False
                    remaining = max_bytes - decompressed_total
                    try:
                        out = decompressor.decompress(data, remaining + 1)
                    except zlib.error:
                        decompressor = zlib.decompressobj(-zlib.MAX_WBITS)
                        out = decompressor.decompress(data, remaining + 1)
                    decompressed_total += len(out)
                    if decompressed_total > max_bytes:
                        raise SsrfError("Remote resource is too large.")
                    output.extend(out)
                    data = decompressor.unconsumed_tail
                else:
                    first_chunk = False

                while data:
                    remaining = max_bytes - decompressed_total
                    out = decompressor.decompress(data, remaining + 1)
                    decompressed_total += len(out)
                    if decompressed_total > max_bytes:
                        raise SsrfError("Remote resource is too large.")
                    output.extend(out)
                    next_data = decompressor.unconsumed_tail
                    if not next_data or (not out and len(next_data) == len(data)):
                        break
                    data = next_data

            # Flush with a bounds-checked length: an unbounded flush() can transiently
            # expand a pending tail far past max_bytes before the size check runs.
            while True:
                room = max_bytes - decompressed_total + 1
                tail = decompressor.flush(room)
                if not tail:
                    break
                decompressed_total += len(tail)
                if decompressed_total > max_bytes:
                    raise SsrfError("Remote resource is too large.")
                output.extend(tail)
                if len(tail) < room:
                    break
            if not decompressor.eof:
                raise SsrfError("Could not decompress remote resource.")
        except zlib.error as exc:
            raise SsrfError("Could not decompress remote resource.") from exc

        return bytes(output)

    def _fetch_http(
        self,
        parsed: HttpUrl,
        addresses: list[tuple[int, str]],
        *,
        accept: str,
        max_bytes: int,
    ) -> tuple[int, dict[str, str], bytes]:
        accept_encoding = "identity" if accept.startswith("image/") else "gzip, deflate"
        request_headers = {
            "Host": parsed.host_header,
            "User-Agent": "YourPDF/1.0",
            "Accept": accept,
            "Accept-Encoding": accept_encoding,
            "Connection": "keep-alive",
        }
        last_error: Exception | None = None
        for _family, ip in addresses:
            pool_key = (parsed.scheme, parsed.host, parsed.port, ip)
            connection, reused = self._acquire_connection(parsed, ip)
            while True:
                reusable = False
                retry_fresh = False
                try:
                    try:
                        connection.request("GET", parsed.path, headers=request_headers)
                        response = connection.getresponse()
                    except (OSError, http.client.HTTPException) as exc:
                        if reused:
                            # Idle keep-alive socket was closed by the server; retry once fresh.
                            retry_fresh = True
                        else:
                            last_error = exc
                    else:
                        headers = {
                            str(name).lower(): str(value) for name, value in response.getheaders()
                        }
                        conn_header = headers.get("connection", "").lower()
                        server_keeps_alive = (
                            not getattr(response, "will_close", True) and "close" not in conn_header
                        )

                        if response.status in _REDIRECT_STATUSES:
                            if server_keeps_alive and not response.isclosed():
                                with contextlib.suppress(OSError, http.client.HTTPException):
                                    response.read(_REDIRECT_DRAIN_BYTES)
                            reusable = server_keeps_alive and response.isclosed()
                            return response.status, headers, b""

                        if response.status != 200:
                            return response.status, headers, b""

                        declared_size = self._parse_content_length(headers)
                        if declared_size is not None and declared_size > max_bytes:
                            return response.status, headers, b""

                        body = self._read_response_body(response, headers, max_bytes)
                        reusable = (
                            server_keeps_alive and response.isclosed() and len(body) <= max_bytes
                        )
                        return response.status, headers, body
                except (OSError, http.client.HTTPException) as exc:
                    # A garbage origin response surfaces as HTTPException, not OSError; in URL mode
                    # the origin is attacker-controlled, so it must map to SsrfError (400), not 500.
                    last_error = exc
                finally:
                    self._release_connection(pool_key, connection, reusable=reusable)

                if retry_fresh:
                    connection = self._connection(parsed, ip)
                    reused = False
                    continue
                break

        raise SsrfError("Could not connect to the target host.") from last_error

    def _connection(self, parsed: HttpUrl, pinned_ip: str):
        if parsed.scheme == "https":
            return _PinnedHTTPSConnection(
                parsed.host,
                parsed.port,
                pinned_ip,
                timeout=self.timeout,
                context=self._https_context(),
            )
        return _PinnedHTTPConnection(
            parsed.host,
            parsed.port,
            pinned_ip,
            timeout=self.timeout,
        )

    def _https_context(self) -> ssl.SSLContext:
        """One fully verifying context per fetcher.

        A context is safe to share across connections: ``wrap_socket`` for each pinned
        connection passes ``server_hostname``, so SNI and hostname verification stay
        per-connection. Building one still verifies the chain exactly as before.
        """
        if self._ssl_context is None:
            with self._ssl_lock:
                if self._ssl_context is None:
                    self._ssl_context = ssl.create_default_context()
        return self._ssl_context


def safe_url_fetcher(allow_remote_images: bool = False) -> SafeUrlFetcher:
    """Return a per-document fetcher. A new instance resets the remote-asset counter."""
    return SafeUrlFetcher(allow_remote=allow_remote_images)
