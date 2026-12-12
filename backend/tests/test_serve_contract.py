"""Deployment-layer guards: cache policy, API fallback and smoke-case coverage.

These used to be verified only by hand or by a live browser. Each test is cheap enough to
run with the unit suite, so a regression in the single-origin contract is caught here.
"""

import inspect
import sys
from pathlib import Path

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


def test_rsc_prefetch_dot_form_is_rewritten():
    """Next.js writes /x/__next.x/__PAGE__.txt but the client asks for the dotted spelling."""
    async def echo(request):
        return PlainTextResponse(request.scope["path"])

    inner = Starlette(routes=[Route("/{rest:path}", echo)])
    client = StarletteClient(RscPrefetchRewriteMiddleware(inner))
    assert client.get("/tools/__next.tools.__PAGE__.txt").text == "/tools/__next.tools/__PAGE__.txt"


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
    (profile_a / "user" / "config" / "registrymodifications.xcu").write_text("<xml/>", encoding="utf-8")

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
        if getattr(route, "path", "").startswith("/api/") and "POST" in (getattr(route, "methods", None) or set())
    }
    # The protect/unlock pair is a dependent case outside the table but is still covered in
    # the smoke runner; the health endpoint is a GET and is in the table.
    expected = routes | {"/health"}
    missing = sorted(expected - covered)

    assert not missing, f"routes without a smoke case: {missing}"
