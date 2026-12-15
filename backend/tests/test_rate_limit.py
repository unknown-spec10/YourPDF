"""The unlock oracle limiter: failures only, per client, expiring."""

import json

import pytest
from fastapi.testclient import TestClient
from starlette.datastructures import Headers

from app import rate_limit
from app.routers import pdf as pdf_router


@pytest.fixture(autouse=True)
def _clean_windows():
    rate_limit.reset()
    yield
    rate_limit.reset()


def _protected_pdf(password: str = "right-password") -> bytes:
    """A user-password-protected PDF, so every unlock attempt really fails."""
    import io

    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt(password, algorithm="AES-256")
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def _attempt(
    client: TestClient,
    password: str = "wrong",
    headers=None,
    pdf_bytes: bytes | None = None,
):
    return client.post(
        "/api/unlock",
        files={"file": ("a.pdf", pdf_bytes or _protected_pdf(), "application/pdf")},
        data={"password": password},
        headers=headers or {},
    )


def test_failed_attempts_are_limited(client: TestClient):
    for _ in range(rate_limit.MAX_FAILURES):
        assert _attempt(client).status_code == 400
    limited = _attempt(client)
    assert limited.status_code == 429
    assert "Wait a minute" in limited.json()["detail"]


def test_decoy_success_does_not_clear_the_window(client: TestClient):
    target_pdf = _protected_pdf("target-password")
    decoy_pdf = _protected_pdf("decoy-password")

    for _ in range(rate_limit.MAX_FAILURES - 1):
        assert _attempt(client, password="wrong", pdf_bytes=target_pdf).status_code == 400

    # A valid unlock on an attacker-controlled decoy PDF must not reset the failure window.
    assert _attempt(client, password="decoy-password", pdf_bytes=decoy_pdf).status_code == 200

    # The 20th failure still returns 400, and the 21st attempt hits HTTP 429.
    assert _attempt(client, password="wrong", pdf_bytes=target_pdf).status_code == 400
    limited = _attempt(client, password="wrong", pdf_bytes=target_pdf)
    assert limited.status_code == 429
    assert "Wait a minute" in limited.json()["detail"]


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


def test_forwarded_for_joins_multiple_header_lines(monkeypatch):
    """Duplicate X-Forwarded-For headers must be joined in order; rightmost entry wins."""
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "*")

    for i in range(1, 5):

        class Request:
            headers = Headers(
                raw=[
                    (b"x-forwarded-for", f"198.51.100.{i}".encode("latin-1")),
                    (b"x-forwarded-for", b"192.0.2.1"),
                ]
            )
            client = type("Client", (), {"host": "10.0.0.1"})()

        assert rate_limit.client_key(Request()) == "192.0.2.1"

    class MultiValueRequest:
        headers = Headers(
            raw=[
                (b"x-forwarded-for", b"198.51.100.1, 198.51.100.2"),
                (b"x-forwarded-for", b"203.0.113.5, 192.0.2.1"),
            ]
        )
        client = type("Client", (), {"host": "10.0.0.1"})()

    assert rate_limit.client_key(MultiValueRequest()) == "192.0.2.1"


@pytest.mark.parametrize(
    "second_header",
    [b"", b"   ", b"192.0.2.1, ", b","],
)
def test_forwarded_for_multiple_headers_falls_back_on_empty_last_entry(monkeypatch, second_header):
    """An empty or trailing-comma final X-Forwarded-For header falls back to peer, not header 1."""
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "*")

    class Request:
        headers = Headers(
            raw=[
                (b"x-forwarded-for", b"198.51.100.1"),
                (b"x-forwarded-for", second_header),
            ]
        )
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
def test_mixed_ip_family_trusted_proxies_never_match_or_raise(
    monkeypatch, trusted_proxies, peer_host
):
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
        assert (
            _attempt(client, headers={"X-Forwarded-For": f"203.0.113.{i + 1}"}).status_code == 400
        )
    assert _attempt(client, headers={"X-Forwarded-For": "203.0.113.99"}).status_code == 429


def test_keys_are_independent(client: TestClient, monkeypatch):
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "*")
    for _ in range(rate_limit.MAX_FAILURES):
        _attempt(client, headers={"X-Forwarded-For": "203.0.113.9"})
    assert _attempt(client, headers={"X-Forwarded-For": "203.0.113.9"}).status_code == 429
    assert _attempt(client, headers={"X-Forwarded-For": "198.51.100.7"}).status_code == 400


