"""Web entrypoint: the FastAPI app plus the static export, on one origin.

Serves the built Next.js export at ``/`` and the API at ``/api`` and ``/api/v1``, so a browser
talks to a single origin: no CORS, no preflight, no token.

Run locally::

    .\\myenv\\Scripts\\python.exe -m web.serve          # http://127.0.0.1:8080

In the container::

    PORT=8080 python -m web.serve

Everything else — size limits, render budget, streaming responses — lives in ``backend/``
because it is application behaviour, not deployment plumbing.
"""

from __future__ import annotations

import contextlib
import mimetypes
import os
import re
import shutil
import stat
import sys
from pathlib import Path
from types import MappingProxyType

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
BACKEND = REPO / "backend"

# The backend package imports as `app.*`, so backend/ has to be importable.
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from fastapi import FastAPI, Request  # noqa: E402
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from starlette.datastructures import Headers  # noqa: E402
from starlette.staticfiles import NotModifiedResponse  # noqa: E402

from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.middleware import negotiate_encoding, tag_etag  # noqa: E402

OUT_DIR = Path(os.environ.get("YOURPDF_OUT") or (REPO / "frontend" / "out"))
SERVE_STATIC = os.environ.get("YOURPDF_SERVE_STATIC", "1") != "0"

# Minimal container images (e.g. python:3.12-slim-bookworm) omit /etc/mime.types,
# so modern web font and image extensions must be registered explicitly to prevent
# falling back to a generic type or triggering runtime gzip on already-compressed assets.
for _media_type, _ext in (
    ("font/ttf", ".ttf"),
    ("font/woff2", ".woff2"),
    ("font/woff", ".woff"),
    ("image/webp", ".webp"),
    ("image/avif", ".avif"),
):
    mimetypes.add_type(_media_type, _ext)


class StaticCacheHeadersMiddleware:
    """Explicit cache policy for the exported frontend.

    Starlette's StaticFiles sends ETag/Last-Modified but no Cache-Control, so a browser may
    apply heuristic freshness to route documents and RSC payloads. After a rebuild an open tab
    could then keep rendering the previous layout until a hard refresh. Route documents must
    revalidate; content-hashed build assets can be cached indefinitely.
    """

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        if path == "/health" or path.startswith("/api"):
            await self.app(scope, receive, send)
            return

        if path.startswith("/_next/static/"):
            cache = "public, max-age=31536000, immutable"
        elif path.startswith("/fonts/") and path.lower().endswith((".ttf", ".woff", ".woff2")):
            cache = "public, max-age=2592000"
        elif path.endswith("/") or path.endswith((".html", ".txt")):
            # Route documents and their RSC payloads: always revalidate.
            cache = "no-cache"
        else:
            cache = "public, max-age=3600"

        async def send_with_cache(message):
            if message["type"] == "http.response.start":
                status = int(message.get("status", 200))
                headers = [
                    (key, value)
                    for key, value in message.get("headers", [])
                    if key.lower() != b"cache-control"
                ]
                if 200 <= status < 400:
                    headers.append((b"cache-control", cache.encode("ascii")))
                elif status == 404:
                    # A route that does not exist yet must not stay cached after the deploy
                    # that creates it; the one-hour public TTL used to apply to 404s too.
                    headers.append((b"cache-control", b"no-store"))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_cache)


class RscPrefetchRewriteMiddleware:
    """Disk-aware RSC prefetch handler for Next.js static exports.

    Next.js 16 may write the RSC segment payload nested (``/x/__next.x/__PAGE__.txt``) or
    in dot form (``/x/__next.x.__PAGE__.txt``), or omit a segment altogether. Check ``out_dir``
    on disk before rewriting: keep exact dot-form hits, rewrite to the nested layout only when
    that file exists, and return a lightweight plain-text 404 for missing ``__next.*.txt``
    segments instead of letting StaticFiles serve the full ``404.html`` document.
    """

    _rsc_pattern = re.compile(r"^.*/__next\.[^/]+(?:/__PAGE__)?\.txt$")
    _page_dot_pattern = re.compile(r"^(?P<base>.*/__next\.[^/]+)\.__PAGE__\.txt$")

    def __init__(self, app, out_dir: Path | None = None) -> None:
        self.app = app
        self.out_dir = Path(out_dir) if out_dir is not None else OUT_DIR
        self._rsc_paths = self._index_rsc_paths()

    def _index_rsc_paths(self) -> frozenset[str]:
        try:
            root = self.out_dir.resolve()
            if not root.is_dir():
                return frozenset()
        except OSError:
            return frozenset()

        paths: set[str] = set()
        for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
            dir_path = Path(dirpath)
            for filename in filenames:
                if not filename.endswith(".txt"):
                    continue
                file_path = dir_path / filename
                try:
                    rel = file_path.relative_to(root).as_posix()
                except ValueError:
                    continue
                url_path = f"/{rel}"
                if not self._rsc_pattern.match(url_path):
                    continue
                try:
                    resolved = file_path.resolve()
                    if resolved.is_relative_to(root) and resolved.is_file():
                        paths.add(url_path)
                except (OSError, ValueError):
                    continue
        return frozenset(paths)

    def _exists_in_out_dir(self, url_path: str) -> bool:
        if "\x00" in url_path or "\\" in url_path:
            return False
        if ".." in url_path.split("/"):
            return False
        rel = url_path.lstrip("/")
        if not rel:
            return False
        return f"/{rel}" in self._rsc_paths

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("method", "GET") in ("GET", "HEAD"):
            path = scope.get("path", "")
            if path != "/health" and not path.startswith("/api") and self._rsc_pattern.match(path):
                if self._exists_in_out_dir(path):
                    return await self.app(scope, receive, send)
                match = self._page_dot_pattern.match(path)
                if match:
                    nested_path = f"{match.group('base')}/__PAGE__.txt"
                    if self._exists_in_out_dir(nested_path):
                        scope = dict(scope)
                        scope["path"] = nested_path
                        scope["raw_path"] = nested_path.encode("utf-8")
                        return await self.app(scope, receive, send)
                response = PlainTextResponse(
                    "Not Found",
                    status_code=404,
                    headers={"Cache-Control": "no-store"},
                )
                await response(scope, receive, send)
                return
        return await self.app(scope, receive, send)


