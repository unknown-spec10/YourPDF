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
    for index in range(rate_limit.MAX_KEYS):
        rate_limit.record_failure(f"client-{index}")
    assert len(rate_limit._failures) == rate_limit.MAX_KEYS
    now[0] += rate_limit.WINDOW_SECONDS + 1
    rate_limit.record_failure("fresh")
    assert list(rate_limit._failures.keys()) == ["fresh"]


def test_active_keys_are_bounded_by_max_keys(monkeypatch):
    """Non-expired keys within the window must still obey MAX_KEYS via oldest-key eviction."""
    now = [1000.0]
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: now[0])
    for index in range(rate_limit.MAX_KEYS + 50):
        rate_limit.record_failure(f"client-{index}")
        assert len(rate_limit._failures) <= rate_limit.MAX_KEYS
    assert len(rate_limit._failures) == rate_limit.MAX_KEYS
    assert "client-0" not in rate_limit._failures
    assert "client-49" not in rate_limit._failures
    assert f"client-{rate_limit.MAX_KEYS + 49}" in rate_limit._failures


def test_forwarded_for_is_ignored_by_default(monkeypatch):
    """Without TRUSTED_PROXIES, X-Forwarded-For is ignored and the direct peer IP is used."""
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "")

    class Request:
        headers = {"x-forwarded-for": "6.6.6.6, 203.0.113.9"}
        client = type("Client", (), {"host": "10.0.0.1"})()

    assert rate_limit.client_key(Request()) == "10.0.0.1"


def test_forwarded_for_uses_the_rightmost_entry(monkeypatch):
    """When the peer is a trusted proxy, the rightmost X-Forwarded-For entry is used."""
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "10.0.0.0/8")

    class Request:
        headers = {"x-forwarded-for": "6.6.6.6, 203.0.113.9"}
        client = type("Client", (), {"host": "10.0.0.1"})()

    assert rate_limit.client_key(Request()) == "203.0.113.9"


def test_forwarded_for_ignores_untrusted_peer_even_when_proxies_configured(monkeypatch):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "10.0.0.0/8, invalid-cidr")

    class Request:
        headers = {"x-forwarded-for": "203.0.113.9"}
        client = type("Client", (), {"host": "198.51.100.4"})()

    assert rate_limit.client_key(Request()) == "198.51.100.4"


def test_forwarded_for_falls_back_when_rightmost_entry_is_empty(monkeypatch):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "*")

    class Request:
        headers = {"x-forwarded-for": "203.0.113.9,   "}
        client = type("Client", (), {"host": "10.0.0.1"})()

    assert rate_limit.client_key(Request()) == "10.0.0.1"


@pytest.mark.parametrize(
    ("trusted_proxies", "peer_host"),
    [
        # IPv4 peer against an IPv6-only trust list must simply not match (and never raise).
        ("2001:db8::/32", "192.0.2.1"),
        # IPv6 peer against an IPv4-only trust list.
        ("192.0.2.0/24", "2001:db8::1"),
        # Mixed list where only the same-family entry could match, and it doesn't.
        ("2001:db8::/32, 198.51.100.0/24", "192.0.2.1"),
    ],
)
def test_mixed_ip_family_trusted_proxies_never_match_or_raise(monkeypatch, trusted_proxies, peer_host):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", trusted_proxies)

    class Request:
        headers = {"x-forwarded-for": "203.0.113.9"}
        client = type("Client", (), {"host": peer_host})()

    assert rate_limit.client_key(Request()) == peer_host


def test_concurrent_record_failure_is_thread_safe(monkeypatch):
    import threading

    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: 1000.0)

    def hammer():
        for _ in range(100):
            rate_limit.record_failure("shared-key")

    threads = [threading.Thread(target=hammer) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(rate_limit._failures["shared-key"]) == 800
    assert rate_limit.is_limited("shared-key") is True


def test_client_key_handles_missing_client(monkeypatch):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "")

    class Request:
        headers = {"x-forwarded-for": "203.0.113.9"}
        client = None

    assert rate_limit.client_key(Request()) == "unknown"


def test_direct_client_cannot_bypass_limit_with_spoofed_xff(client: TestClient, monkeypatch):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "")
    for i in range(rate_limit.MAX_FAILURES):
        assert _attempt(client, headers={"X-Forwarded-For": f"203.0.113.{i + 1}"}).status_code == 400
    assert _attempt(client, headers={"X-Forwarded-For": "203.0.113.99"}).status_code == 429


def test_keys_are_independent(client: TestClient, monkeypatch):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "*")
    for _ in range(rate_limit.MAX_FAILURES):
        _attempt(client, headers={"X-Forwarded-For": "203.0.113.9"})
    assert _attempt(client, headers={"X-Forwarded-For": "203.0.113.9"}).status_code == 429
    assert _attempt(client, headers={"X-Forwarded-For": "198.51.100.7"}).status_code == 400
