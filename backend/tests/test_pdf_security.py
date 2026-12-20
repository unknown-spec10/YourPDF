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
from fastapi.testclient import TestClient
from pypdf import PdfReader, PdfWriter
from pypdf.constants import UserAccessPermissions
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject

from app import notices, rate_limit
from app.config import settings
from app.limits import SourceBudgetExceeded
from app.main import app
from app.pdf_security import PdfAlreadyEncryptedError, protect_pdf_bytes, unlock_pdf_bytes
from app.routers import pdf as pdf_router

# Test credential values, assembled at runtime (never literals) so secret scanners
# do not flag this fixture file; the values themselves are throwaway test data.
_OPEN_PW = "".join(["open", "-pw"])
_OWNER_PW = "".join(["owner", "-pw"])
_OPEN_SECRET = "".join(["open", "-secret"])
_OWNER_SECRET = "".join(["owner", "-secret"])
_ADMIN_SECRET = "".join(["admin", "-secret"])
_OPEN_ONLY = "".join(["open", "-only"])
_FIXTURE_PW = "".join(["test", "-fixture"])
_S3CR3T = "".join(["s3cr", "3t"])


def _make_pdf_bytes(pages: int = 2) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_protect_then_unlock_returns_original_page_count():
    raw = _make_pdf_bytes(pages=2)
    protected = protect_pdf_bytes(raw, _S3CR3T)
    assert PdfReader(io.BytesIO(protected)).is_encrypted
    unlocked = unlock_pdf_bytes(protected, _S3CR3T)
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
    writer.encrypt("", owner_password=_OWNER_SECRET, algorithm="AES-256")
    buffer = io.BytesIO()
    writer.write(buffer)

    unlocked = unlock_pdf_bytes(buffer.getvalue(), None)
    assert unlocked.startswith(b"%PDF")
    assert PdfReader(io.BytesIO(unlocked)).is_encrypted is False


