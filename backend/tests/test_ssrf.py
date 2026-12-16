from __future__ import annotations

import base64
import http.client
import socket

import pytest

from app.tasks.pdf.web_to_pdf.ssrf import (
    MAX_ASSET_BYTES,
    MAX_HTML_BYTES,
    MAX_STYLESHEET_BYTES,
    MAX_STYLESHEETS,
    SafeUrlFetcher,
    SsrfError,
    is_public_ip,
    parse_http_url,
    safe_url_fetcher,
    validate_public_http_url,
)

PNG_1PX = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
)


def _resolver(mapping):
    def resolve(host, port, **kwargs):
        value = mapping.get(host)
        if value is None:
            raise socket.gaierror("no such host")
        if isinstance(value, str):
            value = [value]
        return [
            (
                socket.AF_INET6 if ":" in ip else socket.AF_INET,
                socket.SOCK_STREAM,
                6,
                "",
                (ip, port),
            )
            for ip in value
        ]

    return resolve


# --- address policy -------------------------------------------------------------------


@pytest.mark.parametrize(
    "value",
    ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"],
)
def test_public_addresses_are_allowed(value):
    assert is_public_ip(value)


@pytest.mark.parametrize(
    "value",
    [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "0.0.0.0",
        "224.0.0.1",
        "192.0.2.1",
        "::1",
        "fe80::1",
        "fc00::1",
        "::ffff:127.0.0.1",
        "not-an-ip",
    ],
)
def test_private_and_special_addresses_are_blocked(value):
    assert not is_public_ip(value)


# --- URL policy -----------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "ftp://example.com/a.png",
        "gopher://example.com/a.png",
        "javascript:alert(1)",
        "about:blank",
    ],
)
def test_non_http_schemes_are_rejected(url):
    with pytest.raises(SsrfError):
        parse_http_url(url, allow_remote=True)


def test_remote_requires_opt_in():
    with pytest.raises(SsrfError):
        parse_http_url("https://example.com/a.png", allow_remote=False)


def test_credentials_are_rejected():
    with pytest.raises(SsrfError):
        parse_http_url("https://user:pass@example.com/a.png", allow_remote=True)


def test_https_default_port_and_host_header():
    parsed = parse_http_url("https://Example.COM/a.png?q=1", allow_remote=True)
    assert parsed.scheme == "https"
    assert parsed.host == "example.com"
    assert parsed.port == 443
    assert parsed.host_header == "example.com"
    assert parsed.path == "/a.png?q=1"


def test_explicit_port_is_kept_in_the_host_header():
    # Only web ports are allowed; a non-default one still appears in the Host header.
    parsed = parse_http_url("http://example.com:443/a.png", allow_remote=True)
    assert parsed.host_header == "example.com:443"


@pytest.mark.parametrize("url", ["http://example.com:8080/a.png", "https://example.com:22/x.png"])
def test_non_web_ports_are_rejected(url):
    """Any port made the fetcher a slow port-scanning oracle; web images live on 80/443."""
    with pytest.raises(SsrfError):
        parse_http_url(url, allow_remote=True)


# --- data: URLs -----------------------------------------------------------------------


def test_data_png_is_allowed():
    fetcher = SafeUrlFetcher(allow_remote=False)
    result = fetcher(f"data:image/png;base64,{PNG_1PX}")
    assert result["mime_type"] == "image/png"
    assert result["string"].startswith(b"\x89PNG")


def test_data_svg_is_allowed():
    payload = base64.b64encode(b'<svg xmlns="http://www.w3.org/2000/svg"></svg>').decode()
    result = SafeUrlFetcher()(f"data:image/svg+xml;base64,{payload}")
    assert result["mime_type"] == "image/svg+xml"


