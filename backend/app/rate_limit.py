"""Sliding-window limit for the one endpoint that doubles as a password oracle.

``/unlock`` decrypts an uploaded PDF with a user-supplied password, so an attacker with a
protected file can use the service as a network-speed cracking endpoint. Only *failed*
attempts count: a legitimate user who unlocks several files is never throttled.

Per process, not shared: Cloud Run serves static assets and API traffic from the same
container at ingress concurrency > 1, so ``_failures`` is guarded by a lock and each
instance keeps its own window. The key is the client address - the rightmost
``X-Forwarded-For`` entry when a trusted proxy appended one, since the leftmost entries
are client-supplied and spoofable.
"""

from __future__ import annotations

import threading
import time
from collections import deque

WINDOW_SECONDS = 60
MAX_FAILURES = 20

_lock = threading.Lock()
_failures: dict[str, deque[float]] = {}


def client_key(request) -> str:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        # Each proxy appends the address it received from, so the rightmost entry is the
        # one added closest to us; earlier entries are client-controlled.
        return forwarded.split(",")[-1].strip()[:64]
    return request.client.host if request.client else "unknown"


def _prune(key: str, now: float) -> deque[float]:
    # Caller must hold _lock.
    queue = _failures.setdefault(key, deque())
    while queue and now - queue[0] > WINDOW_SECONDS:
        queue.popleft()
    return queue


def is_limited(key: str) -> bool:
    now = time.monotonic()
    with _lock:
        return len(_prune(key, now)) >= MAX_FAILURES


def record_failure(key: str) -> None:
    now = time.monotonic()
    with _lock:
        queue = _prune(key, now)
        queue.append(now)
        if len(_failures) > 1024:
            # An oracle attack with forged addresses must not grow this map without bound:
            # drop every window that has already expired.
            for stale in [k for k, q in _failures.items() if not q or now - q[-1] > WINDOW_SECONDS]:
                _failures.pop(stale, None)


def record_success(key: str) -> None:
    with _lock:
        _failures.pop(key, None)


def reset() -> None:
    """Test hook: clear every window."""
    with _lock:
        _failures.clear()
