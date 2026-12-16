"""Deployment-layer guards: cache policy, API fallback and smoke-case coverage.

These used to be verified only by hand or by a live browser. Each test is cheap enough to
run with the unit suite, so a regression in the single-origin contract is caught here.
"""

import asyncio
import gzip
import inspect
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import anyio
import pytest
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse
from starlette.routing import Mount, Route
from starlette.testclient import TestClient as StarletteClient

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

from app.http_io import STREAM_CHUNK_SIZE, file_response  # noqa: E402
from app.middleware import (  # noqa: E402
    SelectiveGzipMiddleware,
    _compress_gzip_chunk,
    _start_gzip_stream,
    negotiate_encoding,
)
from app.tasks.common import FileArtifact  # noqa: E402
from web.serve import (  # noqa: E402
    PrecompressedStaticFiles,
    RscPrefetchRewriteMiddleware,
    StaticCacheHeadersMiddleware,
    prune_tmp,
)


def drive(middleware, path, handler=None):
    async def ok(request):
        result = (handler or (lambda r: PlainTextResponse("ok")))(request)
        return await result if inspect.isawaitable(result) else result

    inner = Starlette(routes=[Route("/{rest:path}", ok)])
    return StarletteClient(middleware(inner)).get(path)


def test_cache_middleware_3xx_and_upstream_policy():
    """3xx gets the path's policy; an upstream Cache-Control is replaced, not duplicated."""

    async def upstream(request):
        response = PlainTextResponse("ok", status_code=304)
        response.headers["Cache-Control"] = "public, max-age=999"
        return response

    async def upstream_error(request):
        return PlainTextResponse(
            "gone", status_code=404, headers={"Cache-Control": "public, max-age=999"}
        )

    assert (
        drive(StaticCacheHeadersMiddleware, "/tools/", upstream).headers["cache-control"]
        == "no-cache"
    )
    error = drive(StaticCacheHeadersMiddleware, "/missing", upstream_error)
    assert error.headers["cache-control"] == "no-store"
    assert len(error.headers.get_list("cache-control")) == 1


def _static_client(out_dir: Path) -> StarletteClient:
    static = StaticFiles(directory=str(out_dir), html=True)
    app_with_middleware = StaticCacheHeadersMiddleware(
        RscPrefetchRewriteMiddleware(static, out_dir=out_dir)
    )
    return StarletteClient(app_with_middleware)


def test_rsc_prefetch_dot_form_hit_is_preserved(tmp_path):
    """When the exact dot-form file exists on disk, keep the original path without rewriting."""
    dot_file = tmp_path / "tools" / "__next.tools.__PAGE__.txt"
    dot_file.parent.mkdir(parents=True)
    dot_file.write_text("dot-form-payload", encoding="utf-8")

    # Verify against echo app that scope['path'] is preserved verbatim.
    async def echo(request):
        return PlainTextResponse(request.scope["path"])

    inner = Starlette(routes=[Route("/{rest:path}", echo)])
    echo_client = StarletteClient(RscPrefetchRewriteMiddleware(inner, out_dir=tmp_path))
    assert (
        echo_client.get("/tools/__next.tools.__PAGE__.txt").text
        == "/tools/__next.tools.__PAGE__.txt"
    )

    # Verify end-to-end with StaticFiles + StaticCacheHeadersMiddleware.
    resp = _static_client(tmp_path).get("/tools/__next.tools.__PAGE__.txt")
    assert resp.status_code == 200
    assert resp.text == "dot-form-payload"
    assert resp.headers["content-type"].startswith("text/plain")
    assert resp.headers["cache-control"] == "no-cache"


def test_rsc_prefetch_nested_hit_is_rewritten(tmp_path):
    """When only the nested /x/__next.x/__PAGE__.txt exists on disk, rewrite the dot-form request."""
    nested_file = tmp_path / "tools" / "__next.tools" / "__PAGE__.txt"
    nested_file.parent.mkdir(parents=True)
    nested_file.write_text("nested-payload", encoding="utf-8")

    resp = _static_client(tmp_path).get("/tools/__next.tools.__PAGE__.txt")
    assert resp.status_code == 200
    assert resp.text == "nested-payload"
    assert resp.headers["content-type"].startswith("text/plain")
    assert resp.headers["cache-control"] == "no-cache"


def test_rsc_prefetch_missing_txt_returns_lightweight_plain_text_404(tmp_path):
    """Missing __next.*.txt segments return a tiny text/plain 404 instead of 404.html."""
    (tmp_path / "404.html").write_text(
        "<!doctype html><html><body>" + ("x" * 2048) + "</body></html>", encoding="utf-8"
    )
    tools_dir = tmp_path / "tools"
    tools_dir.mkdir(parents=True)
    (tools_dir / "__next._tree.txt").write_text("tree-payload", encoding="utf-8")
    (tools_dir / "__next.tools.txt").write_text("tools-payload", encoding="utf-8")

    client = _static_client(tmp_path)

    for missing_path in (
        "/tools/__next.tools.__PAGE__.txt",
        "/merge/__next.merge.__PAGE__.txt",
        "/how-it-works/__next.how-it-works.__PAGE__.txt",
        "/tools/__next.missing.txt",
    ):
        resp = client.get(missing_path)
        assert resp.status_code == 404
        assert resp.headers["content-type"].startswith("text/plain")
        assert len(resp.content) < 64
        assert resp.headers["cache-control"] == "no-store"

    # Valid RSC payloads still serve 200 text/plain with Cache-Control: no-cache.
    for valid_path, expected in (
        ("/tools/__next._tree.txt", "tree-payload"),
        ("/tools/__next.tools.txt", "tools-payload"),
    ):
        resp = client.get(valid_path)
        assert resp.status_code == 200
        assert resp.text == expected
        assert resp.headers["content-type"].startswith("text/plain")
        assert resp.headers["cache-control"] == "no-cache"


def test_non_rsc_missing_route_falls_back_to_404_html(tmp_path):
    """Unknown non-RSC page routes still receive StaticFiles' styled 404.html."""
    html_404 = "<!doctype html><html><body>Page Not Found</body></html>"
    (tmp_path / "404.html").write_text(html_404, encoding="utf-8")

    resp = _static_client(tmp_path).get("/does-not-exist")
    assert resp.status_code == 404
    assert resp.headers["content-type"].startswith("text/html")
    assert resp.text == html_404
    assert resp.headers["cache-control"] == "no-store"


