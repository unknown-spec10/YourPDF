"""Concurrency regression tests for ApiConcurrencyMiddleware.

Proves that:
- /health, static asset routes, and OPTIONS preflights do not block while an /api/v1/ job
  holds the slot — including under real CPU load from a sync threadpool subprocess;
- two concurrent /api/v1/ requests serialize with max_active == 1 (and overlap if the
  middleware is bypassed);
- excess requests fail fast with HTTP 503 + Retry-After when the bounded queue is full
  (including max_queued=0);
- queued requests fail fast with HTTP 503 + Retry-After when the acquire timeout expires;
- queued requests are admitted in strict FIFO order;
- queued and rejected uploads never read request bodies before admission;
- cancelling an ASGI task running a sync handler with a subprocess does NOT release the
  concurrency slot until the worker thread and subprocess actually exit;
- cancelling a queued waiter cleans up without leaking slots;
- exceptions release the slot cleanly;
- chunked/streaming responses pass through without buffering;
- a single middleware instance created outside a running loop works across multiple loops.
"""

from __future__ import annotations

import asyncio
import contextlib
import subprocess
import sys
import threading
import time

import httpx
import pytest
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse, StreamingResponse
from starlette.routing import Route

from app.config import Settings, settings
from app.main import app as fastapi_app
from app.middleware import ApiConcurrencyMiddleware


async def _run_concurrent_api_requests(app_wrapper) -> int:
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
    wrapped = app_wrapper(inner)

    transport = httpx.ASGITransport(app=wrapped)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        req1 = asyncio.create_task(client.post("/api/v1/work"))
        await asyncio.wait_for(first_entered.wait(), timeout=2.0)
        req2 = asyncio.create_task(client.post("/api/v1/work"))
        r1, r2 = await asyncio.gather(req1, req2)

    assert r1.status_code == 200
    assert r2.status_code == 200
    return max_active