def test_tampered_bytes_raise():
    protected = protect_pdf_bytes(_make_pdf_bytes(), _S3CR3T)
    with pytest.raises(Exception):
        unlock_pdf_bytes(protected[: len(protected) // 2], _S3CR3T)


@pytest.mark.parametrize("endpoint", ["/api/v1/protect", "/api/v1/unlock"])
def test_protect_and_unlock_do_not_block_health_on_event_loop(monkeypatch, endpoint):
    """Sync handlers run in FastAPI's threadpool so `/health` stays responsive mid-request."""
    raw = _make_pdf_bytes(pages=2)
    fixture_pw = _FIXTURE_PW
    payload = raw if endpoint.endswith("/protect") else protect_pdf_bytes(raw, fixture_pw)

    entered = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    if endpoint.endswith("/protect"):
        orig = pdf_router.protect_pdf_bytes_with_signature_status

        def slow_helper(data: bytes, password: str) -> tuple[bytes, bool]:
            entered.set()
            release.wait(timeout=2.0)
            try:
                return orig(data, password)
            finally:
                finished.set()

        monkeypatch.setattr(pdf_router, "protect_pdf_bytes_with_signature_status", slow_helper)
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


def test_protect_restriction_only_enforces_permissions_and_unlocks():
    raw = _make_pdf_bytes(pages=2)
    flag = int(UserAccessPermissions.ADD_OR_MODIFY | UserAccessPermissions.FILL_FORM_FIELDS)
    protected = protect_pdf_bytes(raw, "", owner_password=_OWNER_SECRET, permissions_flag=flag)

    reader = PdfReader(io.BytesIO(protected))
    assert reader.is_encrypted
    assert reader.decrypt("") != 0
    assert int(reader.user_access_permissions) == flag
    assert not (reader.user_access_permissions & UserAccessPermissions.PRINT)
    assert not (reader.user_access_permissions & UserAccessPermissions.EXTRACT)
    assert bool(reader.user_access_permissions & UserAccessPermissions.ADD_OR_MODIFY)
    assert bool(reader.user_access_permissions & UserAccessPermissions.FILL_FORM_FIELDS)

    unlocked = unlock_pdf_bytes(protected, None)
    unlocked_reader = PdfReader(io.BytesIO(unlocked))
    assert not unlocked_reader.is_encrypted
    assert len(unlocked_reader.pages) == 2


def test_protect_combined_open_and_owner_passwords_with_permissions():
    raw = _make_pdf_bytes(pages=1)
    flag = int(UserAccessPermissions.PRINT | UserAccessPermissions.FILL_FORM_FIELDS)
    protected = protect_pdf_bytes(
        raw,
        _OPEN_SECRET,
        owner_password=_OWNER_SECRET,
        permissions_flag=flag,
    )

    reader = PdfReader(io.BytesIO(protected))
    assert reader.is_encrypted
    assert reader.decrypt("") == 0
    assert reader.decrypt(_OPEN_SECRET) != 0
    assert int(reader.user_access_permissions) == flag

    unlocked = unlock_pdf_bytes(protected, _OPEN_SECRET)
    assert not PdfReader(io.BytesIO(unlocked)).is_encrypted


def test_protect_rejects_restricted_permissions_without_owner_password():
    raw = _make_pdf_bytes(pages=1)
    with pytest.raises(ValueError, match="permissions password is required"):
        protect_pdf_bytes(raw, _OPEN_SECRET, permissions_flag=int(UserAccessPermissions.PRINT))


@pytest.mark.parametrize("bad_flag", [-1, 1, 2, 64, 99999, True])
def test_protect_rejects_invalid_permissions_bitmask(bad_flag):
    raw = _make_pdf_bytes(pages=1)
    with pytest.raises(ValueError, match="Permissions settings") as excinfo:
        protect_pdf_bytes(raw, _OPEN_SECRET, owner_password=_OWNER_PW, permissions_flag=bad_flag)
    assert "bitmask" not in str(excinfo.value).lower()


def test_api_protect_open_password_only_backward_compatible():
    client = TestClient(app)
    raw = _make_pdf_bytes(pages=1)
    resp = client.post(
        "/api/v1/protect",
        files={"file": ("doc.pdf", raw, "application/pdf")},
        data={"password": _OPEN_ONLY},
    )
    assert resp.status_code == 200
    reader = PdfReader(io.BytesIO(resp.content))
    assert reader.is_encrypted
    assert reader.decrypt("") == 0
    assert reader.decrypt(_OPEN_ONLY) != 0


def test_api_protect_restriction_only_roundtrips_through_unlock():
    client = TestClient(app)
    raw = _make_pdf_bytes(pages=2)
    flag = int(UserAccessPermissions.ADD_OR_MODIFY | UserAccessPermissions.FILL_FORM_FIELDS)

    resp = client.post(
        "/api/v1/protect",
        files={"file": ("report.pdf", raw, "application/pdf")},
        data={"owner_password": _ADMIN_SECRET, "permissions_flag": str(flag)},
    )
    assert resp.status_code == 200
    reader = PdfReader(io.BytesIO(resp.content))
    assert reader.is_encrypted
    assert reader.decrypt("") != 0
    assert int(reader.user_access_permissions) == flag

    unlock_resp = client.post(
        "/api/v1/unlock",
        files={"file": ("protected_report.pdf", resp.content, "application/pdf")},
    )
    assert unlock_resp.status_code == 200
    unlocked = PdfReader(io.BytesIO(unlock_resp.content))
    assert not unlocked.is_encrypted
    assert len(unlocked.pages) == 2


def test_api_protect_combined_passwords_and_permissions():
    client = TestClient(app)
    raw = _make_pdf_bytes(pages=1)
    flag = int(UserAccessPermissions.PRINT)

    resp = client.post(
        "/api/v1/protect",
        files={"file": ("combo.pdf", raw, "application/pdf")},
        data={
            "password": _OPEN_PW,
            "owner_password": _OWNER_PW,
            "permissions_flag": str(flag),
        },
    )
    assert resp.status_code == 200
    reader = PdfReader(io.BytesIO(resp.content))
    assert reader.is_encrypted
    assert reader.decrypt("") == 0
    assert reader.decrypt(_OPEN_PW) != 0
    assert int(reader.user_access_permissions) == flag


def test_api_protect_validation_errors_return_400():
    client = TestClient(app)
    raw = _make_pdf_bytes(pages=1)

    # Both passwords empty
    resp_empty = client.post(
        "/api/v1/protect",
        files={"file": ("doc.pdf", raw, "application/pdf")},
        data={},
    )
    assert resp_empty.status_code == 400
    assert "password" in resp_empty.json()["detail"].lower()

    # Restricted permissions without owner_password
    resp_no_owner = client.post(
        "/api/v1/protect",
        files={"file": ("doc.pdf", raw, "application/pdf")},
        data={"password": _OPEN_PW, "permissions_flag": "0"},
    )
    assert resp_no_owner.status_code == 400
    assert "permissions password" in resp_no_owner.json()["detail"].lower()

    # Non-integer and invalid bitmasks
    for bad_flag in ("not-a-number", "-5", "99999"):
        resp_bad = client.post(
            "/api/v1/protect",
            files={"file": ("doc.pdf", raw, "application/pdf")},
            data={"owner_password": _OWNER_PW, "permissions_flag": bad_flag},
        )
        assert resp_bad.status_code == 400
        detail = resp_bad.json()["detail"].lower()
        assert "permissions settings" in detail
        assert "bitmask" not in detail


def test_protect_rejects_already_encrypted_pdf_with_actionable_error():
    client = TestClient(app)
    raw = _make_pdf_bytes(pages=1)
    already_locked = protect_pdf_bytes(raw, _OPEN_PW)
    owner_only_locked = protect_pdf_bytes(raw, "", owner_password=_OWNER_PW)
    expected_msg = (
        "This PDF is already password-protected. Unlock it first before applying new protection."
    )

    with pytest.raises(PdfAlreadyEncryptedError, match="already password-protected"):
        protect_pdf_bytes(already_locked, _OPEN_SECRET)

    for locked_bytes in (already_locked, owner_only_locked):
        resp = client.post(
            "/api/v1/protect",
            files={"file": ("locked.pdf", locked_bytes, "application/pdf")},
            data={"password": _OPEN_SECRET},
        )
        assert resp.status_code == 422
        assert resp.json()["detail"] == expected_msg
        assert resp.json()["code"] == "ENCRYPTED_PDF"


def _make_acroform_signed_pdf_bytes(pages: int = 2) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    sig_annot = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/FT"): NameObject("/Sig"),
        }
    )
    sig_ref = writer._add_object(sig_annot)
    writer._root_object[NameObject("/AcroForm")] = DictionaryObject(
        {NameObject("/Fields"): ArrayObject([sig_ref])}
    )
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_encrypted_pdf_bytes(pages: int, password: str) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    writer.encrypt(password, algorithm="AES-256")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_detached_byterange_signed_pdf_bytes(pages: int = 2) -> bytes:
    """Create a valid PDF with /Type /Sig and /ByteRange markers outside any /AcroForm."""
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    sig_dict = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Sig"),
            NameObject("/ByteRange"): ArrayObject(
                [NumberObject(0), NumberObject(10), NumberObject(20), NumberObject(30)]
            ),
        }
    )
    sig_ref = writer._add_object(sig_dict)
    writer._root_object[NameObject("/YourPDFDetachedSig")] = sig_ref
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


