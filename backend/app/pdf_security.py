"""In-memory PDF password protection helpers (pypdf only, no disk, no queue)."""

import io

from pypdf import PdfReader, PdfWriter
from pypdf.constants import UserAccessPermissions
from pypdf.errors import WrongPasswordError

from app.limits import validate_source_pages
from app.pdf_signatures import has_digital_signature_reader


class PdfAlreadyEncryptedError(ValueError):
    """Raised when protect receives a PDF that is already encrypted."""


ALL_PERMISSION_BITS = int(
    UserAccessPermissions.PRINT
    | UserAccessPermissions.MODIFY
    | UserAccessPermissions.EXTRACT
    | UserAccessPermissions.ADD_OR_MODIFY
    | UserAccessPermissions.FILL_FORM_FIELDS
    | UserAccessPermissions.EXTRACT_TEXT_AND_GRAPHICS
    | UserAccessPermissions.ASSEMBLE_DOC
    | UserAccessPermissions.PRINT_TO_REPRESENTATION
)
_ALL_DOCUMENT_PERMISSIONS = int(UserAccessPermissions.all())


def validate_permissions_flag(permissions_flag: int) -> UserAccessPermissions:
    """Validate an integer PDF permissions bitmask and return UserAccessPermissions."""
    if isinstance(permissions_flag, bool) or not isinstance(permissions_flag, int):
        raise ValueError("Permissions settings must be a valid whole number.")
    if permissions_flag < 0 or (
        (permissions_flag & ~ALL_PERMISSION_BITS) != 0
        and permissions_flag != _ALL_DOCUMENT_PERMISSIONS
    ):
        raise ValueError("Permissions settings contain invalid or unsupported options.")
    return UserAccessPermissions(permissions_flag)


def permissions_flag_restricts(permissions_flag: int) -> bool:
    """Return True when the bitmask clears at least one standard PDF permission."""
    return (permissions_flag & ALL_PERMISSION_BITS) != ALL_PERMISSION_BITS


def protect_pdf_bytes_with_signature_status(
    data: bytes,
    password: str = "",
    *,
    owner_password: str | None = None,
    permissions_flag: int | None = None,
) -> tuple[bytes, bool]:
    """Encrypt PDF bytes with AES-256 and report whether digital signatures were present.

    Opens ``PdfReader`` once so callers can emit signature-invalidation headers without
    re-parsing the upload bytes.

    AES-256 explicitly: pypdf's default is RC4-128, which PDF 2.0 removed and commodity
    tooling cracks at network speed. The protect page advertises AES-256, so the algorithm
    is pinned rather than left to the library default.
    """
    user_password = password or ""
    resolved_owner = owner_password if owner_password else None

    if not user_password and not resolved_owner:
        raise ValueError("Password is required.")

    if permissions_flag is not None:
        validated_flag = validate_permissions_flag(permissions_flag)
        if permissions_flag_restricts(permissions_flag) and not resolved_owner:
            raise ValueError("A permissions password is required when restricting permissions.")
    else:
        validated_flag = UserAccessPermissions.all()

    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted:
        raise PdfAlreadyEncryptedError(
            "This PDF is already password-protected. Unlock it first before applying new protection."
        )
    validate_source_pages(len(reader.pages))
    signatures_invalidated = has_digital_signature_reader(reader)
    writer = PdfWriter()
    writer.append(reader)
    writer.encrypt(
        user_password,
        owner_password=resolved_owner,
        permissions_flag=validated_flag,
        algorithm="AES-256",
    )
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue(), signatures_invalidated


def protect_pdf_bytes(
    data: bytes,
    password: str = "",
    *,
    owner_password: str | None = None,
    permissions_flag: int | None = None,
) -> bytes:
    """Encrypt PDF bytes with AES-256, optional owner password, and permission flags.

    AES-256 explicitly: pypdf's default is RC4-128, which PDF 2.0 removed and commodity
    tooling cracks at network speed. The protect page advertises AES-256, so the algorithm
    is pinned rather than left to the library default.
    """
    encrypted, _ = protect_pdf_bytes_with_signature_status(
        data,
        password,
        owner_password=owner_password,
        permissions_flag=permissions_flag,
    )
    return encrypted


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
    validate_source_pages(len(reader.pages))
    writer = PdfWriter()
    writer.append(reader)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _wrong_password_detail(candidate: str) -> str:
    """A message that distinguishes "no password supplied" from "wrong password"."""
    if not candidate:
        return "This PDF needs its open password. Enter the password and try again."
    return "Incorrect password provided for the PDF file."
