"""Golden roundtrip tests for PDF password protection.

Real pypdf-generated PDFs, no mocks of the units under test,
no network, no Redis.
"""

import asyncio
import io
import threading
import time

import httpx
import pytest
from pypdf import PdfReader, PdfWriter

from app.main import app
from app.pdf_security import protect_pdf_bytes, unlock_pdf_bytes
from app.routers import pdf as pdf_router


def _make_pdf_bytes(pages: int = 2) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_protect_then_unlock_returns_original_page_count():
    raw = _make_pdf_bytes(pages=2)
    protected = protect_pdf_bytes(raw, "s3cr3t")
    assert PdfReader(io.BytesIO(protected)).is_encrypted
    unlocked = unlock_pdf_bytes(protected, "s3cr3t")
    assert len(PdfReader(io.BytesIO(unlocked)).pages) == 2


def test_unlock_with_wrong_password_raises():
    protected = protect_pdf_bytes(_make_pdf_bytes(), "correct-horse")
    with pytest.raises(ValueError, match="Incorrect password"):
        unlock_pdf_bytes(protected, "wrong-password")


def test_empty_password_rejected_by_protect_and_unlock():
    raw = _make_pdf_bytes(pages=1)
    with pytest.raises(ValueError, match="Password is required"):
        protect_pdf_bytes(raw, "")
    protected = protect_pdf_bytes(raw, "non-empty")
    # An omitted password tries the empty user password; a user-encrypted file then
    # answers with the actionable "open password" message instead of a generic refusal.
    with pytest.raises(ValueError, match="open password"):
        unlock_pdf_bytes(protected, "")


def test_owner_only_pdf_unlocks_without_a_password():
    """Restriction-only files open freely in every reader; no password is needed."""
    from pypdf import PdfWriter

    writer = PdfWriter()
    reader = PdfReader(io.BytesIO(_make_pdf_bytes(pages=1)))
    writer.append(reader)
    writer.encrypt("", owner_password="owner-secret", algorithm="AES-256")
    buffer = io.BytesIO()
    writer.write(buffer)

    unlocked = unlock_pdf_bytes(buffer.getvalue(), None)
    assert unlocked.startswith(b"%PDF")
    assert PdfReader(io.BytesIO(unlocked)).is_encrypted is False


def test_tampered_bytes_raise():
    protected = protect_pdf_bytes(_make_pdf_bytes(), "s3cr3t")
    with pytest.raises(Exception):
        unlock_pdf_bytes(protected[: len(protected) // 2], "s3cr3t")


@pytest.mark.parametrize("endpoint", ["/api/v1/protect", "/api/v1/unlock"])
def test_protect_and_unlock_do_not_block_health_on_event_loop(monkeypatch, endpoint):
    """Sync handlers run in FastAPI's threadpool so `/health` stays responsive mid-request."""
    raw = _make_pdf_bytes(pages=2)
    fixture_pw = "test-fixture"
    payload = raw if endpoint.endswith("/protect") else protect_pdf_bytes(raw, fixture_pw)

    entered = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    if endpoint.endswith("/protect"):
        orig = pdf_router.protect_pdf_bytes

        def slow_helper(data: bytes, password: str) -> bytes:
            entered.set()
            release.wait(timeout=2.0)
            try:
                return orig(data, password)
            finally:
                finished.set()

        monkeypatch.setattr(pdf_router, "protect_pdf_bytes", slow_helper)
    else:
        orig = pdf_router.unlock_pdf_bytes

        def slow_helper(data: bytes, password: str | None) -> bytes:
            entered.set()
            release.wait(timeout=2.0)
            try:
                return orig(data, password)
            finally:
                finished.set()

        monkeypatch.setattr(pdf_router, "unlock_pdf_bytes", slow_helper)

    async def _run() -> tuple[httpx.Response, httpx.Response, float, bool]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:

            async def call_pdf() -> httpx.Response:
                return await client.post(
                    endpoint,
                    files={"file": ("doc.pdf", payload, "application/pdf")},
                    data={"password": fixture_pw},
                )

            async def call_health() -> tuple[httpx.Response, float, bool]:
                deadline = time.perf_counter() + 2.0
                while not entered.is_set() and time.perf_counter() < deadline:
                    await asyncio.sleep(0.005)
                assert entered.is_set(), f"{endpoint} did not enter helper in time"

                t0 = time.perf_counter()
                health_resp = await client.get("/health")
                health_elapsed = time.perf_counter() - t0
                still_in_flight = not finished.is_set()
                release.set()
                return health_resp, health_elapsed, still_in_flight

            pdf_resp, (health_resp, health_elapsed, still_in_flight) = await asyncio.gather(
                call_pdf(), call_health()
            )
            return pdf_resp, health_resp, health_elapsed, still_in_flight

    pdf_resp, health_resp, health_elapsed, still_in_flight = asyncio.run(_run())

    assert pdf_resp.status_code == 200
    assert pdf_resp.content.startswith(b"%PDF")
    assert health_resp.status_code == 200
    assert still_in_flight, f"/health waited for {endpoint} instead of running concurrently"
    assert health_elapsed < 0.5, (
        f"/health took too long while {endpoint} ran: {health_elapsed:.3f}s"
    )