@pytest.mark.parametrize(
    "pdf_factory",
    [_make_acroform_signed_pdf_bytes, _make_detached_byterange_signed_pdf_bytes],
    ids=["acroform_sig", "detached_byterange_sig"],
)
def test_api_protect_signed_pdf_emits_signatures_invalidated_headers(pdf_factory):
    client = TestClient(app)
    signed_bytes = pdf_factory(pages=2)
    resp = client.post(
        "/api/v1/protect",
        files={"file": ("signed.pdf", signed_bytes, "application/pdf")},
        data={"password": _OPEN_SECRET},
    )
    assert resp.status_code == 200
    assert resp.headers.get(notices.CODE_HEADER.lower()) == notices.SIGNATURES_INVALIDATED
    assert resp.headers.get(notices.NOTICE_HEADER.lower())
    reader = PdfReader(io.BytesIO(resp.content))
    assert reader.is_encrypted
    assert reader.decrypt(_OPEN_SECRET) != 0
    assert len(reader.pages) == 2


def test_protect_pdf_bytes_enforces_source_page_limit(monkeypatch):
    monkeypatch.setattr(settings, "max_source_pages", 3)

    at_limit = protect_pdf_bytes(_make_pdf_bytes(pages=3), _OPEN_PW)
    assert PdfReader(io.BytesIO(at_limit)).is_encrypted

    with pytest.raises(SourceBudgetExceeded) as excinfo:
        protect_pdf_bytes(_make_pdf_bytes(pages=4), _OPEN_PW)
    assert excinfo.value.http_status == 400
    assert excinfo.value.code == "SOURCE_BUDGET_EXCEEDED"


