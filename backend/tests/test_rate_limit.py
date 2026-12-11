"""The unlock oracle limiter: failures only, per client, expiring."""

import pytest
from fastapi.testclient import TestClient

from app import rate_limit


@pytest.fixture(autouse=True)
def _clean_windows():
    rate_limit.reset()
    yield
    rate_limit.reset()


def _protected_pdf() -> bytes:
    """A user-password-protected PDF, so every unlock attempt really fails."""
    import io

    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("right-password", algorithm="AES-256")
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def _attempt(client: TestClient, password: str = "wrong", headers=None):
    return client.post(
        "/api/unlock",
        files={"file": ("a.pdf", _protected_pdf(), "application/pdf")},
        data={"password": password},
        headers=headers or {},
    )


def test_failed_attempts_are_limited(client: TestClient):
    for _ in range(rate_limit.MAX_FAILURES):
        assert _attempt(client).status_code == 400
    limited = _attempt(client)
    assert limited.status_code == 429
    assert "Wait a minute" in limited.json()["detail"]


def test_success_clears_the_window(client: TestClient):
    for _ in range(rate_limit.MAX_FAILURES - 1):
        assert _attempt(client).status_code == 400
    assert _attempt(client, password="right-password").status_code == 200
    # A fresh window: the next wrong attempt is a normal 400, not a 429.
    assert _attempt(client).status_code == 400


def test_window_expires(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: now[0])
    for _ in range(rate_limit.MAX_FAILURES):
        rate_limit.record_failure("1.2.3.4")
    assert rate_limit.is_limited("1.2.3.4") is True
    now[0] += rate_limit.WINDOW_SECONDS + 1
    assert rate_limit.is_limited("1.2.3.4") is False


def test_other_endpoints_do_not_consume_the_unlock_window(client: TestClient):
    """The limiter belongs to /unlock only: a bad target size must not lock the oracle out."""
    for _ in range(rate_limit.MAX_FAILURES + 2):
        response = client.post(
            "/api/compress",
            files={"file": ("a.pdf", _protected_pdf(), "application/pdf")},
            data={"quality": "low", "target_kb": "5"},
        )
        assert response.status_code == 400

    # The same client can still make a wrong-password attempt without a 429.
    assert _attempt(client).status_code == 400


def test_expired_windows_are_dropped_above_the_cap(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: now[0])
    for index in range(1025):
        rate_limit.record_failure(f"client-{index}")
    assert len(rate_limit._failures) > 1024
    now[0] += rate_limit.WINDOW_SECONDS + 1
    rate_limit.record_failure("fresh")
    assert len(rate_limit._failures) <= 1024


def test_forwarded_for_uses_the_rightmost_entry():
    """The leftmost X-Forwarded-For entries are client-supplied and must not pick the key."""

    class Request:
        headers = {"x-forwarded-for": "6.6.6.6, 203.0.113.9"}
        client = type("Client", (), {"host": "10.0.0.1"})()

    assert rate_limit.client_key(Request()) == "203.0.113.9"


def test_keys_are_independent(client: TestClient):
    for _ in range(rate_limit.MAX_FAILURES):
        _attempt(client, headers={"X-Forwarded-For": "203.0.113.9"})
    assert _attempt(client, headers={"X-Forwarded-For": "203.0.113.9"}).status_code == 429
    assert _attempt(client, headers={"X-Forwarded-For": "198.51.100.7"}).status_code == 400


def test_concurrent_rate_limit_updates_are_thread_safe():
    """Parallel calls to record_failure / is_limited / record_success must not race on _failures."""
    from concurrent.futures import ThreadPoolExecutor

    shared_key = "198.51.100.42"
    threads = 8
    per_thread = 150

    def worker(worker_id: int) -> None:
        for i in range(per_thread):
            rate_limit.record_failure(shared_key)
            rate_limit.is_limited(shared_key)
            # Also create unique keys to exercise the >1024 pruning path under contention.
            unique = f"worker-{worker_id}-{i}"
            rate_limit.record_failure(unique)
            if i % 3 == 0:
                rate_limit.record_success(unique)

    with ThreadPoolExecutor(max_workers=threads) as pool:
        futures = [pool.submit(worker, wid) for wid in range(threads)]
        for fut in futures:
            fut.result()

    assert len(rate_limit._failures[shared_key]) == threads * per_thread
    assert rate_limit.is_limited(shared_key) is True