@pytest.mark.parametrize(
    "url",
    [
        f"data:text/html;base64,{base64.b64encode(b'<script>x</script>').decode()}",
        f"data:image/png,{PNG_1PX}",
        "data:image/png;base64,not-base64!!",
        "data:image/png;base64,",
    ],
)
def test_bad_data_urls_are_rejected(url):
    with pytest.raises(SsrfError):
        SafeUrlFetcher()(url)


def test_oversized_data_url_is_rejected():
    payload = base64.b64encode(b"x" * (MAX_ASSET_BYTES + 1)).decode()
    with pytest.raises(SsrfError):
        SafeUrlFetcher()(f"data:image/png;base64,{payload}")


# --- remote policy --------------------------------------------------------------------


def test_remote_disabled_never_resolves():
    def resolver(*args, **kwargs):
        raise AssertionError("DNS must not run when remote images are disabled")

    fetcher = SafeUrlFetcher(allow_remote=False, resolver=resolver)
    with pytest.raises(SsrfError):
        fetcher("https://example.com/a.png")


def _literal_resolver(host, port, **kwargs):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    return [(family, socket.SOCK_STREAM, 6, "", (host, port))]


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "ftp://example.com/a.png",
        "http://127.0.0.1/a.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
    ],
)
def test_fetcher_rejects_blocked_schemes_and_literal_private_hosts(url):
    fetcher = SafeUrlFetcher(allow_remote=True, resolver=_literal_resolver)
    with pytest.raises(SsrfError):
        fetcher(url)


@pytest.mark.parametrize(
    "address",
    ["127.0.0.1", "169.254.169.254", "10.1.2.3", "::1", "::ffff:127.0.0.1"],
)
def test_private_dns_answers_are_rejected(address):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"evil.example": address}),
    )
    with pytest.raises(SsrfError):
        fetcher("http://evil.example/a.png")


def test_every_resolved_address_must_be_public():
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"mixed.example": ["8.8.8.8", "127.0.0.1"]}),
    )
    with pytest.raises(SsrfError):
        fetcher("http://mixed.example/a.png")


def test_redirect_to_private_is_rejected(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"example.com": "8.8.8.8", "127.0.0.1": "127.0.0.1"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch",
        lambda parsed, addresses: (302, {"location": "http://127.0.0.1/latest"}, b""),
    )
    with pytest.raises(SsrfError):
        fetcher("http://example.com/a.png")


def test_redirect_to_file_scheme_is_rejected(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"example.com": "8.8.8.8"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch",
        lambda parsed, addresses: (302, {"location": "file:///etc/passwd"}, b""),
    )
    with pytest.raises(SsrfError):
        fetcher("http://example.com/a.png")


def test_redirect_limit(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"example.com": "8.8.8.8"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch",
        lambda parsed, addresses: (302, {"location": "http://example.com/next"}, b""),
    )
    with pytest.raises(SsrfError):
        fetcher("http://example.com/a.png")


def test_remote_non_image_is_rejected(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"example.com": "8.8.8.8"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch",
        lambda parsed, addresses: (200, {"content-type": "text/html"}, b"<html>"),
    )
    with pytest.raises(SsrfError):
        fetcher("http://example.com/a.png")


def test_remote_content_length_is_checked(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"example.com": "8.8.8.8"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch",
        lambda parsed, addresses: (
            200,
            {"content-type": "image/png", "content-length": str(MAX_ASSET_BYTES + 1)},
            b"x",
        ),
    )
    with pytest.raises(SsrfError):
        fetcher("http://example.com/a.png")


