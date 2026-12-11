"""Concurrency regression tests for ApiConcurrencyMiddleware.

Proves that:
- /health, static asset routes, and OPTIONS preflights do not block while an /api/v1/ job
  holds the in-process semaphore;
- two concurrent /api/v1/ requests serialize with max_active == 1 (and overlap if the
  semaphore is bypassed);
- exceptions release the semaphore cleanly;
- chunked/streaming responses pass through without buffering.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse, StreamingResponse
from starlette.routing import Route

from app.config import settings
from app.main import app as fastapi_app
from app.middleware import ApiConcurrencyMiddleware


async def _run_concurrent_api_requests(app) -> int:
    """Send two /api/v1/work requests concurrently and return the peak overlap count."""
    first_entered = asyncio.Event()
    active = 0
    max_active = 0

    async def work(request):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        first_entered.set()
        try:
            await asyncio.sleep(0.08)
            return PlainTextResponse("done")
        finally:
            active -= 1

    inner = Starlette(routes=[Route("/api/v1/work", work, methods=["POST"])])
    wrapped = app(inner)

    transport = httpx.ASGITransport(app=wrapped)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        req1 = asyncio.create_task(client.post("/api/v1/work"))
        await asyncio.wait_for(first_entered.wait(), timeout=2.0)
        req2 = asyncio.create_task(client.post("/api/v1/work"))
        r1, r2 = await asyncio.gather(req1, req2)

    assert r1.status_code == 200
    assert r2.status_code == 200
    return max_active


def test_static_and_health_do_not_block_while_api_holds_semaphore():
    async def scenario() -> None:
        api_entered = asyncio.Event()
        release_api = asyncio.Event()

        async def slow_api(request):
            api_entered.set()
            await release_api.wait()
            return PlainTextResponse("api-ok")

        async def health(request):
            return PlainTextResponse("ok")

        async def static_asset(request):
            return PlainTextResponse("asset-bytes")

        async def options_preflight(request):
            return PlainTextResponse("", status_code=200)

        inner = Starlette(
            routes=[
                Route("/api/v1/slow", slow_api, methods=["POST"]),
                Route("/api/v1/slow", options_preflight, methods=["OPTIONS"]),
                Route("/health", health, methods=["GET"]),
                Route("/brand/yourpdf-lockup-dark.png", static_asset, methods=["GET"]),
                Route("/_next/static/chunk.js", static_asset, methods=["GET"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(inner, max_concurrent=1)

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            api_task = asyncio.create_task(client.post("/api/v1/slow"))
            await asyncio.wait_for(api_entered.wait(), timeout=2.0)

            # While the /api/v1/ request holds the semaphore, /health, static assets, and
            # OPTIONS preflights must all complete immediately without blocking.
            health_resp, img_resp, js_resp, opt_resp = await asyncio.wait_for(
                asyncio.gather(
                    client.get("/health"),
                    client.get("/brand/yourpdf-lockup-dark.png"),
                    client.get("/_next/static/chunk.js"),
                    client.options("/api/v1/slow"),
                ),
                timeout=1.0,
            )
            assert health_resp.status_code == 200
            assert img_resp.status_code == 200
            assert js_resp.status_code == 200
            assert opt_resp.status_code == 200
            assert not api_task.done()

            release_api.set()
            api_resp = await asyncio.wait_for(api_task, timeout=2.0)
            assert api_resp.status_code == 200
            assert api_resp.text == "api-ok"

    asyncio.run(scenario())


def test_concurrent_api_requests_serialize_through_semaphore():
    async def scenario() -> None:
        # With the semaphore (capacity 1), two concurrent /api/v1/ requests never overlap.
        serialized_max = await _run_concurrent_api_requests(
            lambda inner: ApiConcurrencyMiddleware(inner, max_concurrent=1)
        )
        assert serialized_max == 1

        # Sanity check: without the semaphore, the exact same workload overlaps (max_active == 2),
        # proving the assertion above fails if the semaphore is removed.
        unbounded_max = await _run_concurrent_api_requests(lambda inner: inner)
        assert unbounded_max == 2

    asyncio.run(scenario())


def test_semaphore_releases_on_handler_exception():
    async def scenario() -> None:
        async def boom(request):
            raise RuntimeError("simulated crash")

        async def ok(request):
            return PlainTextResponse("recovered")

        inner = Starlette(
            routes=[
                Route("/api/v1/boom", boom, methods=["POST"]),
                Route("/api/v1/ok", ok, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(inner, max_concurrent=1)

        transport = httpx.ASGITransport(app=wrapped, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r_err = await client.post("/api/v1/boom")
            assert r_err.status_code == 500

            r_ok = await asyncio.wait_for(client.post("/api/v1/ok"), timeout=1.0)
            assert r_ok.status_code == 200
            assert r_ok.text == "recovered"

    asyncio.run(scenario())


def test_middleware_preserves_streaming_responses():
    async def scenario() -> None:
        async def chunks():
            yield b"chunk-1-"
            await asyncio.sleep(0.01)
            yield b"chunk-2"

        async def stream_endpoint(request):
            return StreamingResponse(chunks(), media_type="application/octet-stream")

        inner = Starlette(routes=[Route("/api/v1/stream", stream_endpoint, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(inner, max_concurrent=1)

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.post("/api/v1/stream")
            assert resp.status_code == 200
            assert "content-length" not in resp.headers
            assert resp.content == b"chunk-1-chunk-2"

    asyncio.run(scenario())


def test_fastapi_app_registers_api_concurrency_middleware():
    assert settings.max_concurrent_api_jobs == 1
    middleware_classes = [m.cls for m in fastapi_app.user_middleware]
    assert ApiConcurrencyMiddleware in middleware_classes
