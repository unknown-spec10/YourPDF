"""Sliding-window limit for the one endpoint that doubles as a password oracle.

``/unlock`` decrypts an uploaded PDF with a user-supplied password, so an attacker with a
protected file can use the service as a network-speed cracking endpoint. Only *failed*
attempts count, and successes do not reset the window — otherwise one decoy success would
erase any number of guesses. A legitimate user who never fails is never throttled; one who
does must wait for the oldest failures to slide out of the window.

Per process, not shared: Cloud Run serves static assets and API traffic from the same
container at ingress concurrency > 1, and each extra instance keeps its own window. The
failure map is lock-guarded because the sync unlock handlers run in Starlette's threadpool.
The key is the direct client address by default; only when the peer matches
``TRUSTED_PROXIES`` (IP/CIDR list or ``*``) is the rightmost ``X-Forwarded-For`` entry
trusted, since earlier entries are client-supplied and spoofable.
"""

from __future__ import annotations

import ipaddress
import logging
import threading
import time
from collections import OrderedDict, deque
from functools import lru_cache

from app.config import settings

logger = logging.getLogger(__name__)

WINDOW_SECONDS = 60
MAX_FAILURES = 20
MAX_KEYS = 1024

_Network = ipaddress.IPv4Network | ipaddress.IPv6Network
_failures: OrderedDict[str, deque[float]] = OrderedDict()
_failures_lock = threading.Lock()


@lru_cache(maxsize=16)
def _parse_trusted_proxies(raw: str) -> tuple[bool, tuple[_Network, ...]]:
    trust_all = False
    networks: list[_Network] = []
    for entry in raw.split(","):
        token = entry.strip()
        if not token:
            continue
        if token == "*":
            trust_all = True
            continue
        try:
            networks.append(ipaddress.ip_network(token, strict=False))
        except ValueError:
            logger.warning("Ignoring invalid TRUSTED_PROXIES entry: %r", token)
    return trust_all, tuple(networks)


def _is_trusted_proxy(peer_host: str | None) -> bool:
    raw = (settings.trusted_proxies or "").strip()
    if not raw:
        return False
    trust_all, networks = _parse_trusted_proxies(raw)
    if trust_all:
        return True
    if not peer_host or not networks:
        return False
    try:
        addr = ipaddress.ip_address(peer_host)
    except ValueError:
        return False
    candidates = [addr]
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        candidates.append(addr.ipv4_mapped)
    # Explicit version guard: mixed-family candidate/network pairs must simply not
    # match, never raise (``in`` semantics for mismatched versions vary by checks).
    return any(
        candidate.version == net.version and candidate in net
        for candidate in candidates
        for net in networks
    )


def client_key(request) -> str:
    peer_host = request.client.host if (request.client and request.client.host) else None
    peer = peer_host or "unknown"
    if _is_trusted_proxy(peer_host):
        headers = request.headers
        if hasattr(headers, "getlist"):
            forwarded_values = headers.getlist("x-forwarded-for")
        else:
            raw_forwarded = headers.get("x-forwarded-for")
            forwarded_values = [raw_forwarded] if raw_forwarded is not None else []
        if forwarded_values:
            # RFC 9110 allows a proxy to append its entry as an additional header line rather
            # than extending the existing one. Join all lines in order so the rightmost entry
            # is always the one added closest to us; earlier entries are client-controlled.
            forwarded = ",".join(forwarded_values)
            candidate = forwarded.split(",")[-1].strip()[:64]
            if candidate:
                return candidate
    return peer


def _prune_queue(queue: deque[float], now: float) -> None:
    while queue and now - queue[0] > WINDOW_SECONDS:
        queue.popleft()


def is_limited(key: str) -> bool:
    with _failures_lock:
        queue = _failures.get(key)
        if queue is None:
            return False
        now = time.monotonic()
        _prune_queue(queue, now)
        if not queue:
            _failures.pop(key, None)
            return False
        return len(queue) >= MAX_FAILURES


def record_failure(key: str) -> None:
    now = time.monotonic()
    with _failures_lock:
        queue = _failures.get(key)
        if queue is None:
            queue = deque()
            _failures[key] = queue
        else:
            _failures.move_to_end(key)
        _prune_queue(queue, now)
        queue.append(now)
        if len(_failures) > MAX_KEYS:
            # An oracle attack with forged addresses must not grow this map without bound:
            # first drop every window that has already expired, then evict the oldest keys.
            for stale in [k for k, q in _failures.items() if not q or now - q[-1] > WINDOW_SECONDS]:
                _failures.pop(stale, None)
            while len(_failures) > MAX_KEYS:
                _failures.popitem(last=False)


def reset() -> None:
    """Test hook: clear every window."""
    with _failures_lock:
        _failures.clear()