def test_remote_asset_limit(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        resolver=_resolver({"example.com": "8.8.8.8"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch",
        lambda parsed, addresses: (200, {"content-type": "image/png"}, b"\x89PNG"),
    )
    for _ in range(20):
        assert fetcher("http://example.com/a.png")["string"] == b"\x89PNG"
    with pytest.raises(SsrfError):
        fetcher("http://example.com/a.png")


def test_factory_returns_a_fresh_fetcher():
    first = safe_url_fetcher(True)
    second = safe_url_fetcher(True)
    assert first is not second
    assert first.allow_remote is True


# --- HTML document & stylesheet fetching ----------------------------------------------


@pytest.mark.parametrize("content_type", ["text/html; charset=utf-8", "application/xhtml+xml"])
def test_fetch_html_document_accepts_html_and_xhtml(monkeypatch, content_type):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            200,
            {"content-type": content_type},
            b"<html><body><h1>Hello</h1></body></html>",
        ),
    )
    html, final_url = fetcher.fetch_html_document("https://example.com/page")
    assert "<h1>Hello</h1>" in html
    assert final_url == "https://example.com/page"


def test_fetch_html_document_rejects_non_html_content_type(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            200,
            {"content-type": "application/json"},
            b'{"ok":true}',
        ),
    )
    with pytest.raises(SsrfError):
        fetcher.fetch_html_document("https://example.com/api")


def test_fetch_html_document_enforces_size_limit(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            200,
            {"content-type": "text/html", "content-length": str(MAX_HTML_BYTES + 1)},
            b"<html></html>",
        ),
    )
    with pytest.raises(SsrfError):
        fetcher.fetch_html_document("https://example.com/huge")


def test_fetch_html_document_revalidates_redirect_to_private_ip(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34", "169.254.169.254": "169.254.169.254"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            302,
            {"location": "http://169.254.169.254/latest/meta-data/"},
            b"",
        ),
    )
    with pytest.raises(SsrfError):
        fetcher.fetch_html_document("https://example.com/start")


def test_fetch_html_document_returns_final_redirect_url(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"a.example": "93.184.216.34", "b.example": "93.184.216.34"}),
    )

    def fake_fetch(parsed, addresses, *, accept, max_bytes):
        if parsed.host == "a.example":
            return (301, {"location": "https://b.example/docs/index.html"}, b"")
        return (200, {"content-type": "text/html"}, b"<h1>Moved</h1>")

    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch)
    html, final_url = fetcher.fetch_html_document("https://a.example/")
    assert "<h1>Moved</h1>" in html
    assert final_url == "https://b.example/docs/index.html"


def test_fetch_stylesheet_enforces_mime_size_count_and_redirects(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34", "127.0.0.1": "127.0.0.1"}),
    )

    # Non-CSS rejected
    monkeypatch.setattr(
        fetcher,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            200,
            {"content-type": "text/html"},
            b"<html></html>",
        ),
    )
    with pytest.raises(SsrfError):
        fetcher.fetch_stylesheet("https://example.com/not.css")

    # Oversized (> 1 MB) rejected
    fetcher_size = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    monkeypatch.setattr(
        fetcher_size,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            200,
            {"content-type": "text/css"},
            b"a" * (MAX_STYLESHEET_BYTES + 1),
        ),
    )
    with pytest.raises(SsrfError):
        fetcher_size.fetch_stylesheet("https://example.com/big.css")

    # Redirect to private IP rejected
    fetcher_redir = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34", "127.0.0.1": "127.0.0.1"}),
    )
    monkeypatch.setattr(
        fetcher_redir,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            302,
            {"location": "http://127.0.0.1/secret.css"},
            b"",
        ),
    )
    with pytest.raises(SsrfError):
        fetcher_redir.fetch_stylesheet("https://example.com/redir.css")

    # Stylesheet count cap (10 max)
    fetcher_cap = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    monkeypatch.setattr(
        fetcher_cap,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (
            200,
            {"content-type": "text/css; charset=utf-8"},
            b"body { color: #000; }",
        ),
    )
    for i in range(MAX_STYLESHEETS):
        css, final_url = fetcher_cap.fetch_stylesheet(f"https://example.com/s{i}.css")
        assert "color: #000" in css
        assert final_url == f"https://example.com/s{i}.css"
    with pytest.raises(SsrfError):
        fetcher_cap.fetch_stylesheet("https://example.com/s11.css")


