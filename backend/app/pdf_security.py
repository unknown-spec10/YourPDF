"""In-memory PDF password protection helpers (pypdf only, no disk, no queue)."""

import io

from pypdf import PdfReader, PdfWriter
from pypdf.errors import WrongPasswordError


def protect_pdf_bytes(data: bytes, password: str) -> bytes:
    """Encrypt PDF bytes with a password. Returns encrypted PDF bytes.

    AES-256 explicitly: pypdf's default is RC4-128, which PDF 2.0 removed and commodity
    tooling cracks at network speed. The protect page advertises AES-256, so the algorithm
    is pinned rather than left to the library default.
    """
    if not password:
        raise ValueError("Password is required.")
    reader = PdfReader(io.BytesIO(data))
    writer = PdfWriter()
    writer.append(reader)
    writer.encrypt(password, algorithm="AES-256")
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def unlock_pdf_bytes(data: bytes, password: str | None) -> bytes:
    """Decrypt password-protected PDF bytes. Raises ValueError on wrong password.

    ``password`` may be empty/None for restriction-only files (an owner password but no
    open password): every reader opens those freely, and over multipart an empty field is
    unrepresentable, so an omitted password tries the empty user password before refusing.
    """
    candidate = password or ""
    reader = PdfReader(io.BytesIO(data))
    # Returning the file unchanged made "unlock" look successful on a PDF that was never locked.
    if not reader.is_encrypted:
        raise ValueError("This PDF is not password-protected.")
    if reader.is_encrypted:
        try:
            result = reader.decrypt(candidate)
        except WrongPasswordError as e:
            raise ValueError(_wrong_password_detail(candidate)) from e
        except Exception as e:
            raise ValueError(_wrong_password_detail(candidate)) from e
        if result == 0:
            raise ValueError(_wrong_password_detail(candidate))
    writer = PdfWriter()
    writer.append(reader)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _wrong_password_detail(candidate: str) -> str:
    """A message that distinguishes "no password supplied" from "wrong password"."""
    if not candidate:
        return (
            "This PDF needs its open password. Enter the password and try again."
        )
    return "Incorrect password provided for the PDF file."
