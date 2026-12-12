"""Optional API key auth: disabled-by-default open access + enforced when set."""

import io

from fastapi.testclient import TestClient

from app import main
from app.config import settings


def _pdf_file():
    from pypdf import PdfWriter

    buf = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.write(buf)
    return {"file": ("doc.pdf", buf.getvalue(), "application/pdf")}


def test_open_access_when_no_key_configured(client):
    # Disabled by default: API + health reachable without a key.
    assert not (settings.api_key or "").strip()
    assert client.get("/health").status_code == 200
    res = client.post("/api/pdf-info", files=_pdf_file())
    assert res.status_code == 200
    assert res.json()["num_pages"] == 1


def test_missing_key_rejected_when_configured(monkeypatch):
    monkeypatch.setattr(settings, "api_key", "test-secret")
    with TestClient(main.app) as authed:
        res = authed.post("/api/pdf-info", files=_pdf_file())
        assert res.status_code == 401
        assert res.json() == {"detail": "Invalid or missing API key."}
        # Health stays open for load balancers even when auth is on.
        assert authed.get("/health").status_code == 200


def test_correct_key_accepted_wrong_key_rejected(monkeypatch):
    monkeypatch.setattr(settings, "api_key", "test-secret")
    with TestClient(main.app) as authed:
        bad = authed.post("/api/pdf-info", files=_pdf_file(), headers={"X-API-Key": "wrong"})
        assert bad.status_code == 401
        good = authed.post("/api/pdf-info", files=_pdf_file(), headers={"X-API-Key": "test-secret"})
        assert good.status_code == 200
        assert good.json()["num_pages"] == 1


def test_options_preflight_exempt_when_configured(monkeypatch):
    # Browsers never send X-API-Key on CORS preflight, so OPTIONS must pass.
    monkeypatch.setattr(settings, "api_key", "test-secret")
    with TestClient(main.app) as authed:
        preflight = authed.options(
            "/api/v1/split",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "POST",
            },
        )
        assert preflight.status_code == 200
        # Real request without a key is still rejected.
        res = authed.post("/api/pdf-info", files=_pdf_file())
        assert res.status_code == 401


def test_non_ascii_header_bytes_rejected_cleanly(monkeypatch):
    import asyncio
    import json

    from app.middleware import ApiKeyAuthMiddleware

    monkeypatch.setattr(settings, "api_key", "test-secret")
    called = False

    async def inner(scope, receive, send):
        nonlocal called
        called = True

    mw = ApiKeyAuthMiddleware(inner)
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/pdf-info",
        "headers": [(b"x-api-key", b"\xff\xfe\xfd")],
    }
    asyncio.run(mw(scope, receive, send))

    assert called is False
    assert sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 401
    assert json.loads(sent[1]["body"]) == {"detail": "Invalid or missing API key."}


def test_non_http_scope_and_passthrough_preserve_asgi_channels(monkeypatch):
    import asyncio

    from app.middleware import ApiKeyAuthMiddleware

    seen: list[tuple[dict, object, object]] = []

    async def inner(scope, receive, send):
        seen.append((scope, receive, send))

    mw = ApiKeyAuthMiddleware(inner)

    async def receive():
        return {"type": "lifespan.startup"}

    async def send(message):
        pass

    # Non-HTTP scope forwards directly even when API_KEY is set.
    monkeypatch.setattr(settings, "api_key", "test-secret")
    lifespan_scope = {"type": "lifespan"}
    asyncio.run(mw(lifespan_scope, receive, send))
    assert seen[-1] == (lifespan_scope, receive, send)

    # Runtime toggle to empty key forwards HTTP requests without wrapping receive/send.
    monkeypatch.setattr(settings, "api_key", "")
    http_scope = {"type": "http", "method": "POST", "path": "/api/v1/pdf-info", "headers": []}
    asyncio.run(mw(http_scope, receive, send))
    assert seen[-1] == (http_scope, receive, send)

    # Runtime toggle back to configured key enforces auth on the same instance.
    monkeypatch.setattr(settings, "api_key", "rotated-key")
    sent: list[dict] = []

    async def capture_send(message):
        sent.append(message)

    asyncio.run(mw(http_scope, receive, capture_send))
    assert sent[0]["status"] == 401


def test_api_key_middleware_is_outermost_above_security_and_concurrency():
    from app.middleware import (
        ApiConcurrencyMiddleware,
        ApiKeyAuthMiddleware,
        SecurityHeadersMiddleware,
    )

    classes = [m.cls for m in main.app.user_middleware]
    assert ApiKeyAuthMiddleware in classes
    assert SecurityHeadersMiddleware in classes
    assert ApiConcurrencyMiddleware in classes
    # Starlette's user_middleware is ordered outermost (index 0) to innermost.
    assert classes.index(ApiKeyAuthMiddleware) < classes.index(SecurityHeadersMiddleware)
    assert classes.index(ApiKeyAuthMiddleware) < classes.index(ApiConcurrencyMiddleware)