def prune_tmp() -> None:
    """Remove upload/output debris and orphaned LibreOffice profiles left by a killed instance."""
    from app.storage import tmp_root

    tmp = Path(tmp_root())
    if not tmp.is_dir():
        return
    for pattern in ("upload_*", "output_*"):
        for path in tmp.glob(pattern):
            if path.is_file():
                with contextlib.suppress(OSError):
                    path.unlink()
    # Per-invocation LibreOffice profiles are direct children of the tmp root
    # (both the Python tasks' TemporaryDirectory(prefix="lo-") and the Docker
    # soffice wrapper's mktemp -d). The wrapper trap cannot run under the
    # SIGKILL used by subprocess timeouts, so killed-instance leftovers are
    # reaped here at startup; top-level-only is therefore correct.
    for path in tmp.glob("lo-*"):
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)


def _api_fallback(request: Request) -> JSONResponse:
    """Answer under /api when no real route matched.

    The static mount at "/" matches every path, so Starlette preferred it over an API
    route that matched the path but not the method: ``GET /api/v1/compress`` used to come
    back as an HTML 404 from the frontend export instead of a 405 naming POST. This route
    sits between the API and the mount and keeps the API surface JSON.
    """
    path = request.url.path
    allowed: set[str] = set()
    for route in request.app.routes:
        methods = getattr(route, "methods", None)
        regex = getattr(route, "path_regex", None)
        # Skip this fallback itself, or every unknown path would "allow" its own methods.
        if getattr(route, "endpoint", None) is _api_fallback:
            continue
        if methods and regex is not None and regex.match(path):
            allowed.update(methods - {"HEAD", "OPTIONS"})
    if allowed:
        return JSONResponse(
            {"detail": "Method not allowed."},
            status_code=405,
            headers={"Allow": ", ".join(sorted(allowed))},
        )
    return JSONResponse({"detail": "No such API endpoint."}, status_code=404)


class PrecompressedStaticFiles(StaticFiles):
    """StaticFiles subclass that serves build-time .br / .gz sidecars with zero runtime CPU.

    Negotiates Accept-Encoding quality values (preferring br > gzip > identity), preserves the
    original asset's Content-Type, emits encoding-specific ETags before 304 revalidation, and
    always appends Vary: Accept-Encoding.
    """

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._sidecars = self._index_sidecars()

    def _index_sidecars(
        self,
    ) -> MappingProxyType[str, MappingProxyType[str, tuple[str, os.stat_result]]]:
        indexed: dict[str, dict[str, tuple[str, os.stat_result]]] = {}
        for directory in self.all_directories:
            raw_dir = os.fspath(directory)
            root = os.path.abspath(raw_dir) if self.follow_symlink else os.path.realpath(raw_dir)
            if not os.path.isdir(root):
                continue
            for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
                for filename in filenames:
                    if filename.endswith(".br"):
                        coding = "br"
                        asset_name = filename[:-3]
                    elif filename.endswith(".gz"):
                        coding = "gzip"
                        asset_name = filename[:-3]
                    else:
                        continue
                    if not asset_name or asset_name.endswith((".br", ".gz")):
                        continue
                    sidecar_path = os.path.join(dirpath, filename)
                    try:
                        sidecar_stat = os.lstat(sidecar_path)
                    except OSError:
                        continue
                    if not stat.S_ISREG(sidecar_stat.st_mode):
                        continue
                    asset_key = os.path.normcase(
                        os.path.normpath(os.path.join(dirpath, asset_name))
                    )
                    indexed.setdefault(asset_key, {})[coding] = (sidecar_path, sidecar_stat)

        return MappingProxyType({key: MappingProxyType(entry) for key, entry in indexed.items()})

    def file_response(
        self,
        full_path: str | os.PathLike[str],
        stat_result: os.stat_result,
        scope,
        status_code: int = 200,
    ):
        raw_path = os.fspath(full_path)
        chosen: str | None = None
        selected_path = raw_path
        selected_stat = stat_result

        if raw_path.endswith((".br", ".gz")):
            # A direct request for a build-time sidecar must never return encoded
            # bytes under the asset's content type with no Content-Encoding.
            return PlainTextResponse("Not Found", status_code=404)

        has_range = any(k.lower() == b"range" for k, _v in scope.get("headers", []))
        if not has_range:
            accept_encoding_values = [
                value.decode("latin-1")
                for key, value in scope.get("headers", [])
                if key.lower() == b"accept-encoding"
            ]
            accept_encoding = (
                ", ".join(accept_encoding_values).strip() if accept_encoding_values else ""
            )
            if accept_encoding:
                sidecars = self._sidecars.get(os.path.normcase(os.path.normpath(raw_path)))
                if sidecars:
                    available = tuple(c for c in ("br", "gzip") if c in sidecars)
                    chosen = negotiate_encoding(accept_encoding, available)
                    if chosen is not None:
                        selected_path, selected_stat = sidecars[chosen]

        original_media_type = mimetypes.guess_type(raw_path)[0] or "application/octet-stream"
        response = FileResponse(
            selected_path,
            status_code=status_code,
            stat_result=selected_stat,
            media_type=original_media_type,
        )

        if chosen is not None:
            response.headers["content-encoding"] = chosen
            if "etag" in response.headers:
                response.headers["etag"] = tag_etag(response.headers["etag"], chosen)

        existing_vary = response.headers.get("vary")
        if existing_vary:
            tokens = [t.strip() for t in existing_vary.split(",") if t.strip()]
            if "accept-encoding" not in {t.lower() for t in tokens} and "*" not in tokens:
                tokens.append("Accept-Encoding")
            response.headers["vary"] = ", ".join(tokens)
        else:
            response.headers["vary"] = "Accept-Encoding"

        request_headers = Headers(scope=scope)
        if self.is_not_modified(response.headers, request_headers):
            return NotModifiedResponse(response.headers)
        return response