def _call_asgi(app, path: str) -> tuple[int, dict[bytes, bytes], bytes]:
    """Invoke an ASGI app directly with an unnormalized scope['path']."""
    status = 0
    headers: dict[bytes, bytes] = {}
    body = bytearray()

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = int(message["status"])
            headers.update({k.lower(): v for k, v in message.get("headers", [])})
        elif message["type"] == "http.response.body":
            body.extend(message.get("body", b""))

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": b"",
        "headers": [],
    }
    asyncio.run(app(scope, receive, send))
    return status, headers, bytes(body)


def test_rsc_prefetch_blocks_directory_traversal(tmp_path):
    """Traversal outside OUT_DIR must be blocked even without HTTP client normalization."""
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    secret = tmp_path / "__next.secret.txt"
    secret.write_text("top-secret", encoding="utf-8")

    # Direct ASGI invocation bypasses httpx/StarletteClient URL normalization and ensures
    # RscPrefetchRewriteMiddleware itself rejects '..' segments, backslashes, and null bytes.
    async def sentinel(scope, receive, send):
        resp = PlainTextResponse("inner-reached", status_code=200)
        await resp(scope, receive, send)

    mw = RscPrefetchRewriteMiddleware(sentinel, out_dir=out_dir)
    for raw_traversal in (
        "/../__next.secret.txt",
        "/tools/../../__next.secret.txt",
        "/tools\\../__next.secret.txt",
        "/tools/__next.sec\x00ret.txt",
    ):
        status, headers, body = _call_asgi(mw, raw_traversal)
        assert status == 404, f"expected 404 for {raw_traversal!r}, got {status}"
        assert headers[b"content-type"].startswith(b"text/plain")
        assert headers[b"cache-control"] == b"no-store"
        assert b"inner-reached" not in body
        assert b"top-secret" not in body

    # Percent-encoded '..' reaches the ASGI layer un-collapsed by httpx.
    client = _static_client(out_dir)
    for encoded in (
        "/%2e%2e/__next.secret.txt",
        "/tools/%2e%2e/%2e%2e/__next.secret.txt",
    ):
        resp = client.get(encoded)
        assert resp.status_code == 404
        assert resp.headers["content-type"].startswith("text/plain")
        assert resp.headers["cache-control"] == "no-store"
        assert "top-secret" not in resp.text


def test_rsc_prefetch_blocks_symlink_escape(tmp_path):
    """Symlinks inside OUT_DIR pointing outside OUT_DIR must not be served or rewritten to."""
    out_dir = tmp_path / "out"
    tools_dir = out_dir / "tools"
    nested_dir = tools_dir / "__next.escape"
    nested_dir.mkdir(parents=True)
    secret = tmp_path / "__next.secret.txt"
    secret.write_text("top-secret", encoding="utf-8")

    try:
        (tools_dir / "__next.escape.txt").symlink_to(secret)
        (nested_dir / "__PAGE__.txt").symlink_to(secret)
        (out_dir / "escape_dir").symlink_to(tmp_path, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks unavailable in this environment")

    client = _static_client(out_dir)
    for symlink_path in (
        "/tools/__next.escape.txt",
        "/tools/__next.escape.__PAGE__.txt",
        "/escape_dir/__next.secret.txt",
    ):
        resp = client.get(symlink_path)
        assert resp.status_code == 404
        assert resp.headers["content-type"].startswith("text/plain")
        assert resp.headers["cache-control"] == "no-store"
        assert "top-secret" not in resp.text


def test_rsc_prefetch_uses_startup_index_without_per_request_fs_syscalls(tmp_path, monkeypatch):
    """After startup indexing, RSC checks must not call Path.resolve or Path.is_file per request."""
    out_dir = tmp_path / "out"
    (out_dir / "tools").mkdir(parents=True)
    (out_dir / "tools" / "__next.tools.__PAGE__.txt").write_text("dot-payload", encoding="utf-8")
    (out_dir / "merge" / "__next.merge").mkdir(parents=True)
    (out_dir / "merge" / "__next.merge" / "__PAGE__.txt").write_text(
        "nested-payload", encoding="utf-8"
    )
    secret = tmp_path / "__next.secret.txt"
    secret.write_text("top-secret", encoding="utf-8")

    symlink_created = False
    try:
        (out_dir / "tools" / "__next.escape.txt").symlink_to(secret)
        symlink_created = True
    except OSError:
        pass

    async def echo_path(scope, receive, send):
        resp = PlainTextResponse(scope["path"], status_code=200)
        await resp(scope, receive, send)

    mw = RscPrefetchRewriteMiddleware(echo_path, out_dir=out_dir)

    def fail_fs(*_args, **_kwargs):
        raise AssertionError("unexpected per-request filesystem syscall")

    monkeypatch.setattr(Path, "resolve", fail_fs)
    monkeypatch.setattr(Path, "is_file", fail_fs)

    # Dot-form hit keeps original path.
    status, _headers, body = _call_asgi(mw, "/tools/__next.tools.__PAGE__.txt")
    assert status == 200
    assert body == b"/tools/__next.tools.__PAGE__.txt"

    # Nested-form hit rewrites dot-form request.
    status, _headers, body = _call_asgi(mw, "/merge/__next.merge.__PAGE__.txt")
    assert status == 200
    assert body == b"/merge/__next.merge/__PAGE__.txt"

    # Missing segment returns lightweight plain-text 404.
    status, headers, body = _call_asgi(mw, "/missing/__next.missing.__PAGE__.txt")
    assert status == 404
    assert headers[b"content-type"].startswith(b"text/plain")
    assert headers[b"cache-control"] == b"no-store"

    # Traversal and symlink escapes remain blocked without touching the filesystem.
    for blocked in (
        "/../__next.secret.txt",
        "/tools\\../__next.secret.txt",
        "/tools/__next.sec\x00ret.txt",
    ):
        status, headers, _body = _call_asgi(mw, blocked)
        assert status == 404
        assert headers[b"cache-control"] == b"no-store"

    if symlink_created:
        status, headers, _body = _call_asgi(mw, "/tools/__next.escape.txt")
        assert status == 404
        assert headers[b"cache-control"] == b"no-store"


def test_rsc_prefetch_handles_missing_out_dir_at_startup(tmp_path, monkeypatch):
    """API-only boot with a missing out_dir must initialize cleanly without raising."""
    missing_dir = tmp_path / "does-not-exist"

    async def ok(scope, receive, send):
        resp = PlainTextResponse("ok", status_code=200)
        await resp(scope, receive, send)

    mw = RscPrefetchRewriteMiddleware(ok, out_dir=missing_dir)

    def fail_fs(*_args, **_kwargs):
        raise AssertionError("unexpected per-request filesystem syscall")

    monkeypatch.setattr(Path, "resolve", fail_fs)
    monkeypatch.setattr(Path, "is_file", fail_fs)

    status, headers, _body = _call_asgi(mw, "/tools/__next.tools.__PAGE__.txt")
    assert status == 404
    assert headers[b"content-type"].startswith(b"text/plain")

    status, _headers, body = _call_asgi(mw, "/health")
    assert status == 200
    assert body == b"ok"


def test_api_fallback_keeps_the_api_json():
    from app.main import app

    client = TestClient(app)
    method_mismatch = client.get("/api/v1/compress")
    assert method_mismatch.status_code == 405
    assert "POST" in method_mismatch.headers["allow"]
    assert method_mismatch.headers["content-type"].startswith("application/json")

    unknown = client.get("/api/definitely-not-a-route")
    assert unknown.status_code == 404
    assert unknown.headers["content-type"].startswith("application/json")
    assert not unknown.text.lstrip().startswith("<!")


def test_prune_tmp_removes_only_upload_and_output_debris(tmp_path, monkeypatch):
    from app.storage import tmp_root

    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))
    assert Path(tmp_root()) == tmp_path
    keep = tmp_path / "keep.pdf"
    keep.write_bytes(b"keep")
    for name in ("upload_a.pdf", "output_b.zip"):
        (tmp_path / name).write_bytes(b"debris")

    prune_tmp()

    assert keep.exists()
    assert not (tmp_path / "upload_a.pdf").exists()
    assert not (tmp_path / "output_b.zip").exists()


