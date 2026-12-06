"""Golden roundtrip tests for PDF password protection.

Real pypdf-generated PDFs, no mocks of the units under test,
no network, no Redis.
"""

import io

import pytest
from pypdf import PdfReader, PdfWriter

from app.pdf_security import protect_pdf_bytes, unlock_pdf_bytes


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
