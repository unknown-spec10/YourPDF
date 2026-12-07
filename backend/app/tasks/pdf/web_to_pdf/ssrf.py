"""SSRF-safe URL fetcher for WeasyPrint resources.

The fetcher is deliberately opinionated:

* only inline base64 image data URLs, or HTTP(S) images when the caller opts in;
* HTTP(S) hostnames are resolved once, every address must be globally routable, and the
  connection is pinned to that address (no second DNS lookup / rebinding window);
* redirects are followed manually, at most three hops, re-validating scheme, DNS and IP;
* only ports 80 and 443 are reachable (any port made this a port-scanning oracle);
* each asset is capped at 5 MB and each document at 20 remote assets.

Everything here is pure Python and unit-testable without WeasyPrint.
"""

from __future__ import annotations

import base64
import http.client
import ipaddress
import re
import socket
import ssl
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

MAX_ASSET_BYTES = 5 * 1024 * 1024
MAX_REMOTE_ASSETS = 20
MAX_REDIRECTS = 3
TIMEOUT_SEC = 5.0

ALLOWED_DATA_MIMES = (
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/svg+xml",
)
_DATA_URL_RE = re.compile(
    r"^data:(image/(?:png|jpeg|webp|gif|svg\+xml));base64,", re.IGNORECASE | re.DOTALL
)
_REDIRECT_STATUSES = {301, 302, 303, 307, 308}


class SsrfError(ValueError):
    """A resource URL that the renderer must not fetch."""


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
    host_header = (
        host_for_header
        if port == default_port
        else f"{host_for_header}:{port}"
    )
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
        self.sock = socket.create_connection(
            (self._pinned_ip, self.port), self.timeout, self.source_address
        )


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, port: int, pinned_ip: str, **kwargs):
        super().__init__(host, port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        sock = socket.create_connection(
            (self._pinned_ip, self.port), self.timeout, self.source_address
        )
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
        resolver=None,
    ):
        self.allow_remote = bool(allow_remote)
        self.timeout = timeout
        self.max_bytes = max_bytes
        self.max_assets = max_assets
        self._resolver = resolver or socket.getaddrinfo
        self._remote_assets = 0
        # Built on the first HTTPS fetch and reused: create_default_context() re-reads and
        # re-parses the CA bundle, and a document may fetch up to 20 remote images.
        self._ssl_context: ssl.SSLContext | None = None

    def __call__(self, url: str, **kwargs) -> dict:
        if url.startswith("data:"):
            return self._data_url(url)
        return self._remote(url)

    # --- data: -----------------------------------------------------------------------

    def _data_url(self, url: str) -> dict:
        match = _DATA_URL_RE.match(url)
        if not match:
            raise SsrfError(
                "Only base64 PNG, JPEG, WEBP, GIF or SVG data URLs are allowed."
            )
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
        current = url
        parsed = parse_http_url(current, allow_remote=self.allow_remote)

        self._remote_assets += 1
        if self._remote_assets > self.max_assets:
            raise SsrfError("Too many remote images in one document.")

        for hop in range(MAX_REDIRECTS + 1):
            addresses = self._resolve(parsed)
            status, headers, body = self._fetch(parsed, addresses)

            if status in _REDIRECT_STATUSES:
                if hop >= MAX_REDIRECTS:
                    raise SsrfError("Too many redirects while fetching an image.")
                location = headers.get("location")
                if not location:
                    raise SsrfError("Image redirect had no Location header.")
                current = urljoin(current, location)
                # Re-validate before the next hop; this is what stops a redirect to a
                # private address or a non-http scheme.
                parsed = parse_http_url(current, allow_remote=self.allow_remote)
                continue

            if status != 200:
                raise SsrfError(f"Image request returned HTTP {status}.")

            content_type = (headers.get("content-type") or "").split(";")[0].strip().lower()
            if not content_type.startswith("image/"):
                raise SsrfError("Remote resource is not an image.")

            declared = headers.get("content-length")
            if declared:
                try:
                    declared_size = int(declared)
                except ValueError:
                    declared_size = None
                if declared_size is not None and declared_size > self.max_bytes:
                    raise SsrfError("Remote image is too large.")
            if len(body) > self.max_bytes:
                raise SsrfError("Remote image is too large.")

            return {"string": body, "mime_type": content_type}

        raise SsrfError("Too many redirects while fetching an image.")

    def _resolve(self, parsed: HttpUrl) -> list[tuple[int, str]]:
        try:
            infos = self._resolver(
                parsed.host, parsed.port, type=socket.SOCK_STREAM
            )
        except OSError as exc:
            raise SsrfError("Could not resolve the image host.") from exc

        addresses: list[tuple[int, str]] = []
        for family, _type, _proto, _canonname, sockaddr in infos:
            ip = str(sockaddr[0])
            if not is_public_ip(ip):
                raise SsrfError(
                    "Image host resolves to a private or special-purpose address."
                )
            pair = (family, ip)
            if pair not in addresses:
                addresses.append(pair)
        if not addresses:
            raise SsrfError("Image host did not resolve to an address.")
        return addresses

    def _fetch(
        self,
        parsed: HttpUrl,
        addresses: list[tuple[int, str]],
    ) -> tuple[int, dict[str, str], bytes]:
        last_error: OSError | None = None
        for _family, ip in addresses:
            connection = self._connection(parsed, ip)
            try:
                connection.request(
                    "GET",
                    parsed.path,
                    headers={
                        "Host": parsed.host_header,
                        "User-Agent": "YourPDF/1.0",
                        "Accept": "image/*,*/*;q=0.1",
                        "Connection": "close",
                    },
                )
                response = connection.getresponse()
                headers = {
                    str(name).lower(): str(value)
                    for name, value in response.getheaders()
                }
                if response.status in _REDIRECT_STATUSES:
                    return response.status, headers, b""
                body = response.read(self.max_bytes + 1)
                return response.status, headers, body
            except OSError as exc:
                last_error = exc
            finally:
                try:
                    connection.close()
                except Exception:
                    pass

        raise SsrfError("Could not connect to the image host.") from last_error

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
            self._ssl_context = ssl.create_default_context()
        return self._ssl_context


def safe_url_fetcher(allow_remote_images: bool = False) -> SafeUrlFetcher:
    """Return a per-document fetcher. A new instance resets the remote-asset counter."""
    return SafeUrlFetcher(allow_remote=allow_remote_images)