def test_validate_public_http_url_translates_errors_to_invalid_request():
    from app.errors import InvalidRequest

    parsed = validate_public_http_url("https://docs.example.com/guide")
    assert parsed.host == "docs.example.com"
    assert parsed.port == 443

    with pytest.raises(InvalidRequest):
        validate_public_http_url("http://example.com:8080/guide")


def test_validate_public_http_url_rejects_overlong_and_private_ip_literals():
    from app.errors import InvalidRequest
    from app.tasks.pdf.web_to_pdf.ssrf import MAX_URL_CHARS

    with pytest.raises(InvalidRequest, match="8192"):
        validate_public_http_url("https://example.com/" + "a" * MAX_URL_CHARS)

    for url in (
        "http://127.0.0.1/admin",
        "http://10.0.0.5/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/",
        "http://[fe80::1]/",
    ):
        with pytest.raises(InvalidRequest, match="private"):
            validate_public_http_url(url)

    # Public IP literals still pass.
    assert validate_public_http_url("http://8.8.8.8/guide").host == "8.8.8.8"


def test_fetch_redirect_with_malformed_location_is_ssrf_error_not_500(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    monkeypatch.setattr(
        fetcher,
        "_fetch_http",
        lambda parsed, addresses, *, accept, max_bytes: (302, {"location": "http://[::1"}, b""),
    )
    with pytest.raises(SsrfError, match="invalid"):
        fetcher.fetch_html_document("https://example.com/start")


def test_fetch_http_garbage_origin_response_is_ssrf_error_not_500(monkeypatch):
    fetcher = SafeUrlFetcher(allow_remote=False)

    class GarbageConnection:
        def request(self, *_args, **_kwargs):
            return None

        def getresponse(self):
            raise http.client.BadStatusLine("this is not an HTTP response")

        def close(self):
            return None

    monkeypatch.setattr(fetcher, "_connection", lambda parsed, ip: GarbageConnection())
    parsed = parse_http_url("https://example.com/", allow_remote=True)
    with pytest.raises(SsrfError, match="connect"):
        fetcher._fetch_http(
            parsed,
            [(socket.AF_INET, "93.184.216.34")],
            accept="text/html",
            max_bytes=1024,
        )


# --- DNS cache, keep-alive pool, compression, and prefetching -------------------------


def _start_local_http_server(handler_cls):
    import http.server
    import threading

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def _bind_fetcher_to_local_server(fetcher: SafeUrlFetcher, server_port: int, monkeypatch):
    from app.tasks.pdf.web_to_pdf.ssrf import _PinnedHTTPConnection

    def local_connection(parsed, pinned_ip):
        return _PinnedHTTPConnection(
            parsed.host,
            server_port,
            "127.0.0.1",
            timeout=fetcher.timeout,
        )

    monkeypatch.setattr(fetcher, "_connection", local_connection)


def test_dns_cache_resolves_once_per_host_port_and_revalidates_redirects(monkeypatch):
    import concurrent.futures
    import threading
    import time

    calls: list[tuple[str, int]] = []
    calls_lock = threading.Lock()
    mapping = {
        "example.com": "93.184.216.34",
        "cdn.example.com": "93.184.216.35",
        "private.example": "127.0.0.1",
    }

    def counting_resolver(host, port, **kwargs):
        time.sleep(0.01)
        with calls_lock:
            calls.append((host, port))
        ip = mapping[host]
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]

    fetcher = SafeUrlFetcher(allow_remote=True, resolver=counting_resolver)

    def fake_fetch_http(parsed, addresses, *, accept, max_bytes):
        if parsed.path == "/to-cdn":
            return (302, {"location": "https://cdn.example.com/ok.html"}, b"")
        if parsed.path == "/to-private":
            return (302, {"location": "http://private.example/secret"}, b"")
        return (200, {"content-type": "text/html"}, b"<h1>ok</h1>")

    monkeypatch.setattr(fetcher, "_fetch_http", fake_fetch_http)

    # Concurrent requests to the same (host, port) must invoke the resolver only once.
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        futures = [
            executor.submit(fetcher.fetch_html_document, f"https://example.com/p{i}")
            for i in range(6)
        ]
        for future in futures:
            assert "<h1>ok</h1>" in future.result()[0]

    assert calls == [("example.com", 443)]

    # Different port on same host resolves separately once.
    fetcher.fetch_html_document("http://example.com/plain")
    assert calls == [("example.com", 443), ("example.com", 80)]

    # Redirect to a new public host resolves and validates that new host.
    html, final_url = fetcher.fetch_html_document("https://example.com/to-cdn")
    assert "<h1>ok</h1>" in html
    assert final_url == "https://cdn.example.com/ok.html"
    assert calls == [("example.com", 443), ("example.com", 80), ("cdn.example.com", 443)]

    # Redirect to a new private host still resolves and is blocked with SsrfError.
    with pytest.raises(SsrfError):
        fetcher.fetch_html_document("https://example.com/to-private")
    assert ("private.example", 80) in calls


