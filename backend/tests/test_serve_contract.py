"""Deployment-layer guards: cache policy, API fallback and smoke-case coverage.

These used to be verified only by hand or by a live browser. Each test is cheap enough to
run with the unit suite, so a regression in the single-origin contract is caught here.
"""

import asyncio
import inspect
import sys
from pathlib import Path

import pytest
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route
from starlette.testclient import TestClient as StarletteClient

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

from web.serve import (  # noqa: E402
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
        return PlainTextResponse("gone", status_code=404, headers={"Cache-Control": "public, max-age=999"})

    assert drive(StaticCacheHeadersMiddleware, "/tools/", upstream).headers["cache-control"] == "no-cache"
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
    assert echo_client.get("/tools/__next.tools.__PAGE__.txt").text == "/tools/__next.tools.__PAGE__.txt"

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
    (tmp_path / "404.html").write_text("<!doctype html><html><body>" + ("x" * 2048) + "</body></html>", encoding="utf-8")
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


def test_smoke_covers_every_registered_route():
    """`covered_paths()` existed but nothing called it: a new endpoint could ship unsmoked."""
    from app.main import app
    from web.tests.smoke_endpoints import covered_paths

    covered = {p.replace("/api/v1/", "/api/", 1) for p in covered_paths()}
    routes = {
        route.path.replace("/api/v1/", "/api/", 1)
        for route in app.routes
        if getattr(route, "path", "").startswith("/api/") and "POST" in (getattr(route, "methods", None) or set())
    }
    # The protect/unlock pair is a dependent case outside the table but is still covered in
    # the smoke runner; the health endpoint is a GET and is in the table.
    expected = routes | {"/health"}
    missing = sorted(expected - covered)

    assert not missing, f"routes without a smoke case: {missing}"