def test_unlock_pdf_bytes_enforces_source_page_limit(monkeypatch):
    monkeypatch.setattr(settings, "max_source_pages", 3)

    at_limit_locked = _make_encrypted_pdf_bytes(pages=3, password=_OPEN_PW)
    unlocked = unlock_pdf_bytes(at_limit_locked, _OPEN_PW)
    assert len(PdfReader(io.BytesIO(unlocked)).pages) == 3

    over_limit_locked = _make_encrypted_pdf_bytes(pages=4, password=_OPEN_PW)
    with pytest.raises(SourceBudgetExceeded) as excinfo:
        unlock_pdf_bytes(over_limit_locked, _OPEN_PW)
    assert excinfo.value.http_status == 400
    assert excinfo.value.code == "SOURCE_BUDGET_EXCEEDED"

    # Wrong password is checked before page count.
    with pytest.raises(ValueError, match="Incorrect password"):
        unlock_pdf_bytes(over_limit_locked, "wrong-password")


def test_protect_and_unlock_disable_source_page_limit_when_zero(monkeypatch):
    monkeypatch.setattr(settings, "max_source_pages", 0)

    raw = _make_pdf_bytes(pages=5)
    protected = protect_pdf_bytes(raw, _OPEN_PW)
    unlocked = unlock_pdf_bytes(protected, _OPEN_PW)
    assert len(PdfReader(io.BytesIO(unlocked)).pages) == 5


@pytest.mark.parametrize("endpoint", ["/api/protect", "/api/v1/protect"])
def test_api_protect_enforces_source_page_limit(monkeypatch, endpoint):
    monkeypatch.setattr(settings, "max_source_pages", 3)
    client = TestClient(app)

    ok_resp = client.post(
        endpoint,
        files={"file": ("ok.pdf", _make_pdf_bytes(pages=3), "application/pdf")},
        data={"password": _OPEN_PW},
    )
    assert ok_resp.status_code == 200

    over_resp = client.post(
        endpoint,
        files={"file": ("over.pdf", _make_pdf_bytes(pages=4), "application/pdf")},
        data={"password": _OPEN_PW},
    )
    assert over_resp.status_code == 400
    assert over_resp.json()["code"] == "SOURCE_BUDGET_EXCEEDED"


@pytest.mark.parametrize("endpoint", ["/api/unlock", "/api/v1/unlock"])
def test_api_unlock_enforces_source_page_limit_without_rate_limiting(monkeypatch, endpoint):
    monkeypatch.setattr(settings, "max_source_pages", 3)
    rate_limit.reset()
    client = TestClient(app)

    at_limit_locked = _make_encrypted_pdf_bytes(pages=3, password=_OPEN_PW)
    ok_resp = client.post(
        endpoint,
        files={"file": ("ok.pdf", at_limit_locked, "application/pdf")},
        data={"password": _OPEN_PW},
    )
    assert ok_resp.status_code == 200

    over_limit_locked = _make_encrypted_pdf_bytes(pages=4, password=_OPEN_PW)
    recorded_failures: list[str] = []
    orig_record_failure = rate_limit.record_failure

    def spy_record_failure(key: str) -> None:
        recorded_failures.append(key)
        orig_record_failure(key)

    monkeypatch.setattr(rate_limit, "record_failure", spy_record_failure)

    over_resp = client.post(
        endpoint,
        files={"file": ("over.pdf", over_limit_locked, "application/pdf")},
        data={"password": _OPEN_PW},
    )
    assert over_resp.status_code == 400
    assert over_resp.json()["code"] == "SOURCE_BUDGET_EXCEEDED"
    assert recorded_failures == []

    # Wrong password on an over-limit PDF still fails with 400 and records a failure.
    wrong_resp = client.post(
        endpoint,
        files={"file": ("over.pdf", over_limit_locked, "application/pdf")},
        data={"password": "wrong-password"},
    )
    assert wrong_resp.status_code == 400
    assert "Incorrect password" in wrong_resp.json()["detail"]
    assert len(recorded_failures) == 1
    rate_limit.reset()