def test_keep_alive_pool_reuses_sockets_retries_stale_and_closes_on_exit(monkeypatch):
    import http.server
    import threading

    seen_sockets: set[tuple[str, int]] = set()
    seen_lock = threading.Lock()
    received_connection_headers: list[str] = []

    class KeepAliveHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def do_GET(self):
            with seen_lock:
                seen_sockets.add(self.client_address)
                received_connection_headers.append(self.headers.get("Connection", ""))
            body = f"ok:{self.path}".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return None

    server, _thread = _start_local_http_server(KeepAliveHandler)
    try:
        fetcher = SafeUrlFetcher(
            allow_remote=True,
            resolver=_resolver({"example.com": "93.184.216.34"}),
        )
        _bind_fetcher_to_local_server(fetcher, server.server_port, monkeypatch)

        with fetcher:
            for i in range(4):
                html, _ = fetcher.fetch_html_document(f"http://example.com/page-{i}")
                assert html == f"ok:/page-{i}"

            # All 4 same-origin requests reused one TCP socket.
            assert len(seen_sockets) == 1
            assert all(h.lower() == "keep-alive" for h in received_connection_headers)

            # Simulate server closing the idle pooled socket; next request retries once cleanly.
            pool_key = ("http", "example.com", 80, "93.184.216.34")
            assert len(fetcher._pool[pool_key]) == 1
            pooled_conn = fetcher._pool[pool_key][0]
            pooled_conn.sock.close()

            html, _ = fetcher.fetch_html_document("http://example.com/after-stale")
            assert html == "ok:/after-stale"
            assert len(seen_sockets) == 2

            # Grab reference to the live pooled connection before exiting context manager.
            live_conn = fetcher._pool[pool_key][0]
            assert live_conn.sock is not None

        # Context manager exit closed and cleared all pooled sockets.
        assert fetcher._pool == {}
        assert live_conn.sock is None
    finally:
        server.shutdown()
        server.server_close()