def test_prune_tmp_removes_orphaned_libreoffice_profiles(tmp_path, monkeypatch):
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    profile_a = tmp_path / "lo-12345"
    (profile_a / "user" / "config").mkdir(parents=True)
    (profile_a / "user" / "config" / "registrymodifications.xcu").write_text(
        "<xml/>", encoding="utf-8"
    )

    profile_b = tmp_path / "lo-abcdef"
    profile_b.mkdir()

    keep_dir = tmp_path / "other_dir"
    keep_dir.mkdir()
    keep_file = tmp_path / "lo-not-a-dir.txt"
    keep_file.write_text("keep", encoding="utf-8")

    prune_tmp()

    assert not profile_a.exists()
    assert not profile_b.exists()
    assert keep_dir.exists()
    assert keep_file.exists()


def test_smoke_covers_every_registered_route():
    """`covered_paths()` existed but nothing called it: a new endpoint could ship unsmoked."""
    from app.main import app
    from web.tests.smoke_endpoints import covered_paths

    covered = {p.replace("/api/v1/", "/api/", 1) for p in covered_paths()}
    routes = {
        route.path.replace("/api/v1/", "/api/", 1)
        for route in app.routes
        if getattr(route, "path", "").startswith("/api/")
        and "POST" in (getattr(route, "methods", None) or set())
    }
    # The protect/unlock pair is a dependent case outside the table but is still covered in
    # the smoke runner; the health endpoint is a GET and is in the table.
    expected = routes | {"/health"}
    missing = sorted(expected - covered)

    assert not missing, f"routes without a smoke case: {missing}"


