"""extract-text refuses unreadable input with an actionable 400, not an opaque 500.

A corrupt upload used to propagate pypdf's exception out of the task, so the endpoint answered
500 with a generic message. The task now classifies it as bad input, the same way the watermark
task and pdf-info already do.
"""

import io

from pypdf import PdfWriter

CORRUPT_DETAIL = "This PDF could not be read. It may be corrupt or password-protected."


def _make_pdf_bytes(pages: int = 1) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _encrypted_pdf_bytes(password: str = "s3cr3t") -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_extract_text_corrupt_upload_without_pdf_header_is_a_400(client):
    """`b"not a pdf"` is refused by the upload gate before a task ever sees it."""
    response = client.post(
        "/api/extract-text",
        files={"file": ("not-a-pdf.pdf", b"not a pdf", "application/pdf")},
        data={"export_txt": "false"},
    )

    assert response.status_code == 400
    assert "not a valid PDF" in response.json()["detail"]


def test_extract_text_malformed_pdf_is_a_422_corrupt_pdf(client):
    """This one passes the magic check, so the task itself must classify the pypdf failure."""
    response = client.post(
        "/api/extract-text",
        files={"file": ("corrupt.pdf", b"%PDF-1.7\nnot really a pdf", "application/pdf")},
        data={"export_txt": "false"},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "CORRUPT_PDF"
    detail = body["detail"]
    assert detail == CORRUPT_DETAIL
    # The library message and any temp path stay in the server log.
    assert "pypdf" not in detail
    assert "Stream has ended" not in detail


def test_extract_text_valid_pdf_without_text_layer_returns_the_placeholder(client):
    response = client.post(
        "/api/extract-text",
        files={"file": ("blank.pdf", _make_pdf_bytes(), "application/pdf")},
        data={"export_txt": "false", "ocr_mode": "off"},
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    body = response.json()
    assert body["text"] == "No text could be extracted from this document."
    assert body["ocr_applied"] is False
    assert body["pages_extracted"] == 1
    assert response.headers["x-ocr-applied"] == "0"


def test_extract_text_encrypted_pdf_is_a_clear_400(client):
    """pypdf raises on page access for encrypted input; that must not become a 500."""
    response = client.post(
        "/api/extract-text",
        files={"file": ("locked.pdf", _encrypted_pdf_bytes(), "application/pdf")},
        data={"export_txt": "false"},
    )

    assert response.status_code == 400
    detail = response.json()["detail"].lower()
    assert "password-protected" in detail
    assert "unlock it first" in detail