def test_gzip_and_deflate_responses_decode_and_reduce_wire_bytes(monkeypatch):
    import gzip
    import http.server
    import zlib

    raw_html = (
        "<html><body>" + ("<p>Hello compressed world!</p>\n" * 200) + "</body></html>"
    ).encode()
    raw_css = ("body { color: #112233; margin: 12px; }\n" * 200).encode()
    png_bytes = base64.b64decode(PNG_1PX)

    gzip_html = gzip.compress(raw_html)
    zlib_css = zlib.compress(raw_css)
    raw_deflate_comp = zlib.compressobj(level=6, wbits=-zlib.MAX_WBITS)
    raw_deflate_css = raw_deflate_comp.compress(raw_css) + raw_deflate_comp.flush()

    assert len(gzip_html) < len(raw_html)
    assert len(zlib_css) < len(raw_css)
    assert len(raw_deflate_css) < len(raw_css)

    seen_accept_encoding: dict[str, str] = {}

    class CompressionHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            seen_accept_encoding[self.path] = self.headers.get("Accept-Encoding", "")
            if self.path == "/page.html":
                payload, ctype, enc = gzip_html, "text/html; charset=utf-8", "gzip"
            elif self.path == "/zlib.css":
                payload, ctype, enc = zlib_css, "text/css", "deflate"
            elif self.path == "/raw.css":
                payload, ctype, enc = raw_deflate_css, "text/css", "deflate"
            elif self.path == "/img.png":
                payload, ctype, enc = png_bytes, "image/png", None
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            self.send_response(200)
            self.send_header("Content-Type", ctype)
            if enc:
                self.send_header("Content-Encoding", enc)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format, *args):
            return None

    server, _thread = _start_local_http_server(CompressionHandler)
    try:
        with SafeUrlFetcher(
            allow_remote=True,
            resolver=_resolver({"example.com": "93.184.216.34"}),
        ) as fetcher:
            _bind_fetcher_to_local_server(fetcher, server.server_port, monkeypatch)

            html, _ = fetcher.fetch_html_document("http://example.com/page.html")
            assert html == raw_html.decode("utf-8")
            assert "gzip" in seen_accept_encoding["/page.html"]
            assert "deflate" in seen_accept_encoding["/page.html"]

            css1, _ = fetcher.fetch_stylesheet("http://example.com/zlib.css")
            assert css1 == raw_css.decode("utf-8")
            assert "gzip" in seen_accept_encoding["/zlib.css"]

            css2, _ = fetcher.fetch_stylesheet("http://example.com/raw.css")
            assert css2 == raw_css.decode("utf-8")

            img = fetcher("http://example.com/img.png")
            assert img["string"] == png_bytes
            assert seen_accept_encoding["/img.png"] == "identity"
    finally:
        server.shutdown()
        server.server_close()


def test_gzip_bomb_raises_ssrf_error_without_exhausting_memory(monkeypatch):
    import gzip
    import http.server

    # 8 MiB of zeros compresses to ~8 KiB on the wire, well under the 64 KiB cap.
    bomb_payload = gzip.compress(b"\x00" * (8 * 1024 * 1024))
    assert len(bomb_payload) < 32 * 1024

    class BombHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            ctype = "text/css" if self.path.endswith(".css") else "text/html"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(bomb_payload)))
            self.end_headers()
            self.wfile.write(bomb_payload)

        def log_message(self, format, *args):
            return None

    server, _thread = _start_local_http_server(BombHandler)
    try:
        with SafeUrlFetcher(
            allow_remote=False,
            max_html_bytes=64 * 1024,
            max_stylesheet_bytes=64 * 1024,
            resolver=_resolver({"example.com": "93.184.216.34"}),
        ) as fetcher:
            _bind_fetcher_to_local_server(fetcher, server.server_port, monkeypatch)

            with pytest.raises(SsrfError, match="too large"):
                fetcher.fetch_html_document("http://example.com/bomb.html")

            with pytest.raises(SsrfError, match="too large"):
                fetcher.fetch_stylesheet("http://example.com/bomb.css")

            # Aborted connections must not be returned to the pool.
            assert fetcher._pool == {}
    finally:
        server.shutdown()
        server.server_close()