def _asgi_request(
    asgi_app,
    path: str,
    *,
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    """Invoke an ASGI app directly so raw wire bytes and omitted headers are exact."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": b"",
        "headers": headers or [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }

    status = 500
    resp_headers: dict[str, str] = {}
    body_parts: list[bytes] = []

    first_receive = True
    disconnect_event = asyncio.Event()

    async def receive():
        nonlocal first_receive
        if first_receive:
            first_receive = False
            return {"type": "http.request", "body": b"", "more_body": False}
        await disconnect_event.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = int(message["status"])
            for k, v in message.get("headers", []):
                key = k.decode("latin-1").lower()
                val = v.decode("latin-1")
                resp_headers[key] = f"{resp_headers[key]}, {val}" if key in resp_headers else val
        elif message["type"] == "http.response.body":
            body_parts.append(message.get("body", b""))

    asyncio.run(asgi_app(scope, receive, send))
    return status, resp_headers, b"".join(body_parts)


def test_accept_encoding_negotiation_quality_values():
    assert negotiate_encoding("gzip, deflate, br") == "br"
    assert negotiate_encoding("gzip") == "gzip"
    assert negotiate_encoding("gzip;q=1.0, br;q=0.5") == "gzip"
    assert negotiate_encoding("br;q=0, gzip;q=0.8") == "gzip"
    assert negotiate_encoding("br;q=0, gzip;q=0") is None
    assert negotiate_encoding("identity;q=1.0, gzip;q=0.5") is None
    assert negotiate_encoding("*") == "br"
    assert negotiate_encoding(None) is None
    assert negotiate_encoding("") is None
    assert negotiate_encoding("gzip, br", available=("gzip",)) == "gzip"


def test_precompressed_static_negotiation_etag_and_vary(tmp_path):
    raw_js = ("export const pdfWorkerChunk = 'YourPDF static asset payload';\n" * 80).encode(
        "utf-8"
    )
    gz_js = gzip.compress(raw_js, compresslevel=9)
    # Synthetic brotli payload strictly smaller than gzip for deterministic unit testing.
    br_js = b"\x1b" + b"synthetic-br-payload" * 4
    assert len(br_js) < len(gz_js) < len(raw_js)

    worker = tmp_path / "pdf.worker.min.mjs"
    worker.write_bytes(raw_js)
    (tmp_path / "pdf.worker.min.mjs.gz").write_bytes(gz_js)
    (tmp_path / "pdf.worker.min.mjs.br").write_bytes(br_js)

    static_app = PrecompressedStaticFiles(directory=str(tmp_path), html=True)

    # 1. Prefer br when Accept-Encoding includes both gzip and br.
    status, headers_br, body_br = _asgi_request(
        static_app,
        "/pdf.worker.min.mjs",
        headers=[(b"accept-encoding", b"gzip, br")],
    )
    assert status == 200
    assert headers_br["content-encoding"] == "br"
    assert "accept-encoding" in headers_br["vary"].lower()
    assert headers_br["content-type"].startswith("text/javascript")
    assert body_br == br_js
    assert len(body_br) < len(raw_js) * 0.3

    # 2. Serve .gz when only gzip is accepted.
    status, headers_gz, body_gz = _asgi_request(
        static_app,
        "/pdf.worker.min.mjs",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers_gz["content-encoding"] == "gzip"
    assert "accept-encoding" in headers_gz["vary"].lower()
    assert headers_gz["content-type"].startswith("text/javascript")
    assert body_gz == gz_js
    assert gzip.decompress(body_gz) == raw_js
    assert len(body_gz) < len(raw_js) * 0.3

    # 3. Respect quality values (gzip;q=1.0, br;q=0.5 -> gzip).
    status, headers_q, body_q = _asgi_request(
        static_app,
        "/pdf.worker.min.mjs",
        headers=[(b"accept-encoding", b"gzip;q=1.0, br;q=0.5")],
    )
    assert status == 200
    assert headers_q["content-encoding"] == "gzip"
    assert body_q == gz_js

    # 4. Serve raw identity bytes with Vary: Accept-Encoding when header is omitted.
    status, headers_raw, body_raw = _asgi_request(static_app, "/pdf.worker.min.mjs")
    assert status == 200
    assert "content-encoding" not in headers_raw
    assert "accept-encoding" in headers_raw["vary"].lower()
    assert headers_raw["content-type"].startswith("text/javascript")
    assert body_raw == raw_js

    # 5. Distinct ETags per encoding and safe 304 revalidation.
    etag_br = headers_br["etag"]
    etag_gz = headers_gz["etag"]
    etag_raw = headers_raw["etag"]
    assert len({etag_br, etag_gz, etag_raw}) == 3

    status_304, headers_304, body_304 = _asgi_request(
        static_app,
        "/pdf.worker.min.mjs",
        headers=[
            (b"accept-encoding", b"gzip, br"),
            (b"if-none-match", etag_br.encode("latin-1")),
        ],
    )
    assert status_304 == 304
    assert body_304 == b""
    assert headers_304["etag"] == etag_br
    assert "accept-encoding" in headers_304["vary"].lower()

    # Presenting the br ETag while requesting gzip must NOT return 304.
    status_mismatch, headers_mismatch, body_mismatch = _asgi_request(
        static_app,
        "/pdf.worker.min.mjs",
        headers=[
            (b"accept-encoding", b"gzip"),
            (b"if-none-match", etag_br.encode("latin-1")),
        ],
    )
    assert status_mismatch == 200
    assert headers_mismatch["content-encoding"] == "gzip"
    assert headers_mismatch["etag"] == etag_gz
    assert body_mismatch == gz_js


def test_precompressed_static_range_request_serves_identity(tmp_path):
    """Range must apply to the identity representation, never to encoded bytes."""
    raw_js = ("export const chunk = 'range payload';\n" * 80).encode("utf-8")
    (tmp_path / "chunk.js").write_bytes(raw_js)
    (tmp_path / "chunk.js.gz").write_bytes(gzip.compress(raw_js, compresslevel=9))
    static_app = PrecompressedStaticFiles(directory=str(tmp_path), html=True)

    status, headers, body = _asgi_request(
        static_app,
        "/chunk.js",
        headers=[(b"accept-encoding", b"gzip"), (b"range", b"bytes=0-9")],
    )
    assert status in (200, 206)
    assert "content-encoding" not in headers
    assert body == raw_js[:10] if status == 206 else body == raw_js


def test_precompressed_static_direct_sidecar_request_is_404(tmp_path):
    """GET /asset.js.gz directly must not return gzip bytes as a JS asset."""
    raw_js = b"export const x = 1;\n" * 40
    (tmp_path / "asset.js").write_bytes(raw_js)
    (tmp_path / "asset.js.gz").write_bytes(gzip.compress(raw_js, compresslevel=9))
    static_app = PrecompressedStaticFiles(directory=str(tmp_path), html=True)

    status, _headers, _body = _asgi_request(
        static_app, "/asset.js.gz", headers=[(b"accept-encoding", b"gzip")]
    )
    assert status == 404


def test_precompressed_static_woff2_mime_and_no_runtime_gzip(tmp_path):
    """WOFF2 fonts serve as raw font/woff2 without runtime gzip; unknown extensions stay binary."""
    raw_woff2 = b"wOF2" + (b"\x00\x01\x02\x03\x04\x05\x06\x07" * 200)
    assert len(raw_woff2) > 500
    (tmp_path / "inter.woff2").write_bytes(raw_woff2)

    raw_unknown = b"\x89BIN" + (b"already-compressed-or-binary-bytes" * 40)
    assert len(raw_unknown) > 500
    (tmp_path / "blob.unknownbin").write_bytes(raw_unknown)

    static_app = SelectiveGzipMiddleware(
        PrecompressedStaticFiles(directory=str(tmp_path), html=True)
    )

    status, headers, body = _asgi_request(
        static_app,
        "/inter.woff2",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status == 200
    assert headers["content-type"] == "font/woff2"
    assert "content-encoding" not in headers
    assert body == raw_woff2

    status_bin, headers_bin, body_bin = _asgi_request(
        static_app,
        "/blob.unknownbin",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status_bin == 200
    assert headers_bin["content-type"] == "application/octet-stream"
    assert "content-encoding" not in headers_bin
    assert body_bin == raw_unknown


def test_precompressed_static_uses_startup_index_without_per_request_stat(tmp_path, monkeypatch):
    """Sidecar negotiation must use the startup index and never call os.stat on the event loop."""
    raw_js = ("export const cachedSidecar = 'YourPDF static asset';\n" * 60).encode("utf-8")
    gz_js = gzip.compress(raw_js, compresslevel=9)
    br_js = b"\x1b" + b"synthetic-br-cached" * 4

    js_file = tmp_path / "bundle.js"
    js_file.write_bytes(raw_js)
    (tmp_path / "bundle.js.gz").write_bytes(gz_js)
    (tmp_path / "bundle.js.br").write_bytes(br_js)

    raw_woff2 = b"wOF2" + b"\x00" * 1024
    (tmp_path / "font.woff2").write_bytes(raw_woff2)

    static_app = PrecompressedStaticFiles(directory=str(tmp_path), html=True)

    # Pre-indexed sidecar table is read-only.
    with pytest.raises(TypeError):
        static_app._sidecars["/fake"] = {}  # type: ignore[index]

    js_real = os.path.realpath(js_file)
    js_stat = os.stat(js_real)

    # Full ASGI requests must never stat .br or .gz sidecars per request.
    real_stat = os.stat

    def guard_sidecar_stat(path, *args, **kwargs):
        if os.fspath(path).endswith((".br", ".gz")):
            raise AssertionError(f"unexpected per-request sidecar os.stat: {path!r}")
        return real_stat(path, *args, **kwargs)

    monkeypatch.setattr(os, "stat", guard_sidecar_stat)

    status, headers_br, body_br = _asgi_request(
        static_app,
        "/bundle.js",
        headers=[(b"accept-encoding", b"gzip, br")],
    )
    assert status == 200
    assert headers_br["content-encoding"] == "br"
    assert body_br == br_js

    status_304, _headers_304, body_304 = _asgi_request(
        static_app,
        "/bundle.js",
        headers=[
            (b"accept-encoding", b"gzip, br"),
            (b"if-none-match", headers_br["etag"].encode("latin-1")),
        ],
    )
    assert status_304 == 304
    assert body_304 == b""

    status_empty, headers_empty, body_empty = _asgi_request(
        static_app,
        "/bundle.js",
        headers=[(b"accept-encoding", b"   ")],
    )
    assert status_empty == 200
    assert "content-encoding" not in headers_empty
    assert "accept-encoding" in headers_empty["vary"].lower()
    assert body_empty == raw_js

    status_woff, headers_woff, body_woff = _asgi_request(
        static_app,
        "/font.woff2",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status_woff == 200
    assert "content-encoding" not in headers_woff
    assert body_woff == raw_woff2

    # Direct file_response calls must run zero os.stat calls of any kind.
    def fail_all_stat(*_args, **_kwargs):
        raise AssertionError("unexpected os.stat call inside file_response")

    monkeypatch.setattr(os, "stat", fail_all_stat)
    for headers in (
        [(b"accept-encoding", b"gzip, br")],
        [(b"accept-encoding", b"gzip")],
        [(b"accept-encoding", b"")],
        [],
        [(b"accept-encoding", b"gzip"), (b"range", b"bytes=0-9")],
    ):
        scope = {"type": "http", "headers": headers}
        resp = static_app.file_response(js_real, js_stat, scope)
        assert resp.status_code == 200


def test_precompressed_static_skips_symlink_sidecars_and_missing_dirs(tmp_path):
    """Startup indexing skips symlink sidecars and handles empty or missing directories."""
    # Empty directory=None and missing directory with check_dir=False do not crash.
    empty_app = PrecompressedStaticFiles(directory=None, check_dir=False)
    assert len(empty_app._sidecars) == 0

    missing_app = PrecompressedStaticFiles(directory=str(tmp_path / "missing-out"), check_dir=False)
    assert len(missing_app._sidecars) == 0

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    raw_js = b"export const value = 'identity-only';\n" * 40
    (out_dir / "app.js").write_bytes(raw_js)

    external_br = tmp_path / "external.br"
    external_br.write_bytes(b"\x1b" + b"escaped-br" * 4)
    external_gz = tmp_path / "external.gz"
    external_gz.write_bytes(gzip.compress(raw_js, compresslevel=9))

    try:
        (out_dir / "app.js.br").symlink_to(external_br)
        (out_dir / "app.js.gz").symlink_to(external_gz)
    except OSError:
        pytest.skip("symlinks unavailable in this environment")

    static_app = PrecompressedStaticFiles(directory=str(out_dir), html=True)
    assert len(static_app._sidecars) == 0

    status, headers, body = _asgi_request(
        static_app,
        "/app.js",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status == 200
    assert "content-encoding" not in headers
    assert body == raw_js


def test_selective_gzip_range_request_passes_through():
    async def handler(request):
        return PlainTextResponse("x" * 2000)

    inner = Starlette(routes=[Route("/{rest:path}", handler)])
    status, headers, body = _asgi_request(
        SelectiveGzipMiddleware(inner),
        "/notes.txt",
        headers=[(b"accept-encoding", b"gzip"), (b"range", b"bytes=0-9")],
    )
    assert status == 200
    assert "content-encoding" not in headers
    assert body == b"x" * 2000


def test_selective_gzip_pathsend_extension_passes_through_in_order():
    """With pathsend extensions advertised, body delivery bypasses our buffering
    entirely, so message order (start before body) is the inner app's own."""
    messages: list[dict] = []

    async def inner_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [[b"content-type", b"text/plain"]],
            }
        )
        await send({"type": "http.response.body", "body": b"y" * 2000})

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/notes.txt",
        "raw_path": b"/notes.txt",
        "query_string": b"",
        "headers": [(b"accept-encoding", b"gzip")],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
        "extensions": {"http.response.pathsend": {}},
    }

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    asyncio.run(SelectiveGzipMiddleware(inner_app)(scope, receive, send))
    assert [m["type"] for m in messages] == ["http.response.start", "http.response.body"]
    assert messages[1]["body"] == b"y" * 2000