def test_duplicate_xff_headers_cannot_bypass_unlock_rate_limit(client: TestClient, monkeypatch):
    """Rotating a first X-Forwarded-For header must not bypass rate limiting on /api/v1/unlock."""
    monkeypatch.setattr(rate_limit.settings, "trusted_proxies", "*")
    pdf_bytes = _protected_pdf()

    for i in range(1, rate_limit.MAX_FAILURES + 1):
        resp = client.post(
            "/api/v1/unlock",
            files={"file": ("protected.pdf", pdf_bytes, "application/pdf")},
            data={"password": "wrong"},
            headers=[
                ("X-Forwarded-For", f"198.51.100.{i}"),
                ("X-Forwarded-For", "192.0.2.1"),
            ],
        )
        assert resp.status_code == 400, f"attempt {i}: {resp.text}"

    limited = client.post(
        "/api/v1/unlock",
        files={"file": ("protected.pdf", pdf_bytes, "application/pdf")},
        data={"password": "wrong"},
        headers=[
            ("X-Forwarded-For", "198.51.100.99"),
            ("X-Forwarded-For", "192.0.2.1"),
        ],
    )
    assert limited.status_code == 429
    assert "Wait a minute" in limited.json()["detail"]


def test_concurrent_rate_limit_updates_are_thread_safe():
    """Parallel calls to record_failure / is_limited must not race on _failures."""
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

    with ThreadPoolExecutor(max_workers=threads) as pool:
        futures = [pool.submit(worker, wid) for wid in range(threads)]
        for fut in futures:
            fut.result()

    assert len(rate_limit._failures[shared_key]) == threads * per_thread
    assert rate_limit.is_limited(shared_key) is True


def test_concurrent_access_is_thread_safe():
    """Concurrent worker-threadpool /unlock calls must not race on `_failures`."""
    import threading

    errors: list[BaseException] = []

    def worker(worker_id: int) -> None:
        try:
            for i in range(300):
                key = f"client-{worker_id}-{i}"
                rate_limit.record_failure(key)
                rate_limit.is_limited(key)
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(idx,)) for idx in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors, f"concurrent rate_limit errors: {errors}"


def _plain_pdf() -> bytes:
    import io

    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def _workflow_attempt(
    client: TestClient,
    steps: list[dict],
    pdf_bytes: bytes | None = None,
    *,
    path: str = "/api/v1/workflow/run",
    headers: dict[str, str] | None = None,
):
    return client.post(
        path,
        files=[("files", ("protected.pdf", pdf_bytes or _protected_pdf(), "application/pdf"))],
        data={"steps": json.dumps(steps)},
        headers=headers or {},
    )


def test_workflow_unlock_failed_attempts_are_limited(client: TestClient):
    pdf_bytes = _protected_pdf()
    steps = [{"tool": "unlock", "options": {"password": "wrong"}}]

    for attempt in range(1, rate_limit.MAX_FAILURES + 6):
        resp = _workflow_attempt(client, steps, pdf_bytes)
        if attempt <= rate_limit.MAX_FAILURES:
            assert resp.status_code == 400, f"attempt {attempt}: {resp.text}"
            assert resp.json().get("code") == "UNLOCK_FAILED"
        else:
            assert resp.status_code == 429, f"attempt {attempt}: {resp.text}"
            assert "Wait a minute" in resp.json()["detail"]


def test_workflow_unlock_legacy_mount_is_rate_limited(client: TestClient):
    pdf_bytes = _protected_pdf()
    steps = [{"tool": "unlock", "options": {"password": "wrong"}}]

    for _ in range(rate_limit.MAX_FAILURES):
        assert (
            _workflow_attempt(client, steps, pdf_bytes, path="/api/workflow/run").status_code == 400
        )

    limited = _workflow_attempt(client, steps, pdf_bytes, path="/api/workflow/run")
    assert limited.status_code == 429
    assert "Wait a minute" in limited.json()["detail"]


def test_workflow_unlock_decoy_success_does_not_clear_the_window(client: TestClient):
    target_pdf = _protected_pdf("target-password")
    decoy_pdf = _protected_pdf("decoy-password")
    wrong_steps = [{"tool": "unlock", "options": {"password": "wrong"}}]
    decoy_steps = [{"tool": "unlock", "options": {"password": "decoy-password"}}]

    for _ in range(rate_limit.MAX_FAILURES - 1):
        assert _workflow_attempt(client, wrong_steps, target_pdf).status_code == 400

    # A valid workflow unlock on a decoy PDF must not clear the failure window.
    assert _workflow_attempt(client, decoy_steps, decoy_pdf).status_code == 200

    # The 20th failure still returns 400, and the 21st attempt hits HTTP 429.
    assert _workflow_attempt(client, wrong_steps, target_pdf).status_code == 400
    limited = _workflow_attempt(client, wrong_steps, target_pdf)
    assert limited.status_code == 429
    assert "Wait a minute" in limited.json()["detail"]