def build_app() -> FastAPI:
    """Add the static export to the app and return it."""
    # Register RscPrefetchRewriteMiddleware before StaticCacheHeadersMiddleware so
    # StaticCacheHeadersMiddleware wraps it and governs Cache-Control on both hits and 404s.
    app.add_middleware(RscPrefetchRewriteMiddleware, out_dir=OUT_DIR)
    app.add_middleware(StaticCacheHeadersMiddleware)

    app.api_route(
        "/api/{rest:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"],
        include_in_schema=False,
    )(_api_fallback)

    if SERVE_STATIC:
        if OUT_DIR.is_dir():
            # Mounted last: the API routes are already registered, so they win. A missing
            # export is a warning, not a crash, so an API-only container still boots.
            app.mount(
                "/", PrecompressedStaticFiles(directory=str(OUT_DIR), html=True), name="web-static"
            )
        else:
            print(f"WEB_WARN missing frontend export at {OUT_DIR}; serving API only", flush=True)

    return app


def main() -> None:
    import uvicorn

    # app.main configured the root handlers on import (stream + rotating file). Do not call
    # basicConfig here: it would no-op now and the previous comment claimed logging was absent.
    from app.logging_setup import configure_logging

    configure_logging()

    prune_tmp()
    build_app()

    host = os.environ.get("WEB_HOST", "0.0.0.0")
    port = int(os.environ.get("PORT") or os.environ.get("WEB_PORT") or "8080")
    # Printed so a revision's log states which export, tmp dir and limits it is actually
    # running with - "export missing" otherwise only shows up as unexplained 404s. The worker
    # cap is printed too: a non-zero value here is the difference between a tool that runs and
    # a child that dies with MemoryError on a 4 GiB instance.
    from app.workers.protocol import MEMORY_LIMIT_ENV, memory_limit_mb

    worker_cap = memory_limit_mb(os.environ.get(MEMORY_LIMIT_ENV))
    print(
        f"WEB_READY http://{host}:{port} static={OUT_DIR if SERVE_STATIC else 'off'} "
        f"tmp={os.environ.get('YOURPDF_TMP') or (BACKEND / 'tmp')} "
        f"max_file={settings.max_file_size_mb}MB "
        f"max_total_upload={settings.max_total_upload_mb}MB "
        f"max_render_pages={settings.max_render_pages} "
        f"max_source_pages={settings.max_source_pages} "
        f"heavy_task_timeout={settings.heavy_task_timeout_sec}s "
        f"worker_memory_limit={worker_cap or 'off'}",
        flush=True,
    )
    # access_log=False: RequestContextMiddleware logs every request with its id and duration,
    # so uvicorn's own line would just duplicate it without the id.
    # proxy_headers=False: uvicorn trusts X-Forwarded-For from 127.0.0.1 by default and
    # rewrites request.client.host before the app runs, which would bypass TRUSTED_PROXIES.
    uvicorn.run(
        app,
        host=host,
        port=port,
        log_level=os.environ.get("WEB_LOG_LEVEL", "info").lower(),
        access_log=False,
        proxy_headers=False,
    )


if __name__ == "__main__":
    main()
