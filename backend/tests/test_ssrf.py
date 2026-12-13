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