def test_truncated_gzip_response_is_ssrf_error_not_500(monkeypatch):
    import gzip
    import http.server

    full_payload = gzip.compress(b"<html><body>truncated</body></html>")
    truncated_payload = full_payload[: len(full_payload) // 2]

    class TruncatedHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(truncated_payload)))
            self.end_headers()
            self.wfile.write(truncated_payload)

        def log_message(self, format, *args):
            return None

    server, _thread = _start_local_http_server(TruncatedHandler)
    try:
        with SafeUrlFetcher(
            allow_remote=False,
            resolver=_resolver({"example.com": "93.184.216.34"}),
        ) as fetcher:
            _bind_fetcher_to_local_server(fetcher, server.server_port, monkeypatch)
            with pytest.raises(SsrfError, match="decompress"):
                fetcher.fetch_html_document("http://example.com/truncated.html")
    finally:
        server.shutdown()
        server.server_close()


def test_prefetch_images_serves_hits_replays_errors_on_demand_and_enforces_limits(monkeypatch):
    import threading

    png_bytes = base64.b64decode(PNG_1PX)
    fetch_counts: dict[str, int] = {}
    counts_lock = threading.Lock()

    fetcher = SafeUrlFetcher(
        allow_remote=True,
        max_bytes=128,
        max_assets=5,
        resolver=_resolver(
            {
                "example.com": "93.184.216.34",
                "private.example": "127.0.0.1",
            }
        ),
    )

    def fake_fetch(parsed, addresses):
        key = f"{parsed.host}{parsed.path}"
        with counts_lock:
            fetch_counts[key] = fetch_counts.get(key, 0) + 1
        if parsed.path == "/ok.png":
            return (200, {"content-type": "image/png"}, png_bytes)
        if parsed.path == "/redir-private.png":
            return (302, {"location": "http://private.example/secret.png"}, b"")
        if parsed.path == "/wrong-mime.png":
            return (200, {"content-type": "text/html"}, b"<html>not an image</html>")
        if parsed.path == "/oversized.png":
            return (200, {"content-type": "image/png"}, b"x" * 256)
        return (404, {"content-type": "text/plain"}, b"missing")

    monkeypatch.setattr(fetcher, "_fetch", fake_fetch)

    urls = [
        "http://example.com/ok.png",
        "http://example.com/ok.png",  # duplicate
        "http://private.example/direct.png",
        "http://example.com/redir-private.png",
        "http://example.com/wrong-mime.png",
        "http://example.com/oversized.png",
    ]
    # Prefetch must not raise even though 4 URLs fail SSRF/MIME/size checks.
    fetcher.prefetch_images(urls, max_workers=4)

    assert fetch_counts["example.com/ok.png"] == 1
    assert fetch_counts["example.com/redir-private.png"] == 1
    assert fetch_counts["example.com/wrong-mime.png"] == 1
    assert fetch_counts["example.com/oversized.png"] == 1

    # Serving a prefetched image must not trigger a duplicate network fetch.
    result = fetcher("http://example.com/ok.png")
    assert result["string"] == png_bytes
    assert result["mime_type"] == "image/png"
    assert fetch_counts["example.com/ok.png"] == 1

    # Stored SsrfError failures replay when requested (and do not re-fetch).
    for bad_url in (
        "http://private.example/direct.png",
        "http://example.com/redir-private.png",
        "http://example.com/wrong-mime.png",
        "http://example.com/oversized.png",
    ):
        with pytest.raises(SsrfError):
            fetcher(bad_url)

    assert fetch_counts["example.com/redir-private.png"] == 1
    assert fetch_counts["example.com/wrong-mime.png"] == 1
    assert fetch_counts["example.com/oversized.png"] == 1

    # 5 calls already consumed max_assets=5; 6th call hits the asset cap.
    with pytest.raises(SsrfError, match="Too many remote images"):
        fetcher("http://example.com/ok.png")