def test_precompressed_static_with_rsc_rewrite_and_cache_middleware(tmp_path):
    """RscPrefetchRewriteMiddleware and StaticCacheHeadersMiddleware work with pre-compressed files."""
    rsc_dir = tmp_path / "tools" / "__next.tools"
    rsc_dir.mkdir(parents=True)
    rsc_raw = ('0:["YourPDF RSC segment payload"]\n' * 60).encode("utf-8")
    rsc_gz = gzip.compress(rsc_raw, compresslevel=9)
    (rsc_dir / "__PAGE__.txt").write_bytes(rsc_raw)
    (rsc_dir / "__PAGE__.txt.gz").write_bytes(rsc_gz)

    html_raw = ("<!doctype html><html><body>YourPDF Tools</body></html>\n" * 40).encode("utf-8")
    html_gz = gzip.compress(html_raw, compresslevel=9)
    (tmp_path / "tools" / "index.html").write_bytes(html_raw)
    (tmp_path / "tools" / "index.html.gz").write_bytes(html_gz)

    inner = Starlette(
        routes=[Mount("/", app=PrecompressedStaticFiles(directory=str(tmp_path), html=True))]
    )
    wrapped = RscPrefetchRewriteMiddleware(
        StaticCacheHeadersMiddleware(SelectiveGzipMiddleware(inner)), out_dir=tmp_path
    )

    # Dotted RSC prefetch URL rewrites to nested __PAGE__.txt and serves pre-compressed .gz.
    status, headers, body = _asgi_request(
        wrapped,
        "/tools/__next.tools.__PAGE__.txt",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers["content-encoding"] == "gzip"
    assert headers["cache-control"] == "no-cache"
    assert headers["content-type"].startswith("text/plain")
    assert "accept-encoding" in headers["vary"].lower()
    assert body == rsc_gz

    # Route HTML document serves pre-compressed .gz with no-cache.
    status_html, headers_html, body_html = _asgi_request(
        wrapped,
        "/tools/",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status_html == 200
    assert headers_html["content-encoding"] == "gzip"
    assert headers_html["cache-control"] == "no-cache"
    assert headers_html["content-type"].startswith("text/html")
    assert body_html == html_gz


def test_selective_gzip_dynamic_json_small_payload_and_head():
    large_payload = {"items": [{"id": i, "label": f"document-page-{i}"} for i in range(60)]}
    raw_large_bytes = json.dumps(large_payload).encode("utf-8")
    assert len(raw_large_bytes) > 500

    async def large_json(request):
        return JSONResponse(large_payload)

    async def small_json(request):
        return JSONResponse({"status": "ok"})

    async def no_content(request):
        return Response(status_code=204)

    async def not_modified(request):
        return Response(status_code=304)

    inner = Starlette(
        routes=[
            Route("/large", large_json, methods=["GET", "HEAD"]),
            Route("/small", small_json),
            Route("/empty", no_content),
            Route("/cached", not_modified),
        ]
    )
    wrapped = SelectiveGzipMiddleware(inner)

    # Large JSON with Accept-Encoding: gzip -> compressed and smaller on the wire.
    status, headers, body = _asgi_request(
        wrapped,
        "/large",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers["content-encoding"] == "gzip"
    assert "accept-encoding" in headers["vary"].lower()
    assert int(headers["content-length"]) == len(body)
    assert len(body) < len(raw_large_bytes) * 0.5
    assert json.loads(gzip.decompress(body)) == large_payload

    # Large JSON without Accept-Encoding -> raw uncompressed.
    status_raw, headers_raw, body_raw = _asgi_request(wrapped, "/large")
    assert status_raw == 200
    assert "content-encoding" not in headers_raw
    assert json.loads(body_raw) == large_payload

    # Small payload (<= 500 bytes) -> bypassed even when client accepts gzip.
    status_small, headers_small, body_small = _asgi_request(
        wrapped,
        "/small",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status_small == 200
    assert "content-encoding" not in headers_small
    assert json.loads(body_small) == {"status": "ok"}

    # HEAD, 204, and 304 are never compressed.
    status_head, headers_head, _ = _asgi_request(
        wrapped,
        "/large",
        method="HEAD",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status_head == 200
    assert "content-encoding" not in headers_head

    for path, expected_status in (("/empty", 204), ("/cached", 304)):
        st, hdrs, _ = _asgi_request(wrapped, path, headers=[(b"accept-encoding", b"gzip")])
        assert st == expected_status
        assert "content-encoding" not in hdrs


@pytest.mark.parametrize(
    "filename",
    [
        "merged_doc.pdf",
        "images_doc.zip",
        "converted_img.png",
        "converted_img.jpg",
        "converted_img.webp",
        "converted_img.gif",
        "converted_doc.docx",
        "converted_deck.pptx",
        "output_raw.bin",
    ],
)
def test_selective_gzip_skips_binary_streams_without_content_length(filename):
    """Binary file_response streams keep chunked framing (no Content-Length) and no Content-Encoding."""
    binary_payload = b"%PDF-1.4 binary stream bytes " * 100
    assert len(binary_payload) > 500

    async def download(request):
        return file_response(binary_payload, filename)

    inner = Starlette(routes=[Route("/download", download)])
    wrapped = SelectiveGzipMiddleware(inner)

    status, headers, body = _asgi_request(
        wrapped,
        "/download",
        headers=[(b"accept-encoding", b"gzip, br")],
    )
    assert status == 200
    assert "content-encoding" not in headers
    assert "content-length" not in headers
    assert body == binary_payload


def test_selective_gzip_streams_large_text_without_adding_content_length():
    """Chunked text/plain StreamingResponse compresses without adding Content-Length."""
    chunks = [f"line {i}: extracted document text payload\n".encode() for i in range(40)]
    raw_text = b"".join(chunks)
    assert len(raw_text) > 500

    async def stream_text(request):
        return StreamingResponse(iter(chunks), media_type="text/plain")

    inner = Starlette(routes=[Route("/stream-text", stream_text)])
    wrapped = SelectiveGzipMiddleware(inner)

    status, headers, body = _asgi_request(
        wrapped,
        "/stream-text",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers["content-encoding"] == "gzip"
    assert "accept-encoding" in headers["vary"].lower()
    assert "content-length" not in headers
    assert len(body) < len(raw_text) * 0.5
    assert gzip.decompress(body) == raw_text


def test_selective_gzip_streams_text_offloads_every_chunk_to_worker_threads(monkeypatch):
    """Multi-chunk text/plain streaming offloads stream init, every chunk, and flush via AnyIO."""
    chunks = [f"chunk-{i}: " + ("extracted text payload " * 35) + "\n" for i in range(5)]
    raw_chunks = [c.encode("utf-8") for c in chunks]
    raw_text = b"".join(raw_chunks)
    assert all(len(c) > 500 for c in raw_chunks)

    calls: list[tuple[object, tuple]] = []
    real_run_sync = anyio.to_thread.run_sync

    async def spy_run_sync(func, *args, **kwargs):
        calls.append((func, args))
        return await real_run_sync(func, *args, **kwargs)

    monkeypatch.setattr(anyio.to_thread, "run_sync", spy_run_sync)

    async def stream_text(request):
        return StreamingResponse(iter(raw_chunks), media_type="text/plain")

    inner = Starlette(routes=[Route("/stream-text", stream_text)])
    wrapped = SelectiveGzipMiddleware(inner)

    status, headers, body = _asgi_request(
        wrapped,
        "/stream-text",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers["content-encoding"] == "gzip"
    assert "content-length" not in headers
    assert gzip.decompress(body) == raw_text

    # Fails if streaming compression runs inline on the event loop.
    gzip_calls = [
        (func, args) for func, args in calls if func in (_start_gzip_stream, _compress_gzip_chunk)
    ]
    assert len(gzip_calls) == len(raw_chunks) + 1  # init + 4 chunks + final flush frame
    assert gzip_calls[0][0] is _start_gzip_stream
    assert gzip_calls[0][1][0] == raw_chunks[0]
    for idx, (func, args) in enumerate(gzip_calls[1:-1], start=1):
        assert func is _compress_gzip_chunk
        assert args[1] == raw_chunks[idx]
        assert args[2] is False
    assert gzip_calls[-1][0] is _compress_gzip_chunk
    assert gzip_calls[-1][1][1] == b""
    assert gzip_calls[-1][1][2] is True


@pytest.mark.parametrize("final_chunk", [b"", b"final trailing text payload\n"])
def test_selective_gzip_skips_empty_intermediate_chunks_and_flushes_final_chunk(
    monkeypatch, final_chunk
):
    """Empty intermediate chunks skip worker-thread hops while final more_body=False flushes."""
    first = b"A" * 600
    middle = b"B" * 400
    expected = first + middle + final_chunk

    calls: list[tuple[object, tuple]] = []
    real_run_sync = anyio.to_thread.run_sync

    async def spy_run_sync(func, *args, **kwargs):
        calls.append((func, args))
        return await real_run_sync(func, *args, **kwargs)

    monkeypatch.setattr(anyio.to_thread, "run_sync", spy_run_sync)

    async def raw_stream_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/plain")],
            }
        )
        await send({"type": "http.response.body", "body": first, "more_body": True})
        await send({"type": "http.response.body", "body": b"", "more_body": True})
        await send({"type": "http.response.body", "body": middle, "more_body": True})
        await send({"type": "http.response.body", "body": b"", "more_body": True})
        await send({"type": "http.response.body", "body": final_chunk, "more_body": False})

    wrapped = SelectiveGzipMiddleware(raw_stream_app)
    status, headers, body = _asgi_request(
        wrapped,
        "/raw-stream",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers["content-encoding"] == "gzip"
    assert "content-length" not in headers
    assert gzip.decompress(body) == expected

    # Exactly 3 worker-thread calls: init (first), middle, final flush (empty intermediates skipped).
    gzip_calls = [
        (func, args) for func, args in calls if func in (_start_gzip_stream, _compress_gzip_chunk)
    ]
    assert len(gzip_calls) == 3
    assert gzip_calls[0][0] is _start_gzip_stream
    assert gzip_calls[0][1][0] == first
    assert gzip_calls[1][0] is _compress_gzip_chunk
    assert gzip_calls[1][1][1] == middle
    assert gzip_calls[1][1][2] is False
    assert gzip_calls[2][0] is _compress_gzip_chunk
    assert gzip_calls[2][1][1] == final_chunk
    assert gzip_calls[2][1][2] is True


def test_selective_gzip_streams_svg_file_response_offloaded(monkeypatch):
    """Multi-chunk image/svg+xml file_response compresses off the event loop without Content-Length."""
    path_elem = '<path d="M0 0 L10 10 L20 0 Z" fill="#123456"/>'
    svg_body = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
        + (path_elem * ((STREAM_CHUNK_SIZE * 2) // len(path_elem) + 100))
        + "</svg>"
    ).encode("utf-8")
    assert len(svg_body) > STREAM_CHUNK_SIZE * 2

    calls: list[object] = []
    real_run_sync = anyio.to_thread.run_sync

    async def spy_run_sync(func, *args, **kwargs):
        calls.append(func)
        return await real_run_sync(func, *args, **kwargs)

    monkeypatch.setattr(anyio.to_thread, "run_sync", spy_run_sync)

    async def download_svg(request):
        return file_response(svg_body, "converted_vector.svg")

    inner = Starlette(routes=[Route("/download-svg", download_svg)])
    wrapped = SelectiveGzipMiddleware(inner)

    status, headers, body = _asgi_request(
        wrapped,
        "/download-svg",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status == 200
    assert headers["content-encoding"] == "gzip"
    assert "accept-encoding" in headers["vary"].lower()
    assert headers["content-type"].startswith("image/svg+xml")
    assert "content-length" not in headers
    assert len(body) < len(svg_body) * 0.2
    assert gzip.decompress(body) == svg_body

    gzip_funcs = [f for f in calls if f in (_start_gzip_stream, _compress_gzip_chunk)]
    assert gzip_funcs[0] is _start_gzip_stream
    assert len(gzip_funcs) >= 4
    assert all(f is _compress_gzip_chunk for f in gzip_funcs[1:])


def test_selective_gzip_mid_stream_disconnect_cleans_up_file_artifact(tmp_path):
    """Client disconnect during offloaded streaming gzip runs _GuaranteedBackgroundStreamingResponse cleanup."""
    work_dir = tmp_path / "gzip_disconnect_dir"
    work_dir.mkdir()
    out_file = work_dir / "extracted.txt"
    line = b"Extracted document text line for gzip streaming.\n"
    out_file.write_bytes(line * ((STREAM_CHUNK_SIZE * 2) // len(line) + 100))
    assert out_file.stat().st_size > STREAM_CHUNK_SIZE * 2

    artifact = FileArtifact(
        path=str(out_file),
        download_name="extracted.txt",
        cleanup_paths=(str(work_dir),),
    )

    async def download_txt(request):
        return file_response(artifact)

    inner = Starlette(routes=[Route("/download-txt", download_txt)])
    wrapped = SelectiveGzipMiddleware(inner)

    async def _run_and_disconnect() -> None:
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/download-txt",
            "raw_path": b"/download-txt",
            "query_string": b"",
            "headers": [(b"accept-encoding", b"gzip")],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
        never = asyncio.Event()

        async def receive():
            await never.wait()
            return {"type": "http.disconnect"}

        body_frames = 0

        async def send(message):
            nonlocal body_frames
            if message["type"] == "http.response.body":
                body_frames += 1
                if body_frames == 1:
                    raise OSError("simulated client disconnect mid-stream")

        await wrapped(scope, receive, send)

    with pytest.raises((OSError, ExceptionGroup)):
        asyncio.run(_run_and_disconnect())

    assert not out_file.exists()
    assert not work_dir.exists()


def test_health_endpoint_stays_uncompressed():
    from app.main import app

    status, headers, body = _asgi_request(
        app,
        "/health",
        headers=[(b"accept-encoding", b"gzip, br")],
    )
    assert status == 200
    assert "content-encoding" not in headers
    assert len(body) <= 500
    assert json.loads(body)["status"] == "ok"


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_precompress_out_script_creates_smaller_sidecars_only(tmp_path):
    script = REPO / "frontend" / "scripts" / "precompress-out.mjs"
    assert script.is_file()

    # Large compressible asset -> both .br and .gz created and >70% smaller.
    large_html = tmp_path / "index.html"
    large_html.write_text(
        "<html><body>" + ("<section>YourPDF tool card</section>" * 200) + "</body></html>",
        encoding="utf-8",
    )

    # Small file (<= 512 bytes) -> skipped.
    tiny_txt = tmp_path / "tiny.txt"
    tiny_txt.write_text("small payload", encoding="utf-8")

    # Non-compressible extension -> skipped.
    png_file = tmp_path / "logo.png"
    png_file.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 2048)

    proc = subprocess.run(
        ["node", str(script), str(tmp_path)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert "Pre-compressed 1 files" in proc.stdout

    raw_size = large_html.stat().st_size
    br_file = tmp_path / "index.html.br"
    gz_file = tmp_path / "index.html.gz"
    assert br_file.is_file()
    assert gz_file.is_file()
    assert br_file.stat().st_size < raw_size * 0.3
    assert gz_file.stat().st_size < raw_size * 0.3

    assert not (tmp_path / "tiny.txt.br").exists()
    assert not (tmp_path / "tiny.txt.gz").exists()
    assert not (tmp_path / "logo.png.br").exists()
    assert not (tmp_path / "logo.png.gz").exists()


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_precompress_out_script_compresses_ttf_signature_fonts(tmp_path):
    """precompress-out.mjs emits .ttf.br and .ttf.gz sidecars cutting size by >45%."""
    script = REPO / "frontend" / "scripts" / "precompress-out.mjs"
    fonts_src = REPO / "frontend" / "public" / "fonts"
    fonts_dst = tmp_path / "fonts"
    fonts_dst.mkdir()

    font_names = ("caveat.ttf", "greatvibes.ttf", "homemadeapple.ttf")
    for name in font_names:
        shutil.copy2(fonts_src / name, fonts_dst / name)

    proc = subprocess.run(
        ["node", str(script), str(tmp_path)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert f"Pre-compressed {len(font_names)} files" in proc.stdout

    total_raw = 0
    total_br = 0
    total_gz = 0
    for name in font_names:
        raw_file = fonts_dst / name
        br_file = fonts_dst / f"{name}.br"
        gz_file = fonts_dst / f"{name}.gz"
        assert br_file.is_file()
        assert gz_file.is_file()
        raw_size = raw_file.stat().st_size
        br_size = br_file.stat().st_size
        gz_size = gz_file.stat().st_size
        assert br_size < raw_size * 0.55
        assert gz_size < raw_size * 0.60
        total_raw += raw_size
        total_br += br_size
        total_gz += gz_size

    assert total_br < total_raw * 0.55
    assert total_gz < total_raw * 0.55


def test_ttf_font_mime_runtime_gzip_fallback_and_cache_policy(tmp_path):
    """TTF fonts serve as font/ttf, compress at runtime if un-precompressed, and cache 30 days."""
    fonts_dir = tmp_path / "fonts"
    fonts_dir.mkdir()

    raw_ttf = b"\x00\x01\x00\x00" + (b"TrueTypeGlyphTablePadding" * 100)
    (fonts_dir / "signature.ttf").write_bytes(raw_ttf)

    raw_woff = b"wOFF" + (b"\x00\x01\x02\x03\x04\x05\x06\x07" * 200)
    (fonts_dir / "body.woff").write_bytes(raw_woff)

    (fonts_dir / "OFL-signature.txt").write_text("SIL Open Font License\n", encoding="utf-8")

    static_app = StaticCacheHeadersMiddleware(
        SelectiveGzipMiddleware(PrecompressedStaticFiles(directory=str(tmp_path), html=True))
    )

    # Un-precompressed .ttf gets runtime gzip fallback, font/ttf MIME, and 30-day cache.
    status, headers, body = _asgi_request(
        static_app,
        "/fonts/signature.ttf",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status == 200
    assert headers["content-type"] == "font/ttf"
    assert headers["content-encoding"] == "gzip"
    assert headers["cache-control"] == "public, max-age=2592000"
    assert gzip.decompress(body) == raw_ttf

    # Range requests bypass compression and return raw identity bytes.
    status_range, headers_range, body_range = _asgi_request(
        static_app,
        "/fonts/signature.ttf",
        headers=[(b"accept-encoding", b"br, gzip"), (b"range", b"bytes=0-15")],
    )
    assert status_range in (200, 206)
    assert headers_range["content-type"] == "font/ttf"
    assert "content-encoding" not in headers_range
    assert body_range == (raw_ttf[:16] if status_range == 206 else raw_ttf)

    # WOFF stays raw without runtime gzip and gets 30-day cache.
    status_woff, headers_woff, body_woff = _asgi_request(
        static_app,
        "/fonts/body.woff",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status_woff == 200
    assert headers_woff["content-type"] == "font/woff"
    assert "content-encoding" not in headers_woff
    assert headers_woff["cache-control"] == "public, max-age=2592000"
    assert body_woff == raw_woff

    # License .txt files under /fonts/ keep no-cache.
    status_txt, headers_txt, _body_txt = _asgi_request(
        static_app,
        "/fonts/OFL-signature.txt",
        headers=[(b"accept-encoding", b"identity")],
    )
    assert status_txt == 200
    assert headers_txt["cache-control"] == "no-cache"


def test_ttf_font_precompressed_sidecars_negotiation(tmp_path):
    """Pre-compressed .ttf sidecars serve font/ttf with br/gzip negotiation and 30-day cache."""
    fonts_dir = tmp_path / "fonts"
    fonts_dir.mkdir()

    raw_ttf = b"\x00\x01\x00\x00" + (b"TrueTypePrecompressedData" * 100)
    gz_ttf = gzip.compress(raw_ttf, compresslevel=9)
    br_ttf = b"\x1b" + b"synthetic-br-ttf" * 4

    (fonts_dir / "greatvibes.ttf").write_bytes(raw_ttf)
    (fonts_dir / "greatvibes.ttf.gz").write_bytes(gz_ttf)
    (fonts_dir / "greatvibes.ttf.br").write_bytes(br_ttf)

    static_app = StaticCacheHeadersMiddleware(
        SelectiveGzipMiddleware(PrecompressedStaticFiles(directory=str(tmp_path), html=True))
    )

    status_br, headers_br, body_br = _asgi_request(
        static_app,
        "/fonts/greatvibes.ttf",
        headers=[(b"accept-encoding", b"br, gzip")],
    )
    assert status_br == 200
    assert headers_br["content-type"] == "font/ttf"
    assert headers_br["content-encoding"] == "br"
    assert headers_br["cache-control"] == "public, max-age=2592000"
    assert "accept-encoding" in headers_br["vary"].lower()
    assert "-br" in headers_br["etag"]
    assert body_br == br_ttf

    status_gz, headers_gz, body_gz = _asgi_request(
        static_app,
        "/fonts/greatvibes.ttf",
        headers=[(b"accept-encoding", b"gzip")],
    )
    assert status_gz == 200
    assert headers_gz["content-type"] == "font/ttf"
    assert headers_gz["content-encoding"] == "gzip"
    assert headers_gz["cache-control"] == "public, max-age=2592000"
    assert "-gzip" in headers_gz["etag"]
    assert body_gz == gz_ttf

    status_raw, headers_raw, body_raw = _asgi_request(
        static_app,
        "/fonts/greatvibes.ttf",
    )
    assert status_raw == 200
    assert headers_raw["content-type"] == "font/ttf"
    assert "content-encoding" not in headers_raw
    assert headers_raw["cache-control"] == "public, max-age=2592000"
    assert body_raw == raw_ttf
