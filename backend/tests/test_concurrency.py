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
import subprocess
import sys
import threading
import time

import httpx
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse, StreamingResponse
from starlette.routing import Route

from app.config import settings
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
        try:
            await req1_task
        except asyncio.CancelledError:
            pass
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
            try:
                await t2
            except asyncio.CancelledError:
                pass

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
    assert settings.max_concurrent_api_jobs == 1
    assert settings.max_queued_api_jobs == 2
    assert settings.api_queue_timeout_sec == 60.0
    assert settings.api_retry_after_sec == 5
    middleware_classes = [m.cls for m in fastapi_app.user_middleware]
    assert ApiConcurrencyMiddleware in middleware_classes