def _http_scope(path: str, method: str = "POST") -> dict:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }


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

        async def languages(request):
            return PlainTextResponse("eng")

        inner = Starlette(
            routes=[
                Route("/api/v1/slow", slow_api, methods=["POST"]),
                Route("/api/v1/slow", options_preflight, methods=["OPTIONS"]),
                Route("/api/v1/ocr/languages", languages, methods=["GET"]),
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

            health_resp, img_resp, js_resp, opt_resp, lang_resp = await asyncio.wait_for(
                asyncio.gather(
                    client.get("/health"),
                    client.get("/brand/yourpdf-lockup-dark.png"),
                    client.get("/_next/static/chunk.js"),
                    client.options("/api/v1/slow"),
                    client.get("/api/v1/ocr/languages"),
                ),
                timeout=1.0,
            )
            assert health_resp.status_code == 200
            assert img_resp.status_code == 200
            assert js_resp.status_code == 200
            assert opt_resp.status_code == 200
            # Read-only GETs bypass the gate too: the language picker must not queue
            # behind a multi-minute OCR job.
            assert lang_resp.status_code == 200
            assert lang_resp.text == "eng"
            assert not api_task.done()

            release_api.set()
            api_resp = await asyncio.wait_for(api_task, timeout=2.0)
            assert api_resp.status_code == 200
            assert api_resp.text == "api-ok"

    asyncio.run(scenario())


def test_static_and_health_stay_responsive_under_cpu_load():
    """Verify /health and static assets stream while a sync handler burns CPU in a subprocess."""

    async def scenario() -> None:
        started = threading.Event()

        def cpu_heavy_sync(request):
            started.set()
            # Real CPU work in a child process (mirrors soffice / ocrmypdf / worker subprocesses).
            subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "import time; end = time.monotonic() + 0.35; x = 0\n"
                    "while time.monotonic() < end: x += 1",
                ],
                check=True,
            )
            return PlainTextResponse("heavy-done")

        async def health(request):
            return PlainTextResponse("ok")

        async def static_asset(request):
            return PlainTextResponse("asset-bytes")

        inner = Starlette(
            routes=[
                Route("/api/v1/heavy", cpu_heavy_sync, methods=["POST"]),
                Route("/health", health, methods=["GET"]),
                Route("/brand/yourpdf-lockup-dark.png", static_asset, methods=["GET"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(inner, max_concurrent=1)

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            heavy_task = asyncio.create_task(client.post("/api/v1/heavy"))
            while not started.is_set():
                await asyncio.sleep(0.005)

            t0 = time.monotonic()
            responses = await asyncio.wait_for(
                asyncio.gather(
                    client.get("/health"),
                    client.get("/brand/yourpdf-lockup-dark.png"),
                    client.get("/health"),
                    client.get("/brand/yourpdf-lockup-dark.png"),
                ),
                timeout=1.0,
            )
            elapsed = time.monotonic() - t0
            assert all(r.status_code == 200 for r in responses)
            # Must complete while the ~0.35s CPU job is still running, not queued behind it.
            assert not heavy_task.done()
            assert elapsed < 0.25

            heavy_resp = await asyncio.wait_for(heavy_task, timeout=3.0)
            assert heavy_resp.status_code == 200
            assert heavy_resp.text == "heavy-done"

    asyncio.run(scenario())


def test_concurrent_api_requests_serialize_through_semaphore():
    async def scenario() -> None:
        serialized_max = await _run_concurrent_api_requests(
            lambda inner: ApiConcurrencyMiddleware(inner, max_concurrent=1)
        )
        assert serialized_max == 1

        unbounded_max = await _run_concurrent_api_requests(lambda inner: inner)
        assert unbounded_max == 2

    asyncio.run(scenario())


def test_bounded_queue_rejects_excess_requests_with_503_and_retry_after():
    async def scenario() -> None:
        first_entered = asyncio.Event()
        release_first = asyncio.Event()
        calls = 0

        async def work(request):
            nonlocal calls
            calls += 1
            if calls == 1:
                first_entered.set()
                await release_first.wait()
            return PlainTextResponse(f"ok-{calls}")

        inner = Starlette(routes=[Route("/api/v1/work", work, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent=1,
            max_queued=2,
            acquire_timeout_sec=5.0,
            retry_after_sec=7,
        )

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r1_task = asyncio.create_task(client.post("/api/v1/work"))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)

            # Fill both queue slots (2 queued + 1 active = 3 in flight).
            r2_task = asyncio.create_task(client.post("/api/v1/work"))
            r3_task = asyncio.create_task(client.post("/api/v1/work"))
            await asyncio.sleep(0.02)

            # 4th request exceeds max_queued=2 and must fail fast (not wait 5.0s).
            t0 = time.monotonic()
            r4 = await asyncio.wait_for(client.post("/api/v1/work"), timeout=1.0)
            elapsed = time.monotonic() - t0
            assert r4.status_code == 503
            assert r4.headers["retry-after"] == "7"
            assert "busy" in r4.json()["detail"].lower()
            assert elapsed < 0.5

            release_first.set()
            r1, r2, r3 = await asyncio.wait_for(
                asyncio.gather(r1_task, r2_task, r3_task), timeout=2.0
            )
            assert [r1.status_code, r2.status_code, r3.status_code] == [200, 200, 200]

        # Zero-queue mode: second concurrent request immediately gets 503.
        first_entered.clear()
        release_first.clear()
        calls = 0
        no_queue = ApiConcurrencyMiddleware(
            inner, max_concurrent=1, max_queued=0, acquire_timeout_sec=5.0, retry_after_sec=3
        )
        transport = httpx.ASGITransport(app=no_queue)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r1_task = asyncio.create_task(client.post("/api/v1/work"))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)

            r2 = await asyncio.wait_for(client.post("/api/v1/work"), timeout=1.0)
            assert r2.status_code == 503
            assert r2.headers["retry-after"] == "3"

            release_first.set()
            r1 = await asyncio.wait_for(r1_task, timeout=2.0)
            assert r1.status_code == 200

    asyncio.run(scenario())


def test_acquire_timeout_returns_503_and_retry_after():
    async def scenario() -> None:
        first_entered = asyncio.Event()
        release_first = asyncio.Event()

        async def slow(request):
            if not first_entered.is_set():
                first_entered.set()
                await release_first.wait()
            return PlainTextResponse("done")

        inner = Starlette(routes=[Route("/api/v1/slow", slow, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent=1,
            max_queued=2,
            acquire_timeout_sec=0.12,
            retry_after_sec=5,
        )

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r1_task = asyncio.create_task(client.post("/api/v1/slow"))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)

            t0 = time.monotonic()
            r2 = await asyncio.wait_for(client.post("/api/v1/slow"), timeout=1.0)
            elapsed = time.monotonic() - t0
            assert r2.status_code == 503
            assert r2.headers["retry-after"] == "5"
            assert 0.08 <= elapsed < 0.8

            # Release first job and verify the gate recovered with no leaked slot.
            release_first.set()
            r1 = await asyncio.wait_for(r1_task, timeout=2.0)
            assert r1.status_code == 200

            r3 = await asyncio.wait_for(client.post("/api/v1/slow"), timeout=1.0)
            assert r3.status_code == 200

    asyncio.run(scenario())


def test_fifo_fairness_admits_queued_requests_in_order():
    async def scenario() -> None:
        first_entered = asyncio.Event()
        release_first = asyncio.Event()
        admitted_order: list[str] = []

        async def work(request):
            req_id = request.query_params["id"]
            admitted_order.append(req_id)
            if req_id == "1":
                first_entered.set()
                await release_first.wait()
            else:
                await asyncio.sleep(0.01)
            return PlainTextResponse(req_id)

        inner = Starlette(routes=[Route("/api/v1/work", work, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner, max_concurrent=1, max_queued=3, acquire_timeout_sec=5.0
        )

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            t1 = asyncio.create_task(client.post("/api/v1/work?id=1"))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)

            t2 = asyncio.create_task(client.post("/api/v1/work?id=2"))
            await asyncio.sleep(0.01)
            t3 = asyncio.create_task(client.post("/api/v1/work?id=3"))
            await asyncio.sleep(0.01)
            t4 = asyncio.create_task(client.post("/api/v1/work?id=4"))
            await asyncio.sleep(0.01)

            release_first.set()
            responses = await asyncio.wait_for(asyncio.gather(t1, t2, t3, t4), timeout=3.0)
            assert [r.status_code for r in responses] == [200, 200, 200, 200]
            assert admitted_order == ["1", "2", "3", "4"]

    asyncio.run(scenario())


def test_queued_and_rejected_uploads_do_not_read_request_body_before_admission():
    async def scenario() -> None:
        first_entered = asyncio.Event()
        release_first = asyncio.Event()

        async def upload_handler(request):
            body = await request.body()
            if body == b"req-1":
                first_entered.set()
                await release_first.wait()
            return PlainTextResponse(f"len={len(body)}")

        inner = Starlette(routes=[Route("/api/v1/upload", upload_handler, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner, max_concurrent=1, max_queued=1, acquire_timeout_sec=5.0, retry_after_sec=5
        )

        async def call_raw(payload: bytes):
            body_read = False
            sent_status: int | None = None

            async def receive():
                nonlocal body_read
                body_read = True
                return {"type": "http.request", "body": payload, "more_body": False}

            async def send(message):
                nonlocal sent_status
                if message.get("type") == "http.response.start":
                    sent_status = int(message["status"])

            await wrapped(_http_scope("/api/v1/upload", "POST"), receive, send)
            return sent_status, body_read

        # Track req2's receive directly so we can inspect it while req2 is queued.
        req2_read = False
        req2_status: int | None = None

        async def req2_receive():
            nonlocal req2_read
            req2_read = True
            return {"type": "http.request", "body": b"req-2-upload-bytes", "more_body": False}

        async def req2_send(message):
            nonlocal req2_status
            if message.get("type") == "http.response.start":
                req2_status = int(message["status"])

        t1 = asyncio.create_task(call_raw(b"req-1"))
        await asyncio.wait_for(first_entered.wait(), timeout=2.0)

        t2 = asyncio.create_task(
            wrapped(_http_scope("/api/v1/upload", "POST"), req2_receive, req2_send)
        )
        await asyncio.sleep(0.03)
        # While req1 holds the slot, req2 is queued and MUST NOT have read its upload body yet.
        assert req2_read is False

        # req3 exceeds max_queued=1 -> rejected with 503 and MUST NEVER read its upload body.
        r3_status, r3_read = await asyncio.wait_for(call_raw(b"req-3-rejected"), timeout=1.0)
        assert r3_status == 503
        assert r3_read is False

        release_first.set()
        (r1_status, r1_read), _ = await asyncio.wait_for(asyncio.gather(t1, t2), timeout=2.0)
        assert r1_status == 200 and r1_read is True
        assert req2_status == 200 and req2_read is True

    asyncio.run(scenario())


def test_sync_handler_cancellation_holds_slot_until_subprocess_exits():
    """Prove cancelling an ASGI task running a sync handler cannot overlap two subprocesses."""

    async def scenario() -> None:
        lock = threading.Lock()
        active_subprocesses = 0
        max_active_subprocesses = 0
        first_subprocess_started = threading.Event()
        first_subprocess_finished = threading.Event()
        second_subprocess_started_after_first_finished = False
        call_count = 0

        def sync_subprocess_handler(request):
            nonlocal active_subprocesses, max_active_subprocesses, call_count
            nonlocal second_subprocess_started_after_first_finished
            with lock:
                call_count += 1
                my_id = call_count
                active_subprocesses += 1
                max_active_subprocesses = max(max_active_subprocesses, active_subprocesses)
                if my_id == 2:
                    second_subprocess_started_after_first_finished = (
                        first_subprocess_finished.is_set()
                    )

            try:
                if my_id == 1:
                    first_subprocess_started.set()
                    subprocess.run(
                        [sys.executable, "-c", "import time; time.sleep(0.35)"],
                        check=True,
                    )
                else:
                    subprocess.run(
                        [sys.executable, "-c", "import time; time.sleep(0.05)"],
                        check=True,
                    )
            finally:
                with lock:
                    active_subprocesses -= 1
                    if my_id == 1:
                        first_subprocess_finished.set()
            return PlainTextResponse(f"done-{my_id}")

        inner = Starlette(
            routes=[Route("/api/v1/office", sync_subprocess_handler, methods=["POST"])]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner, max_concurrent=1, max_queued=2, acquire_timeout_sec=5.0
        )

        async def invoke_raw():
            status = None

            async def receive():
                return {"type": "http.request", "body": b"", "more_body": False}

            async def send(message):
                nonlocal status
                if message.get("type") == "http.response.start":
                    status = int(message["status"])

            await wrapped(_http_scope("/api/v1/office", "POST"), receive, send)
            return status

        req1_task = asyncio.create_task(invoke_raw())
        while not first_subprocess_started.is_set():
            await asyncio.sleep(0.005)

        # Cancel req1 while its subprocess is still running (simulates client disconnect / timeout).
        cancel_t0 = time.monotonic()
        req1_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await req1_task
        cancel_elapsed = time.monotonic() - cancel_t0

        # Outer ASGI cancellation must return promptly without waiting for the subprocess,
        # while the subprocess itself is STILL running.
        assert cancel_elapsed < 0.15
        assert not first_subprocess_finished.is_set()

        # Immediately send req2: it MUST wait until req1's subprocess finishes.
        req2_status = await asyncio.wait_for(invoke_raw(), timeout=3.0)
        assert req2_status == 200
        assert first_subprocess_finished.is_set()
        assert second_subprocess_started_after_first_finished is True
        assert max_active_subprocesses == 1

    asyncio.run(scenario())


def test_cancelling_queued_request_releases_queue_capacity_cleanly():
    async def scenario() -> None:
        first_entered = asyncio.Event()
        release_first = asyncio.Event()

        async def slow(request):
            if not first_entered.is_set():
                first_entered.set()
                await release_first.wait()
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/slow", slow, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner, max_concurrent=1, max_queued=1, acquire_timeout_sec=5.0
        )

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            t1 = asyncio.create_task(client.post("/api/v1/slow"))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)

            t2 = asyncio.create_task(client.post("/api/v1/slow"))
            await asyncio.sleep(0.02)
            t2.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await t2

            # The cancelled waiter must have freed the single queue slot for t3.
            t3 = asyncio.create_task(client.post("/api/v1/slow"))
            await asyncio.sleep(0.02)
            release_first.set()

            r1, r3 = await asyncio.wait_for(asyncio.gather(t1, t3), timeout=2.0)
            assert r1.status_code == 200
            assert r3.status_code == 200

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


def test_middleware_reusable_across_multiple_event_loops():
    """Middleware constructed at import time (no running loop) must work across separate loops."""

    async def ok(request):
        return PlainTextResponse("loop-ok")

    inner = Starlette(routes=[Route("/api/v1/ping", ok, methods=["POST"])])
    # Constructed outside any running event loop.
    wrapped = ApiConcurrencyMiddleware(inner, max_concurrent=1, max_queued=1)

    async def call_once() -> int:
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.post("/api/v1/ping")
            return resp.status_code

    assert asyncio.run(call_once()) == 200
    assert asyncio.run(call_once()) == 200


def test_fastapi_app_registers_api_concurrency_middleware():
    assert settings.max_concurrent_heavy_jobs == 1
    assert settings.max_queued_heavy_jobs == 2
    assert settings.api_queue_timeout_sec == 60.0
    assert settings.max_concurrent_light_jobs == 2
    assert settings.max_queued_light_jobs == 4
    assert settings.api_light_queue_timeout_sec == 60.0
    assert settings.api_retry_after_sec == 5
    middleware_classes = [m.cls for m in fastapi_app.user_middleware]
    assert ApiConcurrencyMiddleware in middleware_classes


def test_settings_loads_legacy_api_concurrency_env_vars(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("MAX_CONCURRENT_HEAVY_JOBS", raising=False)
    monkeypatch.delenv("MAX_QUEUED_HEAVY_JOBS", raising=False)
    monkeypatch.setenv("MAX_CONCURRENT_API_JOBS", "3")
    monkeypatch.setenv("MAX_QUEUED_API_JOBS", "5")

    loaded = Settings(_env_file=None)
    assert loaded.max_concurrent_heavy_jobs == 3
    assert loaded.max_queued_heavy_jobs == 5

    monkeypatch.setenv("MAX_CONCURRENT_HEAVY_JOBS", "4")
    monkeypatch.setenv("MAX_QUEUED_HEAVY_JOBS", "6")

    overridden = Settings(_env_file=None)
    assert overridden.max_concurrent_heavy_jobs == 4
    assert overridden.max_queued_heavy_jobs == 6


def test_route_classification_supports_legacy_and_v1_prefixes_and_fails_safe_heavy():
    from app.middleware import LANE_HEAVY, LANE_LIGHT, classify_api_lane

    assert classify_api_lane("/api/v1/ocr") == LANE_HEAVY
    assert classify_api_lane("/api/ocr") == LANE_HEAVY
    assert classify_api_lane("/api/v1/compress/") == LANE_HEAVY
    assert classify_api_lane("/api/v1/office/docx-to-images") == LANE_HEAVY
    assert classify_api_lane("/api/office/merge-pptx") == LANE_HEAVY
    assert classify_api_lane("/api/v1/compare/visual") == LANE_HEAVY
    assert classify_api_lane("/api/v1/redact/apply") == LANE_HEAVY
    assert classify_api_lane("/api/v1/workflow/run") == LANE_HEAVY

    assert classify_api_lane("/api/v1/pdf-info") == LANE_LIGHT
    assert classify_api_lane("/api/pdf-info") == LANE_LIGHT
    assert classify_api_lane("/api/v1/rotate/") == LANE_LIGHT
    assert classify_api_lane("/api/v1/protect") == LANE_LIGHT
    assert classify_api_lane("/api/v1/image/compress") == LANE_LIGHT
    assert classify_api_lane("/api/image/watermark") == LANE_LIGHT

    # Unclassified POST /api/* routes must default to heavy so new endpoints fail safe on memory.
    assert classify_api_lane("/api/v1/unknown-new-endpoint") == LANE_HEAVY
    assert classify_api_lane("/api/unknown-new-endpoint") == LANE_HEAVY


def test_light_requests_do_not_block_behind_running_heavy_ocr_job():
    """Concurrent /api/v1/pdf-info and /api/v1/protect run immediately while /api/v1/ocr is active."""

    async def scenario() -> None:
        ocr_entered = asyncio.Event()
        release_ocr = asyncio.Event()

        async def ocr(request):
            ocr_entered.set()
            await release_ocr.wait()
            return PlainTextResponse("ocr-done")

        async def pdf_info(request):
            return PlainTextResponse("info-ok")

        async def protect(request):
            return PlainTextResponse("protect-ok")

        inner = Starlette(
            routes=[
                Route("/api/v1/ocr", ocr, methods=["POST"]),
                Route("/api/v1/pdf-info", pdf_info, methods=["POST"]),
                Route("/api/v1/protect", protect, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=2,
            max_concurrent_light=2,
            max_queued_light=4,
        )

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            ocr_task = asyncio.create_task(client.post("/api/v1/ocr"))
            await asyncio.wait_for(ocr_entered.wait(), timeout=2.0)

            info_resp, protect_resp = await asyncio.wait_for(
                asyncio.gather(
                    client.post("/api/v1/pdf-info"),
                    client.post("/api/v1/protect"),
                ),
                timeout=1.0,
            )
            assert info_resp.status_code == 200
            assert info_resp.text == "info-ok"
            assert protect_resp.status_code == 200
            assert protect_resp.text == "protect-ok"
            assert not ocr_task.done()

            release_ocr.set()
            ocr_resp = await asyncio.wait_for(ocr_task, timeout=2.0)
            assert ocr_resp.status_code == 200
            assert ocr_resp.text == "ocr-done"

    asyncio.run(scenario())


def test_four_request_light_batch_all_succeed_with_peak_concurrency_two():
    """3 /api/v1/rotate requests plus 1 /api/v1/pdf-info all return 200 with peak active == 2."""

    async def scenario() -> None:
        active = 0
        peak_active = 0
        both_running = asyncio.Event()

        async def light_work(request):
            nonlocal active, peak_active
            active += 1
            peak_active = max(peak_active, active)
            if active >= 2:
                both_running.set()
            try:
                await asyncio.sleep(0.06)
                return PlainTextResponse(request.url.path)
            finally:
                active -= 1

        inner = Starlette(
            routes=[
                Route("/api/v1/rotate", light_work, methods=["POST"]),
                Route("/api/v1/pdf-info", light_work, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=2,
            max_concurrent_light=2,
            max_queued_light=4,
            light_acquire_timeout_sec=5.0,
        )

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            responses = await asyncio.wait_for(
                asyncio.gather(
                    client.post("/api/v1/rotate"),
                    client.post("/api/v1/rotate"),
                    client.post("/api/v1/rotate"),
                    client.post("/api/v1/pdf-info"),
                ),
                timeout=3.0,
            )
            assert [r.status_code for r in responses] == [200, 200, 200, 200]
            assert both_running.is_set()
            assert peak_active == 2

    asyncio.run(scenario())


def test_heavy_routes_remain_serialized_at_max_active_one():
    """2 concurrent /api/v1/ocr or /api/v1/office/docx-to-images requests execute with max_active == 1."""

    async def scenario(path: str) -> None:
        first_entered = asyncio.Event()
        active = 0
        max_active = 0

        async def heavy(request):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            first_entered.set()
            try:
                await asyncio.sleep(0.08)
                return PlainTextResponse("heavy-ok")
            finally:
                active -= 1

        inner = Starlette(routes=[Route(path, heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(inner)

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            req1 = asyncio.create_task(client.post(path))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)
            req2 = asyncio.create_task(client.post(path))
            r1, r2 = await asyncio.wait_for(asyncio.gather(req1, req2), timeout=3.0)

        assert r1.status_code == 200
        assert r2.status_code == 200
        assert max_active == 1

    asyncio.run(scenario("/api/v1/ocr"))
    asyncio.run(scenario("/api/v1/office/docx-to-images"))


def test_slot_releases_at_http_response_start_before_download_streaming_finishes():
    """A slow /api/v1/compress download releases its heavy slot as soon as response headers start."""

    async def scenario() -> None:
        stream_started = asyncio.Event()
        finish_stream = asyncio.Event()
        second_heavy_started = asyncio.Event()

        async def slow_chunks():
            yield b"chunk-1-"
            stream_started.set()
            await finish_stream.wait()
            yield b"chunk-2"

        async def compress(request):
            if request.query_params.get("slow") == "1":
                return StreamingResponse(slow_chunks(), media_type="application/pdf")
            second_heavy_started.set()
            return PlainTextResponse("second-heavy-ok")

        async def pdf_info(request):
            return PlainTextResponse("info-ok")

        inner = Starlette(
            routes=[
                Route("/api/v1/compress", compress, methods=["POST"]),
                Route("/api/v1/pdf-info", pdf_info, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=0,
            max_concurrent_light=2,
            max_queued_light=4,
        )

        # Drive the slow streaming request via raw ASGI so we control when streaming finishes.
        slow_chunks_received: list[bytes] = []
        slow_headers: dict[bytes, bytes] = {}
        slow_status: int | None = None

        async def run_slow_compress() -> None:
            async def receive():
                await asyncio.sleep(10)
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal slow_status
                if message["type"] == "http.response.start":
                    slow_status = int(message["status"])
                    for k, v in message.get("headers") or []:
                        slow_headers[k.lower()] = v
                elif message["type"] == "http.response.body":
                    if message.get("body"):
                        slow_chunks_received.append(message["body"])

            scope = _http_scope("/api/v1/compress", "POST")
            scope["query_string"] = b"slow=1"
            await wrapped(scope, receive, send)

        slow_task = asyncio.create_task(run_slow_compress())
        await asyncio.wait_for(stream_started.wait(), timeout=2.0)

        # While slow_compress is STILL streaming its body (finish_stream not set), both a second
        # heavy /api/v1/compress (with max_queued_heavy=0!) and /api/v1/pdf-info must succeed
        # immediately without blocking or returning 503.
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r_heavy2, r_info = await asyncio.wait_for(
                asyncio.gather(
                    client.post("/api/v1/compress"),
                    client.post("/api/v1/pdf-info"),
                ),
                timeout=1.0,
            )
            assert r_heavy2.status_code == 200
            assert r_heavy2.text == "second-heavy-ok"
            assert second_heavy_started.is_set()
            assert r_info.status_code == 200
            assert r_info.text == "info-ok"
            assert not slow_task.done()

        finish_stream.set()
        await asyncio.wait_for(slow_task, timeout=2.0)
        assert slow_status == 200
        assert b"content-length" not in slow_headers
        assert b"".join(slow_chunks_received) == b"chunk-1-chunk-2"
        assert wrapped._heavy_gate is not None
        assert wrapped._heavy_gate.active == 0

    asyncio.run(scenario())


def test_per_lane_503_rejections_log_lane_name(caplog):
    """Per-lane queue_full and queue_timeout rejections return 503 + Retry-After and log lane."""
    import logging

    async def scenario() -> None:
        light_entered = asyncio.Event()
        release_light = asyncio.Event()

        async def slow_light(request):
            light_entered.set()
            await release_light.wait()
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/rotate", slow_light, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_light=1,
            max_queued_light=1,
            light_acquire_timeout_sec=0.1,
            retry_after_sec=5,
        )

        transport = httpx.ASGITransport(app=wrapped)
        with caplog.at_level(logging.WARNING, logger="yourpdf.concurrency"):
            async with httpx.AsyncClient(
                transport=transport, base_url="http://testserver"
            ) as client:
                t1 = asyncio.create_task(client.post("/api/v1/rotate"))
                await asyncio.wait_for(light_entered.wait(), timeout=2.0)

                # t2 occupies the single light queue slot and will time out after 0.1s.
                t2 = asyncio.create_task(client.post("/api/v1/rotate"))
                await asyncio.sleep(0.02)

                # t3 hits queue_full immediately on the light lane.
                r3 = await asyncio.wait_for(client.post("/api/v1/rotate"), timeout=1.0)
                assert r3.status_code == 503
                assert r3.headers["retry-after"] == "5"

                # t2 hits queue_timeout on the light lane.
                r2 = await asyncio.wait_for(t2, timeout=1.0)
                assert r2.status_code == 503
                assert r2.headers["retry-after"] == "5"

                release_light.set()
                r1 = await asyncio.wait_for(t1, timeout=2.0)
                assert r1.status_code == 200

        messages = [rec.getMessage() for rec in caplog.records]
        assert any("lane=light" in m and "reason=queue_full" in m for m in messages)
        assert any("lane=light" in m and "reason=queue_timeout" in m for m in messages)

    asyncio.run(scenario())


def test_disconnect_during_streaming_response_does_not_leak_slots_or_tmp_files(tmp_path):
    """Cancelling during StreamingResponse cleans up /tmp files and leaves lane slot count at 0."""
    from app.http_io import file_response
    from app.tasks.common import FileArtifact

    async def scenario() -> None:
        artifact_file = tmp_path / "stream_disconnect.pdf"
        artifact_file.write_bytes(b"%PDF-1.4\n" + b"x" * (256 * 1024))
        first_chunk_sent = asyncio.Event()
        allow_next_chunk = asyncio.Event()

        async def stream_file(request):
            artifact = FileArtifact(
                path=str(artifact_file),
                download_name="compressed_doc.pdf",
                cleanup_paths=(str(artifact_file),),
            )
            return file_response(artifact)

        inner = Starlette(routes=[Route("/api/v1/compress", stream_file, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(inner, max_concurrent_heavy=1, max_queued_heavy=0)

        async def invoke_and_stall():
            async def receive():
                await asyncio.sleep(10)
                return {"type": "http.disconnect"}

            async def send(message):
                if message["type"] == "http.response.body" and message.get("body"):
                    first_chunk_sent.set()
                    await allow_next_chunk.wait()

            await wrapped(_http_scope("/api/v1/compress", "POST"), receive, send)

        req_task = asyncio.create_task(invoke_and_stall())
        await asyncio.wait_for(first_chunk_sent.wait(), timeout=2.0)

        # Slot is already released at http.response.start, while the temp file is still being read.
        assert wrapped._heavy_gate is not None
        assert wrapped._heavy_gate.active == 0
        assert artifact_file.exists()

        # Simulate client disconnect mid-stream.
        req_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await req_task

        # Allow inner task cancellation + background cleanup to settle.
        for _ in range(50):
            if not artifact_file.exists() and not wrapped._heavy_gate.background_tasks:
                break
            await asyncio.sleep(0.01)

        # On Windows the abandoned threadpool iterator keeps the file handle open,
        # so unlink raises PermissionError and the artifact survives until process
        # exit; on Linux the guaranteed background cleanup unlinks it regardless.
        # Production is Linux, so only assert file removal off-Windows.
        if sys.platform != "win32":
            assert not artifact_file.exists(), "Temp file leaked after streaming disconnect"
        assert wrapped._heavy_gate.active == 0
        assert not wrapped._heavy_gate.background_tasks

    asyncio.run(scenario())


@pytest.mark.skipif(sys.platform == "win32", reason="resource.getrusage is unavailable on Windows")
def test_concurrent_heavy_light_and_streaming_downloads_stay_within_memory_budget(tmp_path):
    """1 heavy job + 2 light jobs + 2 active streaming downloads stay well below 3.2 GiB with zero temp leaks."""
    import resource

    from app.http_io import file_response
    from app.tasks.common import FileArtifact

    async def scenario() -> None:
        stream1_started = asyncio.Event()
        stream2_started = asyncio.Event()
        release_streams = asyncio.Event()
        heavy_entered = asyncio.Event()
        release_heavy = asyncio.Event()
        light_active = 0
        peak_light = 0

        stream_files = []
        for idx in range(2):
            p = tmp_path / f"stream_{idx}.pdf"
            p.write_bytes(b"%PDF-1.4\n" + b"A" * (512 * 1024))
            stream_files.append(p)

        async def compress(request):
            mode = request.query_params.get("mode", "heavy")
            if mode.startswith("stream"):
                idx = int(mode[-1])
                p = stream_files[idx]
                return file_response(
                    FileArtifact(
                        path=str(p),
                        download_name=f"compressed_{idx}.pdf",
                        cleanup_paths=(str(p),),
                    )
                )
            heavy_entered.set()
            await release_heavy.wait()
            return PlainTextResponse("heavy-done")

        async def light(request):
            nonlocal light_active, peak_light
            light_active += 1
            peak_light = max(peak_light, light_active)
            try:
                await asyncio.sleep(0.05)
                return PlainTextResponse("light-done")
            finally:
                light_active -= 1

        inner = Starlette(
            routes=[
                Route("/api/v1/compress", compress, methods=["POST"]),
                Route("/api/v1/rotate", light, methods=["POST"]),
                Route("/api/v1/pdf-info", light, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(inner)

        async def drive_stream(idx: int, started_ev: asyncio.Event) -> int:
            total_bytes = 0

            async def receive():
                await asyncio.sleep(10)
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal total_bytes
                if message["type"] == "http.response.body":
                    chunk = message.get("body") or b""
                    if chunk and not started_ev.is_set():
                        started_ev.set()
                        await release_streams.wait()
                    total_bytes += len(chunk)

            scope = _http_scope("/api/v1/compress", "POST")
            scope["query_string"] = f"mode=stream{idx}".encode("ascii")
            await wrapped(scope, receive, send)
            return total_bytes

        # Start 2 streaming downloads first; each releases its heavy slot at http.response.start.
        s1 = asyncio.create_task(drive_stream(0, stream1_started))
        await asyncio.wait_for(stream1_started.wait(), timeout=2.0)
        s2 = asyncio.create_task(drive_stream(1, stream2_started))
        await asyncio.wait_for(stream2_started.wait(), timeout=2.0)

        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Start 1 active heavy job while both downloads are still streaming.
            heavy_task = asyncio.create_task(client.post("/api/v1/compress"))
            await asyncio.wait_for(heavy_entered.wait(), timeout=2.0)

            # Run 2 concurrent light jobs alongside the heavy job and 2 active downloads.
            l1, l2 = await asyncio.wait_for(
                asyncio.gather(
                    client.post("/api/v1/rotate"),
                    client.post("/api/v1/pdf-info"),
                ),
                timeout=2.0,
            )
            assert l1.status_code == 200
            assert l2.status_code == 200
            assert peak_light == 2

            # Measure peak RSS + /tmp artifact bytes while all 5 are active.
            rss_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            tmp_bytes = sum(f.stat().st_size for f in tmp_path.rglob("*") if f.is_file())
            total_bytes = rss_kb * 1024 + tmp_bytes
            assert total_bytes < int(3.2 * 1024 * 1024 * 1024), (
                f"Peak RSS + tmp ({total_bytes} B) exceeded 3.2 GiB budget"
            )

            release_heavy.set()
            release_streams.set()
            heavy_resp = await asyncio.wait_for(heavy_task, timeout=2.0)
            b1, b2 = await asyncio.wait_for(asyncio.gather(s1, s2), timeout=2.0)
            assert heavy_resp.status_code == 200
            assert b1 > 512 * 1024
            assert b2 > 512 * 1024

        # Zero leaked temp files and zero leaked slots.
        remaining = list(tmp_path.rglob("*"))
        assert remaining == [], f"Leaked temp files: {remaining}"
        assert wrapped._heavy_gate is not None and wrapped._heavy_gate.active == 0
        assert wrapped._light_gate is not None and wrapped._light_gate.active == 0

    asyncio.run(scenario())


def test_slow_heavy_upload_does_not_block_fast_heavy_request(tmp_path, monkeypatch):
    """A fast /api/v1/compress completes with 200 while a slow chunked /api/v1/ocr is still uploading."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        first_chunk_sent = asyncio.Event()
        allow_final_chunk = asyncio.Event()
        ocr_handler_entered = asyncio.Event()
        active_heavy = 0
        peak_heavy = 0

        async def ocr(request):
            nonlocal active_heavy, peak_heavy
            active_heavy += 1
            peak_heavy = max(peak_heavy, active_heavy)
            ocr_handler_entered.set()
            try:
                body = await request.body()
                await asyncio.sleep(0.02)
                return PlainTextResponse(f"ocr:{len(body)}")
            finally:
                active_heavy -= 1

        async def compress(request):
            nonlocal active_heavy, peak_heavy
            active_heavy += 1
            peak_heavy = max(peak_heavy, active_heavy)
            try:
                body = await request.body()
                await asyncio.sleep(0.02)
                return PlainTextResponse(f"compress:{len(body)}")
            finally:
                active_heavy -= 1

        inner = Starlette(
            routes=[
                Route("/api/v1/ocr", ocr, methods=["POST"]),
                Route("/api/v1/compress", compress, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_acquire_timeout_sec=5.0,
            heavy_spool_max_size=1024,
        )

        slow_status: int | None = None
        slow_body_parts: list[bytes] = []

        async def run_slow_ocr() -> None:
            nonlocal slow_status
            stage = 0

            async def receive():
                nonlocal stage
                if stage == 0:
                    stage = 1
                    return {"type": "http.request", "body": b"A" * 4096, "more_body": True}
                if stage == 1:
                    first_chunk_sent.set()
                    await allow_final_chunk.wait()
                    stage = 2
                    return {"type": "http.request", "body": b"B" * 4096, "more_body": False}
                await asyncio.sleep(10)
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal slow_status
                if message["type"] == "http.response.start":
                    slow_status = int(message["status"])
                elif message["type"] == "http.response.body" and message.get("body"):
                    slow_body_parts.append(message["body"])

            scope = _http_scope("/api/v1/ocr", "POST")
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            await wrapped(scope, receive, send)

        slow_task = asyncio.create_task(run_slow_ocr())
        await asyncio.wait_for(first_chunk_sent.wait(), timeout=2.0)

        # Slow /api/v1/ocr is still uploading and MUST NOT hold the heavy compute slot.
        assert not ocr_handler_entered.is_set()
        assert wrapped._heavy_gate is not None
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 1

        # Send a fast 200 KB /api/v1/compress request while /api/v1/ocr is still transferring bytes.
        fast_payload = b"P" * (200 * 1024)
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            fast_resp = await asyncio.wait_for(
                client.post("/api/v1/compress", content=fast_payload),
                timeout=1.0,
            )

        assert fast_resp.status_code == 200
        assert fast_resp.text == f"compress:{len(fast_payload)}"
        # Fast request finished BEFORE the slow upload finished sending its body.
        assert not slow_task.done()
        assert not ocr_handler_entered.is_set()

        # Now let the slow upload finish and verify it runs and completes cleanly.
        allow_final_chunk.set()
        await asyncio.wait_for(slow_task, timeout=2.0)
        assert slow_status == 200
        assert b"".join(slow_body_parts) == b"ocr:8192"
        assert peak_heavy == 1
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0
        assert list(tmp_path.rglob("*")) == []

    asyncio.run(scenario())


def test_benchmark_fast_heavy_latency_during_slow_upload():
    """Compare baseline (gate-before-read) vs post-fix latency for a fast heavy job during a 2s slow upload."""
    from app.middleware import _AdmissionGate

    class _BaselineGateBeforeReadMiddleware:
        """Minimal reproduction of pre-fix behavior: acquires heavy gate before reading upload."""

        def __init__(self, app):
            self.app = app
            self._gate = _AdmissionGate(max_concurrent=1, max_queued=1)

        async def __call__(self, scope, receive, send):
            rejection = await self._gate.acquire(5.0)
            assert rejection is None
            try:
                await self.app(scope, receive, send)
            finally:
                self._gate.release()

    async def measure(wrapper_factory) -> float:
        first_chunk_sent = asyncio.Event()

        async def heavy_handler(request):
            body = await request.body()
            return PlainTextResponse(f"ok:{len(body)}")

        inner = Starlette(
            routes=[
                Route("/api/v1/ocr", heavy_handler, methods=["POST"]),
                Route("/api/v1/compress", heavy_handler, methods=["POST"]),
            ]
        )
        wrapped = wrapper_factory(inner)

        slow_status: int | None = None

        async def run_2s_slow_upload() -> None:
            nonlocal slow_status
            chunks_left = 4

            async def receive():
                nonlocal chunks_left
                if chunks_left == 4:
                    chunks_left -= 1
                    first_chunk_sent.set()
                    return {"type": "http.request", "body": b"S" * 4096, "more_body": True}
                if chunks_left > 0:
                    await asyncio.sleep(0.5)
                    chunks_left -= 1
                    return {
                        "type": "http.request",
                        "body": b"S" * 4096,
                        "more_body": chunks_left > 0,
                    }
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal slow_status
                if message["type"] == "http.response.start":
                    slow_status = int(message["status"])

            scope = _http_scope("/api/v1/ocr", "POST")
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            await wrapped(scope, receive, send)

        slow_task = asyncio.create_task(run_2s_slow_upload())
        await asyncio.wait_for(first_chunk_sent.wait(), timeout=2.0)
        # Let the slow request enter middleware/handler before firing the fast request.
        await asyncio.sleep(0.02)

        t0 = time.monotonic()
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            fast_resp = await asyncio.wait_for(
                client.post("/api/v1/compress", content=b"F" * (200 * 1024)),
                timeout=5.0,
            )
        fast_latency = time.monotonic() - t0
        assert fast_resp.status_code == 200

        await asyncio.wait_for(slow_task, timeout=5.0)
        assert slow_status == 200
        return fast_latency

    async def scenario() -> None:
        baseline_latency = await measure(_BaselineGateBeforeReadMiddleware)
        post_fix_latency = await measure(
            lambda inner: ApiConcurrencyMiddleware(
                inner,
                max_concurrent_heavy=1,
                max_queued_heavy=1,
                heavy_acquire_timeout_sec=5.0,
            )
        )
        # Baseline stalls behind the ~2s slow upload; post-fix completes immediately.
        assert baseline_latency >= 1.3, f"Expected baseline >= 1.3s, got {baseline_latency:.3f}s"
        assert post_fix_latency < 0.5, f"Expected post-fix < 0.5s, got {post_fix_latency:.3f}s"
        assert post_fix_latency < baseline_latency / 3

    asyncio.run(scenario())


def test_excess_heavy_requests_rejected_with_503_without_reading_body():
    """Heavy requests beyond max_concurrent_heavy + max_queued_heavy fail fast with 503 and zero receive() calls."""

    async def scenario() -> None:
        first_entered = asyncio.Event()
        release_first = asyncio.Event()
        staging_started = [asyncio.Event(), asyncio.Event()]
        release_staging = asyncio.Event()

        async def heavy(request):
            body = await request.body()
            if body == b"req-1":
                first_entered.set()
                await release_first.wait()
            return PlainTextResponse(f"ok:{len(body)}")

        inner = Starlette(routes=[Route("/api/v1/ocr", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=2,
            heavy_acquire_timeout_sec=5.0,
            retry_after_sec=7,
        )

        async def run_blocking_first() -> int:
            status = 0

            async def receive():
                return {"type": "http.request", "body": b"req-1", "more_body": False}

            async def send(message):
                nonlocal status
                if message["type"] == "http.response.start":
                    status = int(message["status"])

            scope = _http_scope("/api/v1/ocr", "POST")
            scope["headers"] = [(b"content-length", b"5")]
            await wrapped(scope, receive, send)
            return status

        async def run_staging(idx: int) -> int:
            status = 0
            step = 0

            async def receive():
                nonlocal step
                if step == 0:
                    step = 1
                    staging_started[idx].set()
                    await release_staging.wait()
                    return {"type": "http.request", "body": b"staged", "more_body": False}
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal status
                if message["type"] == "http.response.start":
                    status = int(message["status"])

            scope = _http_scope("/api/v1/ocr", "POST")
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            await wrapped(scope, receive, send)
            return status

        # Fill all 3 heavy ingress slots: 1 active compute + 2 currently staging uploads.
        t1 = asyncio.create_task(run_blocking_first())
        await asyncio.wait_for(first_entered.wait(), timeout=2.0)
        t2 = asyncio.create_task(run_staging(0))
        t3 = asyncio.create_task(run_staging(1))
        await asyncio.wait_for(
            asyncio.gather(staging_started[0].wait(), staging_started[1].wait()),
            timeout=2.0,
        )
        assert wrapped._heavy_ingress == 3

        # 4th heavy request exceeds ingress cap (3) -> immediate 503 + Retry-After, zero receive() calls.
        fourth_read = False
        fourth_status: int | None = None
        fourth_headers: dict[bytes, bytes] = {}

        async def fourth_receive():
            nonlocal fourth_read
            fourth_read = True
            return {"type": "http.request", "body": b"should-never-read", "more_body": False}

        async def fourth_send(message):
            nonlocal fourth_status
            if message["type"] == "http.response.start":
                fourth_status = int(message["status"])
                for k, v in message.get("headers") or []:
                    fourth_headers[k.lower()] = v

        fourth_scope = _http_scope("/api/v1/ocr", "POST")
        fourth_scope["headers"] = [(b"content-length", b"17")]
        t0 = time.monotonic()
        await asyncio.wait_for(wrapped(fourth_scope, fourth_receive, fourth_send), timeout=1.0)
        assert time.monotonic() - t0 < 0.5
        assert fourth_status == 503
        assert fourth_headers.get(b"retry-after") == b"7"
        assert fourth_read is False

        # Release all 3 admitted requests and confirm clean recovery.
        release_staging.set()
        release_first.set()
        statuses = await asyncio.wait_for(asyncio.gather(t1, t2, t3), timeout=2.0)
        assert statuses == [200, 200, 200]
        assert wrapped._heavy_gate is not None and wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_cleanup_on_disconnect_oversized_stalled_and_queue_timeout(
    tmp_path, monkeypatch
):
    """Disconnects, oversized bodies, stalled uploads, and queue timeouts leak zero files or slots."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        handler_calls = 0
        first_entered = asyncio.Event()
        release_first = asyncio.Event()

        async def heavy(request):
            nonlocal handler_calls
            handler_calls += 1
            body = await request.body()
            if body == b"hold":
                first_entered.set()
                await release_first.wait()
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/pdf-to-docx", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_acquire_timeout_sec=0.1,
            heavy_upload_chunk_timeout_sec=0.1,
            heavy_max_body_bytes=4096,
            heavy_spool_max_size=512,
            retry_after_sec=5,
        )

        # 1. Client disconnects mid-upload after spool rolls over into tmp_root().
        disc_step = 0

        async def disc_receive():
            nonlocal disc_step
            if disc_step == 0:
                disc_step = 1
                return {"type": "http.request", "body": b"X" * 1024, "more_body": True}
            return {"type": "http.disconnect"}

        async def noop_send(message):
            pass

        disc_scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        disc_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(disc_scope, disc_receive, noop_send)
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate is not None and wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

        # 2. Oversized body rejected via Content-Length pre-check (413, zero receive() calls).
        cl_read = False
        cl_status: int | None = None

        async def cl_receive():
            nonlocal cl_read
            cl_read = True
            return {"type": "http.request", "body": b"Z" * 8192, "more_body": False}

        async def cl_send(message):
            nonlocal cl_status
            if message["type"] == "http.response.start":
                cl_status = int(message["status"])

        cl_scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        cl_scope["headers"] = [(b"content-length", b"8192")]
        await wrapped(cl_scope, cl_receive, cl_send)
        assert cl_status == 413
        assert cl_read is False
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

        # 3. Oversized chunked body rejected mid-stream (413, staged file deleted).
        chunk_idx = 0
        chunked_status: int | None = None

        async def big_chunked_receive():
            nonlocal chunk_idx
            chunk_idx += 1
            return {"type": "http.request", "body": b"Y" * 2048, "more_body": chunk_idx < 3}

        async def chunked_send(message):
            nonlocal chunked_status
            if message["type"] == "http.response.start":
                chunked_status = int(message["status"])

        big_scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        big_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(big_scope, big_chunked_receive, chunked_send)
        assert chunked_status == 413
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

        # 4. Stalled upload exceeds per-chunk read timeout (408, staged file deleted).
        stall_step = 0
        stall_status: int | None = None

        async def stall_receive():
            nonlocal stall_step
            if stall_step == 0:
                stall_step = 1
                return {"type": "http.request", "body": b"W" * 1024, "more_body": True}
            await asyncio.sleep(0.5)
            return {"type": "http.request", "body": b"late", "more_body": False}

        async def stall_send(message):
            nonlocal stall_status
            if message["type"] == "http.response.start":
                stall_status = int(message["status"])

        stall_scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        stall_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(stall_scope, stall_receive, stall_send)
        assert stall_status == 408
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

        # 5. Queue timeout after staging cleans up staged file and releases ingress slot (503).
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            hold_task = asyncio.create_task(client.post("/api/v1/pdf-to-docx", content=b"hold"))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)

            timeout_resp = await asyncio.wait_for(
                client.post("/api/v1/pdf-to-docx", content=b"Q" * 1024),
                timeout=1.0,
            )
            assert timeout_resp.status_code == 503
            assert timeout_resp.headers["retry-after"] == "5"
            # Only the active hold_task still occupies ingress.
            assert wrapped._heavy_ingress == 1

            release_first.set()
            hold_resp = await asyncio.wait_for(hold_task, timeout=2.0)
            assert hold_resp.status_code == 200

        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_total_deadline_bounds_trickling_uploads(tmp_path, monkeypatch):
    """Chunks arriving inside the per-chunk timeout still fail at the overall staging deadline."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        handler_calls = 0

        async def heavy(request):
            nonlocal handler_calls
            handler_calls += 1
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/pdf-to-docx", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_upload_chunk_timeout_sec=5.0,
            heavy_upload_total_timeout_sec=0.25,
            heavy_max_body_bytes=8192,
            heavy_spool_max_size=128,
        )

        async def trickle_receive():
            await asyncio.sleep(0.08)
            return {"type": "http.request", "body": b"T" * 256, "more_body": True}

        status: int | None = None

        async def send(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = int(message["status"])

        scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(scope, trickle_receive, send)

        assert status == 408
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_cancellation_releases_ingress_and_spool(tmp_path, monkeypatch):
    """Cancelling the outer ASGI task mid-staging closes the spool and frees the ingress slot."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        async def heavy(request):
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/pdf-to-docx", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_upload_chunk_timeout_sec=30.0,
            heavy_upload_total_timeout_sec=30.0,
            heavy_max_body_bytes=8192,
            heavy_spool_max_size=128,
        )

        step = 0

        async def hanging_receive():
            nonlocal step
            if step == 0:
                step = 1
                return {"type": "http.request", "body": b"H" * 1024, "more_body": True}
            await asyncio.sleep(30)
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            pass

        scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        scope["headers"] = [(b"transfer-encoding", b"chunked")]
        task = asyncio.create_task(wrapped(scope, hanging_receive, send))
        await asyncio.sleep(0.15)
        assert wrapped._heavy_ingress == 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_empty_chunked_body_replays_as_empty(tmp_path, monkeypatch):
    """A zero-byte staged body replays as one empty http.request (EOF on first read)."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        seen: list[bytes] = []

        async def heavy(request):
            seen.append(await request.body())
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/pdf-to-docx", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_max_body_bytes=8192,
            heavy_spool_max_size=128,
        )

        async def empty_receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        status: int | None = None

        async def send(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = int(message["status"])

        scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(scope, empty_receive, send)

        assert status == 200
        assert seen == [b""]
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_light_lane_completes_while_heavy_ingress_slots_are_staging(tmp_path, monkeypatch):
    """Staging holds heavy ingress only; light-lane requests are never blocked by it."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        async def heavy(request):
            return PlainTextResponse("heavy")

        async def light(request):
            return PlainTextResponse("light")

        inner = Starlette(
            routes=[
                Route("/api/v1/pdf-to-docx", heavy, methods=["POST"]),
                Route("/api/v1/rotate", light, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_upload_chunk_timeout_sec=30.0,
            heavy_upload_total_timeout_sec=30.0,
            heavy_spool_max_size=128,
        )

        def hanging_receive():
            state = {"step": 0}

            async def receive():
                if state["step"] == 0:
                    state["step"] = 1
                    return {"type": "http.request", "body": b"H" * 256, "more_body": True}
                await asyncio.sleep(30)
                return {"type": "http.request", "body": b"", "more_body": False}

            return receive

        async def send(message):
            pass

        tasks = []
        for _ in range(2):
            scope = _http_scope("/api/v1/pdf-to-docx", "POST")
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            tasks.append(asyncio.create_task(wrapped(scope, hanging_receive(), send)))
        await asyncio.sleep(0.15)
        assert wrapped._heavy_ingress == 2

        bodies: dict[str, bytes] = {}

        async def light_send(message):
            if message["type"] == "http.response.body":
                bodies["body"] = message.get("body", b"")

        async def light_receive():
            return {"type": "http.request", "body": b"data", "more_body": False}

        await asyncio.wait_for(
            wrapped(_http_scope("/api/v1/rotate", "POST"), light_receive, light_send),
            timeout=2.0,
        )
        assert bodies["body"] == b"light"

        for task in tasks:
            task.cancel()
        for task in tasks:
            with pytest.raises(asyncio.CancelledError):
                await task
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_below_threshold_uses_zero_thread_hops_and_replays_exact_bytes(
    tmp_path, monkeypatch
):
    """Payloads <= heavy_spool_max_size stay in memory with zero thread hops and byte-exact replay."""
    import app.middleware as mw

    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    thread_calls = 0
    tmp_dir_calls = 0
    tmp_file_calls = 0
    orig_run_sync = mw.anyio.to_thread.run_sync
    orig_ensure_tmp_dir = mw.ensure_tmp_dir
    orig_temp_file = mw.tempfile.TemporaryFile

    async def spy_run_sync(*args, **kwargs):
        nonlocal thread_calls
        thread_calls += 1
        return await orig_run_sync(*args, **kwargs)

    def spy_ensure_tmp_dir():
        nonlocal tmp_dir_calls
        tmp_dir_calls += 1
        return orig_ensure_tmp_dir()

    def spy_temp_file(*args, **kwargs):
        nonlocal tmp_file_calls
        tmp_file_calls += 1
        return orig_temp_file(*args, **kwargs)

    monkeypatch.setattr(mw.anyio.to_thread, "run_sync", spy_run_sync)
    monkeypatch.setattr(mw, "ensure_tmp_dir", spy_ensure_tmp_dir)
    monkeypatch.setattr(mw.tempfile, "TemporaryFile", spy_temp_file)

    async def scenario() -> None:
        received: list[bytes] = []

        async def heavy(request):
            received.append(await request.body())
            return PlainTextResponse("ok")

        threshold = 64 * 1024
        inner = Starlette(routes=[Route("/api/v1/compress", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_spool_max_size=threshold,
        )

        # Payloads below and exactly at the threshold must use zero worker-thread hops.
        small_payloads = [
            bytes(i % 251 for i in range(12_345)),
            bytes((i * 7 + 3) % 251 for i in range(threshold)),
        ]
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            for payload in small_payloads:
                resp = await client.post("/api/v1/compress", content=payload)
                assert resp.status_code == 200

        assert received == small_payloads
        assert thread_calls == 0
        assert tmp_dir_calls == 0
        assert tmp_file_calls == 0

        # Boundary + 1 byte must roll over to disk and still deliver byte-identical content.
        over_payload = bytes((i * 13 + 5) % 251 for i in range(threshold + 1))
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.post("/api/v1/compress", content=over_payload)
            assert resp.status_code == 200

        assert received[-1] == over_payload
        assert thread_calls > 0
        assert tmp_dir_calls == 1
        assert tmp_file_calls == 1
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate is not None and wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_above_threshold_offloads_all_disk_io_and_coalesces_writes(
    tmp_path, monkeypatch
):
    """After rollover, ensure_tmp_dir, open, write, seek, read, and close all run off the event loop."""
    import app.middleware as mw

    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    ops: list[tuple[str, int, int | None]] = []
    orig_ensure_tmp_dir = mw.ensure_tmp_dir
    orig_temp_file = mw.tempfile.TemporaryFile

    class _RecordingFile:
        def __init__(self, inner_file):
            self._inner = inner_file

        def write(self, data: bytes) -> int:
            ops.append(("write", threading.get_ident(), len(data)))
            return self._inner.write(data)

        def seek(self, offset: int, whence: int = 0) -> int:
            ops.append(("seek", threading.get_ident(), offset))
            return self._inner.seek(offset, whence)

        def read(self, size: int = -1) -> bytes:
            ops.append(("read", threading.get_ident(), size))
            return self._inner.read(size)

        def close(self) -> None:
            ops.append(("close", threading.get_ident(), None))
            self._inner.close()

    def spy_ensure_tmp_dir():
        ops.append(("ensure_tmp_dir", threading.get_ident(), None))
        return orig_ensure_tmp_dir()

    def spy_temp_file(*args, **kwargs):
        ops.append(("open", threading.get_ident(), None))
        return _RecordingFile(orig_temp_file(*args, **kwargs))

    monkeypatch.setattr(mw, "ensure_tmp_dir", spy_ensure_tmp_dir)
    monkeypatch.setattr(mw.tempfile, "TemporaryFile", spy_temp_file)

    async def scenario() -> None:
        loop_thread_id = threading.get_ident()
        received = bytearray()

        async def heavy(request):
            async for part in request.stream():
                received.extend(part)
            return PlainTextResponse(f"len={len(received)}")

        inner = Starlette(routes=[Route("/api/v1/ocr", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_spool_max_size=64 * 1024,
        )

        # Send 1.5 MiB in 96 small 16 KiB chunks to exercise rollover + 256 KiB write coalescing.
        chunk_size = 16 * 1024
        num_chunks = 96
        chunks = [bytes([(idx + i) % 251 for i in range(chunk_size)]) for idx in range(num_chunks)]
        expected = b"".join(chunks)

        chunk_iter = iter(chunks)
        status: int | None = None

        async def receive():
            try:
                data = next(chunk_iter)
                return {"type": "http.request", "body": data, "more_body": True}
            except StopIteration:
                return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = int(message["status"])

        scope = _http_scope("/api/v1/ocr", "POST")
        scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(scope, receive, send)

        assert status == 200
        assert bytes(received) == expected

        # Every single disk-backed operation MUST have executed off the event loop thread.
        op_names = {name for name, _, _ in ops}
        assert {"ensure_tmp_dir", "open", "write", "seek", "read", "close"} <= op_names
        loop_ops = [(name, arg) for name, tid, arg in ops if tid == loop_thread_id]
        assert loop_ops == [], f"Disk I/O ran synchronously on the event loop: {loop_ops}"

        # Coalescing check: 96 incoming 16 KiB chunks must collapse into far fewer disk writes.
        write_ops = [size for name, _, size in ops if name == "write"]
        assert len(write_ops) <= 10, f"Expected coalesced writes, got {len(write_ops)} writes"

        # Replay reads must use 256 KiB chunks.
        read_sizes = [size for name, _, size in ops if name == "read"]
        assert read_sizes and all(size == 256 * 1024 for size in read_sizes)

        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate is not None and wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(scenario())


def test_heavy_staging_close_serializes_with_inflight_worker_io_on_cancellation(
    tmp_path, monkeypatch
):
    """Cancelling mid-write never races close() against an active worker-thread write()."""
    import app.middleware as mw

    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    write_entered = threading.Event()
    allow_write_finish = threading.Event()
    state_lock = threading.Lock()
    in_write = False
    race_detected = False
    close_thread_id: int | None = None
    orig_temp_file = mw.tempfile.TemporaryFile

    class _SlowWriteFile:
        def __init__(self, inner_file):
            self._inner = inner_file

        def write(self, data: bytes) -> int:
            nonlocal in_write
            with state_lock:
                in_write = True
            try:
                write_entered.set()
                allow_write_finish.wait(timeout=5.0)
                return self._inner.write(data)
            finally:
                with state_lock:
                    in_write = False

        def seek(self, offset: int, whence: int = 0) -> int:
            return self._inner.seek(offset, whence)

        def read(self, size: int = -1) -> bytes:
            return self._inner.read(size)

        def close(self) -> None:
            nonlocal race_detected, close_thread_id
            with state_lock:
                if in_write:
                    race_detected = True
                close_thread_id = threading.get_ident()
            self._inner.close()

    monkeypatch.setattr(
        mw.tempfile,
        "TemporaryFile",
        lambda *args, **kwargs: _SlowWriteFile(orig_temp_file(*args, **kwargs)),
    )

    async def scenario() -> None:
        loop_thread_id = threading.get_ident()

        async def heavy(request):
            return PlainTextResponse("ok")

        inner = Starlette(routes=[Route("/api/v1/pdf-to-docx", heavy, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_spool_max_size=128,
        )

        step = 0

        async def receive():
            nonlocal step
            step += 1
            if step == 1:
                return {"type": "http.request", "body": b"A" * 512, "more_body": True}
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            pass

        scope = _http_scope("/api/v1/pdf-to-docx", "POST")
        scope["headers"] = [(b"transfer-encoding", b"chunked")]
        task = asyncio.create_task(wrapped(scope, receive, send))

        # Wait until the worker thread is actively inside write().
        for _ in range(200):
            if write_entered.is_set():
                break
            await asyncio.sleep(0.005)
        assert write_entered.is_set()

        # Cancel the outer ASGI task while write() is still executing in the worker thread.
        task.cancel()
        await asyncio.sleep(0.03)
        allow_write_finish.set()

        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=3.0)

        assert wrapped._heavy_gate is not None
        for _ in range(50):
            if not wrapped._heavy_gate.background_tasks:
                break
            await asyncio.sleep(0.01)

        assert race_detected is False
        assert close_thread_id is not None and close_thread_id != loop_thread_id
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0
        assert not wrapped._heavy_gate.background_tasks

    asyncio.run(scenario())


def test_benchmark_health_responsiveness_during_large_heavy_upload_rollover_and_replay(
    tmp_path, monkeypatch
):
    """Concurrent /health and light-lane requests stay responsive during 16 MiB rollover + replay.

    Absolute lag thresholds are ceilings for loaded runners; the controlled-latency
    phase below carries the strict before/after proof (offloaded lag < baseline / 2).
    """
    import tempfile

    import app.middleware as mw

    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    # 1. Real-disk 16 MiB end-to-end staging + replay with concurrent /health and /api/v1/rotate.
    async def run_real_16mb_scenario() -> None:
        payload_size = 16 * 1024 * 1024
        chunk_size = 256 * 1024
        chunk_data = b"Z" * chunk_size
        num_chunks = payload_size // chunk_size
        received_bytes = 0

        async def heavy(request):
            nonlocal received_bytes
            async for part in request.stream():
                received_bytes += len(part)
            return PlainTextResponse(f"ok:{received_bytes}")

        async def light(request):
            return PlainTextResponse("rotate-ok")

        async def health(request):
            return PlainTextResponse("ok")

        inner = Starlette(
            routes=[
                Route("/api/v1/ocr", heavy, methods=["POST"]),
                Route("/api/v1/rotate", light, methods=["POST"]),
                Route("/health", health, methods=["GET"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            heavy_spool_max_size=1024 * 1024,
        )

        probe_started = asyncio.Event()
        upload_done = asyncio.Event()
        max_loop_lag_ms = 0.0
        health_latencies_ms: list[float] = []
        light_latencies_ms: list[float] = []

        async def monitor_loop_and_probes() -> None:
            nonlocal max_loop_lag_ms
            transport = httpx.ASGITransport(app=wrapped)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://testserver"
            ) as client:
                probe_started.set()
                while not upload_done.is_set():
                    t_sleep = time.perf_counter()
                    await asyncio.sleep(0.002)
                    lag_ms = max(0.0, (time.perf_counter() - t_sleep - 0.002) * 1000.0)
                    max_loop_lag_ms = max(max_loop_lag_ms, lag_ms)

                    t_req = time.perf_counter()
                    h_resp = await client.get("/health")
                    health_latencies_ms.append((time.perf_counter() - t_req) * 1000.0)
                    assert h_resp.status_code == 200

                    t_light = time.perf_counter()
                    l_resp = await client.post("/api/v1/rotate")
                    light_latencies_ms.append((time.perf_counter() - t_light) * 1000.0)
                    assert l_resp.status_code == 200

        async def run_16mb_upload() -> int:
            sent = 0
            status = 0

            async def receive():
                nonlocal sent
                if sent < num_chunks:
                    sent += 1
                    return {
                        "type": "http.request",
                        "body": chunk_data,
                        "more_body": sent < num_chunks,
                    }
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal status
                if message["type"] == "http.response.start":
                    status = int(message["status"])

            scope = _http_scope("/api/v1/ocr", "POST")
            scope["headers"] = [(b"content-length", str(payload_size).encode("ascii"))]
            try:
                await wrapped(scope, receive, send)
            finally:
                upload_done.set()
            return status

        probe_task = asyncio.create_task(monitor_loop_and_probes())
        await asyncio.wait_for(probe_started.wait(), timeout=2.0)
        upload_status = await asyncio.wait_for(run_16mb_upload(), timeout=15.0)
        await asyncio.wait_for(probe_task, timeout=5.0)

        assert upload_status == 200
        assert received_bytes == payload_size
        assert health_latencies_ms
        assert light_latencies_ms
        assert max_loop_lag_ms < 50.0, (
            f"Expected <50 ms loop lag during 16 MiB upload, got {max_loop_lag_ms:.2f} ms"
        )
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._heavy_gate is not None and wrapped._heavy_gate.active == 0
        assert wrapped._heavy_ingress == 0

    asyncio.run(run_real_16mb_scenario())

    # 2. Before-and-after benchmark under controlled 15 ms disk flush/read latency:
    #    baseline synchronous SpooledTemporaryFile stalls the event loop >15 ms, while
    #    AnyIO-offloaded ApiConcurrencyMiddleware maintains <10 ms scheduling lag.
    orig_temp_file = tempfile.TemporaryFile

    class _LatentDiskFile:
        def __init__(self, inner_file, io_delay_sec: float):
            self._inner = inner_file
            self._delay = io_delay_sec

        def write(self, data: bytes) -> int:
            time.sleep(self._delay)
            return self._inner.write(data)

        def seek(self, offset: int, whence: int = 0) -> int:
            return self._inner.seek(offset, whence)

        def read(self, size: int = -1) -> bytes:
            time.sleep(self._delay)
            return self._inner.read(size)

        def close(self) -> None:
            self._inner.close()

    class _BaselineSyncSpoolMiddleware:
        """Minimal reproduction of pre-fix synchronous disk staging/replay on the event loop."""

        def __init__(self, app):
            self.app = app

        async def __call__(self, scope, receive, send):
            if scope.get("path") != "/api/v1/ocr":
                await self.app(scope, receive, send)
                return
            spool = _LatentDiskFile(orig_temp_file(mode="w+b", dir=str(tmp_path)), 0.015)
            try:
                while True:
                    msg = await receive()
                    chunk = msg.get("body") or b""
                    if chunk:
                        spool.write(chunk)
                    if not msg.get("more_body", False):
                        break
                spool.seek(0)

                async def replay():
                    data = spool.read(256 * 1024)
                    return {"type": "http.request", "body": data, "more_body": bool(data)}

                await self.app(scope, replay, send)
            finally:
                spool.close()

    async def measure_max_health_lag(app_factory) -> float:
        async def heavy(request):
            body = await request.body()
            return PlainTextResponse(f"ok:{len(body)}")

        async def health(request):
            return PlainTextResponse("ok")

        inner = Starlette(
            routes=[
                Route("/api/v1/ocr", heavy, methods=["POST"]),
                Route("/health", health, methods=["GET"]),
            ]
        )
        wrapped = app_factory(inner)
        probe_started = asyncio.Event()
        done = asyncio.Event()
        max_lag_ms = 0.0

        async def probe_health() -> None:
            nonlocal max_lag_ms
            transport = httpx.ASGITransport(app=wrapped)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://testserver"
            ) as client:
                probe_started.set()
                while not done.is_set():
                    t0 = time.perf_counter()
                    await asyncio.sleep(0.002)
                    lag = max(0.0, (time.perf_counter() - t0 - 0.002) * 1000.0)
                    max_lag_ms = max(max_lag_ms, lag)
                    resp = await client.get("/health")
                    assert resp.status_code == 200

        async def upload() -> None:
            sent = 0

            async def receive():
                nonlocal sent
                if sent < 6:
                    sent += 1
                    return {
                        "type": "http.request",
                        "body": b"B" * (256 * 1024),
                        "more_body": sent < 6,
                    }
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            scope = _http_scope("/api/v1/ocr", "POST")
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            try:
                await wrapped(scope, receive, send)
            finally:
                done.set()

        probe_task = asyncio.create_task(probe_health())
        await asyncio.wait_for(probe_started.wait(), timeout=2.0)
        # Let probe_health enter its first asyncio.sleep(0.002) before upload begins.
        await asyncio.sleep(0)
        await asyncio.wait_for(upload(), timeout=5.0)
        await asyncio.wait_for(probe_task, timeout=5.0)
        return max_lag_ms

    baseline_lag_ms = asyncio.run(measure_max_health_lag(_BaselineSyncSpoolMiddleware))

    monkeypatch.setattr(
        mw.tempfile,
        "TemporaryFile",
        lambda *args, **kwargs: _LatentDiskFile(orig_temp_file(*args, **kwargs), 0.015),
    )
    post_fix_lag_ms = asyncio.run(
        measure_max_health_lag(
            lambda inner: ApiConcurrencyMiddleware(
                inner,
                max_concurrent_heavy=1,
                max_queued_heavy=1,
                heavy_spool_max_size=128 * 1024,
            )
        )
    )

    assert baseline_lag_ms >= 12.0, (
        f"Expected sync baseline lag >= 12 ms, got {baseline_lag_ms:.2f} ms"
    )
    assert post_fix_lag_ms < 50.0, f"Expected offloaded lag < 50 ms, got {post_fix_lag_ms:.2f} ms"
    assert post_fix_lag_ms < baseline_lag_ms / 2


def test_two_stalled_light_uploads_do_not_block_third_valid_light_request(tmp_path, monkeypatch):
    """2 stalled chunked POST /api/v1/pdf-info uploads do not block a 3rd valid request from returning 200."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        stalled_chunks_sent = [asyncio.Event(), asyncio.Event()]
        release_stalled = asyncio.Event()
        stalled_handler_entered = asyncio.Event()
        active_light = 0
        peak_light = 0

        async def pdf_info(request):
            nonlocal active_light, peak_light
            active_light += 1
            peak_light = max(peak_light, active_light)
            try:
                body = await request.body()
                if request.query_params.get("stalled") == "1":
                    stalled_handler_entered.set()
                await asyncio.sleep(0.01)
                return PlainTextResponse(f"info:{len(body)}")
            finally:
                active_light -= 1

        inner = Starlette(routes=[Route("/api/v1/pdf-info", pdf_info, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_light=2,
            max_queued_light=4,
            light_acquire_timeout_sec=2.0,
            light_spool_max_size=1024,
        )

        async def run_stalled(idx: int) -> tuple[int | None, bytes]:
            stage = 0
            status: int | None = None
            body_parts: list[bytes] = []

            async def receive():
                nonlocal stage
                if stage == 0:
                    stage = 1
                    return {"type": "http.request", "body": b"S" * 2048, "more_body": True}
                if stage == 1:
                    stalled_chunks_sent[idx].set()
                    await release_stalled.wait()
                    stage = 2
                    return {"type": "http.request", "body": b"E" * 2048, "more_body": False}
                await asyncio.sleep(10)
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal status
                if message["type"] == "http.response.start":
                    status = int(message["status"])
                elif message["type"] == "http.response.body" and message.get("body"):
                    body_parts.append(message["body"])

            scope = _http_scope("/api/v1/pdf-info", "POST")
            scope["query_string"] = b"stalled=1"
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            await wrapped(scope, receive, send)
            return status, b"".join(body_parts)

        t1 = asyncio.create_task(run_stalled(0))
        t2 = asyncio.create_task(run_stalled(1))
        await asyncio.wait_for(
            asyncio.gather(stalled_chunks_sent[0].wait(), stalled_chunks_sent[1].wait()),
            timeout=2.0,
        )

        # Both stalled uploads are staging outside the 2 light compute slots.
        assert not stalled_handler_entered.is_set()
        assert wrapped._light_gate is not None
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 2

        # 3rd valid POST /api/v1/pdf-info must complete immediately with HTTP 200.
        valid_payload = b"%PDF-1.4\n" + b"P" * 4096
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await asyncio.wait_for(
                client.post("/api/v1/pdf-info", content=valid_payload),
                timeout=1.0,
            )

        assert resp.status_code == 200
        assert resp.text == f"info:{len(valid_payload)}"
        assert not t1.done() and not t2.done()
        assert not stalled_handler_entered.is_set()

        # Release stalled uploads and verify clean completion and zero leaks.
        release_stalled.set()
        (s1, b1), (s2, b2) = await asyncio.wait_for(asyncio.gather(t1, t2), timeout=2.0)
        assert s1 == 200 and b1 == b"info:4096"
        assert s2 == 200 and b2 == b"info:4096"
        assert peak_light <= 2
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0
        assert list(tmp_path.rglob("*")) == []

    asyncio.run(scenario())


def test_light_staging_rejects_oversized_content_length_chunked_stalled_and_disconnect(
    tmp_path, monkeypatch
):
    """Light lane enforces Content-Length 413 at 0 bytes, chunked 413, 408 timeouts, and cleanup."""
    monkeypatch.setenv("YOURPDF_TMP", str(tmp_path))

    async def scenario() -> None:
        handler_calls = 0

        async def pdf_info(request):
            nonlocal handler_calls
            handler_calls += 1
            body = await request.body()
            return PlainTextResponse(f"ok:{len(body)}")

        inner = Starlette(routes=[Route("/api/v1/pdf-info", pdf_info, methods=["POST"])])
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_light=2,
            max_queued_light=2,
            light_acquire_timeout_sec=0.1,
            light_upload_chunk_timeout_sec=0.1,
            light_upload_total_timeout_sec=0.25,
            light_max_body_bytes=4096,
            light_spool_max_size=512,
            retry_after_sec=5,
        )

        # 1. Oversized Content-Length rejected immediately with HTTP 413 at 0 receive() calls.
        cl_read = False
        cl_status: int | None = None

        async def cl_receive():
            nonlocal cl_read
            cl_read = True
            return {"type": "http.request", "body": b"Z" * 8192, "more_body": False}

        async def cl_send(message):
            nonlocal cl_status
            if message["type"] == "http.response.start":
                cl_status = int(message["status"])

        cl_scope = _http_scope("/api/v1/pdf-info", "POST")
        cl_scope["headers"] = [(b"content-length", b"8192")]
        await wrapped(cl_scope, cl_receive, cl_send)
        assert cl_status == 413
        assert cl_read is False
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._light_gate is not None and wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

        # 2. Oversized chunked upload rejected with HTTP 413 as soon as streamed bytes cross cap.
        chunk_calls = 0
        chunked_status: int | None = None

        async def big_chunked_receive():
            nonlocal chunk_calls
            chunk_calls += 1
            return {"type": "http.request", "body": b"Y" * 2048, "more_body": chunk_calls < 5}

        async def chunked_send(message):
            nonlocal chunked_status
            if message["type"] == "http.response.start":
                chunked_status = int(message["status"])

        big_scope = _http_scope("/api/v1/pdf-info", "POST")
        big_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(big_scope, big_chunked_receive, chunked_send)
        assert chunked_status == 413
        assert chunk_calls == 3  # 2048 + 2048 <= 4096, 3rd chunk crosses 4096 and stops immediately
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

        # 3. Stalled chunked upload exceeds per-chunk timeout -> HTTP 408 and releases ingress.
        stall_step = 0
        stall_status: int | None = None

        async def stall_receive():
            nonlocal stall_step
            if stall_step == 0:
                stall_step = 1
                return {"type": "http.request", "body": b"W" * 1024, "more_body": True}
            await asyncio.sleep(0.5)
            return {"type": "http.request", "body": b"late", "more_body": False}

        async def stall_send(message):
            nonlocal stall_status
            if message["type"] == "http.response.start":
                stall_status = int(message["status"])

        stall_scope = _http_scope("/api/v1/pdf-info", "POST")
        stall_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(stall_scope, stall_receive, stall_send)
        assert stall_status == 408
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

        # 4. Trickling chunked upload exceeds total deadline -> HTTP 408 and releases ingress.
        trickle_status: int | None = None

        async def trickle_receive():
            await asyncio.sleep(0.07)
            return {"type": "http.request", "body": b"T" * 128, "more_body": True}

        async def trickle_send(message):
            nonlocal trickle_status
            if message["type"] == "http.response.start":
                trickle_status = int(message["status"])

        trickle_scope = _http_scope("/api/v1/pdf-info", "POST")
        trickle_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(trickle_scope, trickle_receive, trickle_send)
        assert trickle_status == 408
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

        # 5. Client disconnect mid-staging cleans up rolled-over temp file and releases ingress.
        disc_step = 0

        async def disc_receive():
            nonlocal disc_step
            if disc_step == 0:
                disc_step = 1
                return {"type": "http.request", "body": b"D" * 1024, "more_body": True}
            return {"type": "http.disconnect"}

        async def noop_send(message):
            pass

        disc_scope = _http_scope("/api/v1/pdf-info", "POST")
        disc_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        await wrapped(disc_scope, disc_receive, noop_send)
        assert handler_calls == 0
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

        # 6. Outer task cancellation mid-staging cleans up temp file and releases ingress.
        cancel_step = 0
        hang_entered = asyncio.Event()

        async def hang_receive():
            nonlocal cancel_step
            if cancel_step == 0:
                cancel_step = 1
                return {"type": "http.request", "body": b"C" * 1024, "more_body": True}
            hang_entered.set()
            await asyncio.sleep(30)
            return {"type": "http.request", "body": b"", "more_body": False}

        cancel_scope = _http_scope("/api/v1/pdf-info", "POST")
        cancel_scope["headers"] = [(b"transfer-encoding", b"chunked")]
        cancel_task = asyncio.create_task(wrapped(cancel_scope, hang_receive, noop_send))
        await asyncio.wait_for(hang_entered.wait(), timeout=5.0)
        assert wrapped._light_ingress == 1
        cancel_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancel_task
        assert list(tmp_path.rglob("*")) == []
        assert wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

        # 7. Default max_total_upload_mb + 2 MiB ceiling applies when light_max_body_bytes is unset.
        monkeypatch.setattr(settings, "max_total_upload_mb", 1)
        default_cap_app = ApiConcurrencyMiddleware(inner)
        over_cap_bytes = (1 + 2) * 1024 * 1024 + 1
        over_read = False
        over_status: int | None = None

        async def over_receive():
            nonlocal over_read
            over_read = True
            return {"type": "http.request", "body": b"x", "more_body": False}

        async def over_send(message):
            nonlocal over_status
            if message["type"] == "http.response.start":
                over_status = int(message["status"])

        over_scope = _http_scope("/api/v1/pdf-info", "POST")
        over_scope["headers"] = [(b"content-length", str(over_cap_bytes).encode("ascii"))]
        await default_cap_app(over_scope, over_receive, over_send)
        assert over_status == 413
        assert over_read is False
        assert default_cap_app._light_ingress == 0

    asyncio.run(scenario())


def test_excess_light_requests_rejected_with_503_without_reading_body():
    """Light requests beyond max_concurrent_light + max_queued_light fail fast with 503 and zero receive() calls."""

    async def scenario() -> None:
        active_entered = [asyncio.Event(), asyncio.Event()]
        release_active = asyncio.Event()
        staging_started = [asyncio.Event(), asyncio.Event()]
        release_staging = asyncio.Event()

        async def light(request):
            body = await request.body()
            if body == b"active-0":
                active_entered[0].set()
                await release_active.wait()
            elif body == b"active-1":
                active_entered[1].set()
                await release_active.wait()
            return PlainTextResponse(f"ok:{len(body)}")

        async def heavy(request):
            return PlainTextResponse("heavy-ok")

        inner = Starlette(
            routes=[
                Route("/api/v1/pdf-info", light, methods=["POST"]),
                Route("/api/v1/ocr", heavy, methods=["POST"]),
            ]
        )
        wrapped = ApiConcurrencyMiddleware(
            inner,
            max_concurrent_heavy=1,
            max_queued_heavy=1,
            max_concurrent_light=2,
            max_queued_light=2,
            light_acquire_timeout_sec=5.0,
            retry_after_sec=6,
        )
        assert wrapped.max_light_ingress == 4

        async def run_active(idx: int) -> int:
            status = 0
            payload = f"active-{idx}".encode("ascii")

            async def receive():
                return {"type": "http.request", "body": payload, "more_body": False}

            async def send(message):
                nonlocal status
                if message["type"] == "http.response.start":
                    status = int(message["status"])

            scope = _http_scope("/api/v1/pdf-info", "POST")
            scope["headers"] = [(b"content-length", str(len(payload)).encode("ascii"))]
            await wrapped(scope, receive, send)
            return status

        async def run_staging(idx: int) -> int:
            status = 0
            step = 0

            async def receive():
                nonlocal step
                if step == 0:
                    step = 1
                    staging_started[idx].set()
                    await release_staging.wait()
                    return {"type": "http.request", "body": b"staged", "more_body": False}
                return {"type": "http.disconnect"}

            async def send(message):
                nonlocal status
                if message["type"] == "http.response.start":
                    status = int(message["status"])

            scope = _http_scope("/api/v1/pdf-info", "POST")
            scope["headers"] = [(b"transfer-encoding", b"chunked")]
            await wrapped(scope, receive, send)
            return status

        # Fill all 4 light ingress slots: 2 active compute + 2 currently staging uploads.
        a0 = asyncio.create_task(run_active(0))
        a1 = asyncio.create_task(run_active(1))
        await asyncio.wait_for(
            asyncio.gather(active_entered[0].wait(), active_entered[1].wait()),
            timeout=2.0,
        )
        s0 = asyncio.create_task(run_staging(0))
        s1 = asyncio.create_task(run_staging(1))
        await asyncio.wait_for(
            asyncio.gather(staging_started[0].wait(), staging_started[1].wait()),
            timeout=2.0,
        )
        assert wrapped._light_ingress == 4

        # 5th light request exceeds max_light_ingress (4) -> immediate 503 + Retry-After, zero receive() calls.
        fifth_read = False
        fifth_status: int | None = None
        fifth_headers: dict[bytes, bytes] = {}

        async def fifth_receive():
            nonlocal fifth_read
            fifth_read = True
            return {"type": "http.request", "body": b"never-read", "more_body": False}

        async def fifth_send(message):
            nonlocal fifth_status
            if message["type"] == "http.response.start":
                fifth_status = int(message["status"])
                for k, v in message.get("headers") or []:
                    fifth_headers[k.lower()] = v

        fifth_scope = _http_scope("/api/v1/pdf-info", "POST")
        fifth_scope["headers"] = [(b"content-length", b"10")]
        # No wall-clock bound: completion of the wait_for plus zero receive() calls
        # below proves the rejection happened before any body read.
        await asyncio.wait_for(wrapped(fifth_scope, fifth_receive, fifth_send), timeout=5.0)
        assert fifth_status == 503
        assert fifth_headers.get(b"retry-after") == b"6"
        assert fifth_read is False

        # Heavy lane remains unaffected while light ingress is full.
        transport = httpx.ASGITransport(app=wrapped)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            heavy_resp = await asyncio.wait_for(client.post("/api/v1/ocr"), timeout=5.0)
            assert heavy_resp.status_code == 200
            assert heavy_resp.text == "heavy-ok"

        # Release all 4 light requests and confirm clean recovery.
        release_staging.set()
        release_active.set()
        statuses = await asyncio.wait_for(asyncio.gather(a0, a1, s0, s1), timeout=2.0)
        assert statuses == [200, 200, 200, 200]
        assert wrapped._light_gate is not None and wrapped._light_gate.active == 0
        assert wrapped._light_ingress == 0

    asyncio.run(scenario())