def test_unlock_and_workflow_share_one_window_and_reject_before_io(client: TestClient, monkeypatch):
    pdf_bytes = _protected_pdf()
    headers = {"X-Forwarded-For": "203.0.113.42"}
    wrong_steps = [{"tool": "unlock", "options": {"password": "wrong"}}]

    half = rate_limit.MAX_FAILURES // 2
    for _ in range(half):
        resp = client.post(
            "/api/v1/unlock",
            files={"file": ("protected.pdf", pdf_bytes, "application/pdf")},
            data={"password": "wrong"},
            headers=headers,
        )
        assert resp.status_code == 400

    for _ in range(rate_limit.MAX_FAILURES - half):
        assert _workflow_attempt(client, wrong_steps, pdf_bytes, headers=headers).status_code == 400

    # Once limited, /api/v1/workflow/run must reject before saving uploads or spawning the worker.
    def _fail_if_called(*args, **kwargs):
        raise AssertionError("rate-limited request must not save uploads or spawn worker")

    monkeypatch.setattr(pdf_router, "save_multi_upload", _fail_if_called)
    monkeypatch.setattr(pdf_router, "workflow_task", _fail_if_called)

    limited_workflow = _workflow_attempt(client, wrong_steps, pdf_bytes, headers=headers)
    assert limited_workflow.status_code == 429
    assert "Wait a minute" in limited_workflow.json()["detail"]

    limited_unlock = client.post(
        "/api/v1/unlock",
        files={"file": ("protected.pdf", pdf_bytes, "application/pdf")},
        data={"password": "wrong"},
        headers=headers,
    )
    assert limited_unlock.status_code == 429


def test_non_unlock_workflow_failures_do_not_consume_unlock_window(client: TestClient):
    plain_pdf = _plain_pdf()
    protected_pdf = _protected_pdf()
    headers = {"X-Forwarded-For": "198.51.100.21"}

    # Non-unlock workflow failing on a bad page range must not consume the unlock window.
    bad_watermark = [{"tool": "watermark", "options": {"text": "DRAFT", "pages": "99"}}]
    for _ in range(rate_limit.MAX_FAILURES + 2):
        resp = _workflow_attempt(client, bad_watermark, plain_pdf, headers=headers)
        assert resp.status_code == 400
        assert resp.json().get("code") is None

    # A workflow that unlocks in step 1 and fails in step 2 must not increment unlock failures.
    unlock_then_bad_watermark = [
        {"tool": "unlock", "options": {"password": "right-password"}},
        {"tool": "watermark", "options": {"text": "DRAFT", "pages": "99"}},
    ]
    for _ in range(rate_limit.MAX_FAILURES + 2):
        resp = _workflow_attempt(client, unlock_then_bad_watermark, protected_pdf, headers=headers)
        assert resp.status_code == 400
        assert resp.json().get("code") is None

    # The unlock window is still untouched: a wrong-password unlock gets 400, not 429.
    wrong_steps = [{"tool": "unlock", "options": {"password": "wrong"}}]
    assert _workflow_attempt(client, wrong_steps, protected_pdf, headers=headers).status_code == 400


def test_non_unlock_workflows_remain_unthrottled_when_unlock_limited(client: TestClient):
    protected_pdf = _protected_pdf()
    plain_pdf = _plain_pdf()
    headers = {"X-Forwarded-For": "198.51.100.99"}
    wrong_steps = [{"tool": "unlock", "options": {"password": "wrong"}}]

    for _ in range(rate_limit.MAX_FAILURES):
        assert (
            _workflow_attempt(client, wrong_steps, protected_pdf, headers=headers).status_code
            == 400
        )
    assert _workflow_attempt(client, wrong_steps, protected_pdf, headers=headers).status_code == 429

    # Workflows without an unlock step stay completely unthrottled.
    rotate_steps = [{"tool": "rotate", "options": {"angle": 90}}]
    resp = _workflow_attempt(client, rotate_steps, plain_pdf, headers=headers)
    assert resp.status_code == 200