def test_prefetch_images_single_worker_cleans_up_reservations_on_base_exception(monkeypatch):
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        max_assets=4,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )
    urls = [
        "http://example.com/one.png",
        "http://example.com/two.png",
        "http://example.com/three.png",
    ]

    def interrupt(_url):
        raise KeyboardInterrupt

    monkeypatch.setattr(fetcher, "_fetch_remote_image", interrupt)
    with pytest.raises(KeyboardInterrupt):
        fetcher.prefetch_images(urls, max_workers=1)

    # Every reserved slot must be released, including URLs not reached before the interrupt.
    assert fetcher._prefetch_inflight == set()
    assert fetcher._prefetched == {}

    # A later prefetch must not be blocked by stale inflight entries.
    fetched: list[str] = []
    monkeypatch.setattr(fetcher, "_fetch_remote_image", lambda url: fetched.append(url) or {})
    fetcher.prefetch_images(urls, max_workers=1)
    assert fetched == urls


def test_prefetch_image_single_thread_safe_budget_and_error_replay(monkeypatch):
    import concurrent.futures
    import threading
    import time

    png_bytes = base64.b64decode(PNG_1PX)

    # allow_remote=False must be a strict no-op.
    disabled_calls = 0
    disabled_fetcher = SafeUrlFetcher(
        allow_remote=False,
        resolver=_resolver({"example.com": "93.184.216.34"}),
    )

    def fail_if_called(parsed, addresses):
        nonlocal disabled_calls
        disabled_calls += 1
        return (200, {"content-type": "image/png"}, png_bytes)

    monkeypatch.setattr(disabled_fetcher, "_fetch", fail_if_called)
    disabled_fetcher.prefetch_image("http://example.com/blocked.png")
    assert disabled_calls == 0

    # Concurrent deduplication, max_assets cap, and SsrfError replay.
    fetch_counts: dict[str, int] = {}
    counts_lock = threading.Lock()
    fetcher = SafeUrlFetcher(
        allow_remote=True,
        max_bytes=128,
        max_assets=3,
        resolver=_resolver(
            {
                "example.com": "93.184.216.34",
                "private.example": "127.0.0.1",
            }
        ),
    )

    def fake_fetch(parsed, addresses):
        key = f"{parsed.host}{parsed.path}"
        time.sleep(0.02)
        with counts_lock:
            fetch_counts[key] = fetch_counts.get(key, 0) + 1
        if parsed.path == "/dup.png":
            return (200, {"content-type": "image/png"}, png_bytes)
        if parsed.path == "/redir-private.png":
            return (302, {"location": "http://private.example/secret.png"}, b"")
        if parsed.path == "/wrong-mime.png":
            return (200, {"content-type": "text/html"}, b"<html>nope</html>")
        return (200, {"content-type": "image/png"}, png_bytes)

    monkeypatch.setattr(fetcher, "_fetch", fake_fetch)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        futures = [
            executor.submit(fetcher.prefetch_image, "http://example.com/dup.png"),
            executor.submit(fetcher.prefetch_image, "http://example.com/dup.png"),
            executor.submit(fetcher.prefetch_image, "http://example.com/redir-private.png"),
            executor.submit(fetcher.prefetch_image, "http://example.com/wrong-mime.png"),
        ]
        for fut in futures:
            fut.result()

    # Budget of 3 is now full; additional prefetch_image and prefetch_images must be no-ops.
    fetcher.prefetch_image("http://example.com/over-budget-1.png")
    fetcher.prefetch_images(["http://example.com/over-budget-2.png"], max_workers=2)

    assert fetch_counts == {
        "example.com/dup.png": 1,
        "example.com/redir-private.png": 1,
        "example.com/wrong-mime.png": 1,
    }

    # Replay cached hit and cached SsrfErrors without extra network calls.
    assert fetcher("http://example.com/dup.png")["string"] == png_bytes
    with pytest.raises(SsrfError):
        fetcher("http://example.com/redir-private.png")
    with pytest.raises(SsrfError):
        fetcher("http://example.com/wrong-mime.png")
    assert fetch_counts == {
        "example.com/dup.png": 1,
        "example.com/redir-private.png": 1,
        "example.com/wrong-mime.png": 1,
    }
