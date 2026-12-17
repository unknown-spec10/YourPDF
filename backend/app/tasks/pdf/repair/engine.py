"""pikepdf (libqpdf) repair engine. Runs only inside ``app.workers.pdf_repair_worker``.

Stage 1 operates on adversarial, damaged input with a native library: it must never run
in the request process, where a libqpdf hang or crash would take down the server and
leak the single heavy-lane slot.
"""

from __future__ import annotations

from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.tasks.pdf.repair.verify import ENCRYPTED_REPAIR_DETAIL, verify_repaired_pdf


def check_not_encrypted(src_path: str, max_pages: int | None = None) -> None:
    """Refuse password-protected or oversized PDFs before attempting deep rebuild."""
    import pikepdf

    try:
        with pikepdf.open(src_path) as pdf:
            if pdf.is_encrypted:
                raise InvalidRequest(
                    ENCRYPTED_REPAIR_DETAIL,
                    status_code=422,
                    code="ENCRYPTED_PDF",
                )
            validate_source_pages(len(pdf.pages), limit=max_pages)
    except pikepdf.PasswordError:
        raise InvalidRequest(
            ENCRYPTED_REPAIR_DETAIL,
            status_code=422,
            code="ENCRYPTED_PDF",
        )
    except DomainError:
        raise
    except Exception:
        # Other parse errors are expected for damaged PDFs and will be handled by Stage 2.
        return


def repair_stage1(src_path: str, output_path: str, max_pages: int | None = None) -> int:
    """Stage 1: rebuild cross-reference tables and trailers via pikepdf (libqpdf)."""
    import pikepdf

    try:
        with pikepdf.open(src_path) as pdf:
            if pdf.is_encrypted:
                raise InvalidRequest(
                    ENCRYPTED_REPAIR_DETAIL,
                    status_code=422,
                    code="ENCRYPTED_PDF",
                )
            validate_source_pages(len(pdf.pages), limit=max_pages)
            pdf.save(output_path)
    except pikepdf.PasswordError:
        raise InvalidRequest(
            ENCRYPTED_REPAIR_DETAIL,
            status_code=422,
            code="ENCRYPTED_PDF",
        )

    return verify_repaired_pdf(output_path, max_pages=max_pages)
