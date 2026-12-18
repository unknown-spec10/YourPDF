"""Unit and integration tests for PKCS#12 PAdES signing and signature verification."""

from __future__ import annotations

import datetime as dt
import io
import socket
from pathlib import Path
from unittest.mock import patch

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID
from PIL import Image
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature
from reportlab.lib.pagesizes import LETTER
from reportlab.pdfgen import canvas

from app.storage import tmp_root
from app.tasks.pdf.pades import SafeHTTPTimeStamper, validate_tsa_url


def _make_pdf(pages: int = 2, text: str = "Master Services Agreement") -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=LETTER)
    for i in range(1, pages + 1):
        c.drawString(72, 720, f"{text} - Page {i} of {pages}")
        c.showPage()
    c.save()
    return buf.getvalue()


def _make_png() -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGBA", (120, 48), (0, 0, 0, 0))
    for x in range(15, 105):
        img.putpixel((x, 24), (20, 40, 120, 255))
        img.putpixel((x, 25), (20, 40, 120, 255))
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_pkcs12(
    *,
    common_name: str = "Alex Rivera",
    issuer_cn: str = "YourPDF Test CA",
    passphrase: str | None = "test-passphrase",
    expired: bool = False,
) -> bytes:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = dt.datetime.now(dt.timezone.utc)
    if expired:
        not_before = now - dt.timedelta(days=400)
        not_after = now - dt.timedelta(days=10)
    else:
        not_before = now - dt.timedelta(days=1)
        not_after = now + dt.timedelta(days=365)

    subject = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, common_name),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "YourPDF Test Org"),
        ]
    )
    issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, issuer_cn)])

    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(not_before)
        .not_valid_after(not_after)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=True,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .sign(key, hashes.SHA256())
    )

    encryption: serialization.KeySerializationEncryption = (
        serialization.BestAvailableEncryption(passphrase.encode("utf-8"))
        if passphrase
        else serialization.NoEncryption()
    )
    return pkcs12.serialize_key_and_certificates(
        name=common_name.encode("utf-8"),
        key=key,
        cert=cert,
        cas=None,
        encryption_algorithm=encryption,
    )


def _tmp_files() -> set[Path]:
    root = Path(tmp_root())
    if not root.exists():
        return set()
    return {
        p
        for p in root.rglob("*")
        if p.is_file() and p.suffix in {".pdf", ".p12", ".pfx", ".png", ".jpg"}
    }


def test_invisible_pades_sign_and_verify_roundtrip(client):
    pdf_bytes = _make_pdf(pages=2)
    p12_bytes = _make_pkcs12(common_name="Alex Rivera", passphrase="test-passphrase")

    before_files = _tmp_files()
    sign_resp = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("contract.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("alex.p12", p12_bytes, "application/x-pkcs12"),
        },
        data={
            "passphrase": "test-passphrase",
            "visible": "false",
            "reason": "Approved for execution",
            "location": "San Francisco, CA",
            "contact_info": "alex@example.com",
        },
    )
    assert sign_resp.status_code == 200, sign_resp.text
    assert "x-job-code" not in {k.lower() for k in sign_resp.headers}
    assert sign_resp.headers["content-type"].startswith("application/pdf")
    signed_pdf = sign_resp.content
    assert signed_pdf.startswith(b"%PDF-")

    # Verify directly with pyHanko
    reader = PdfFileReader(io.BytesIO(signed_pdf))
    assert len(reader.embedded_signatures) == 1
    pyhanko_status = validate_pdf_signature(reader.embedded_signatures[0])
    assert pyhanko_status.intact is True

    # Verify via POST /api/v1/signatures/verify
    verify_resp = client.post(
        "/api/v1/signatures/verify",
        files={"file": ("signed_contract.pdf", signed_pdf, "application/pdf")},
    )
    assert verify_resp.status_code == 200, verify_resp.text
    body = verify_resp.json()
    assert body["signed"] is True
    assert body["signature_count"] == 1
    assert body["all_valid"] is True
    sig = body["signatures"][0]
    assert sig["signer_name"] == "Alex Rivera"
    assert sig["issuer"] == "YourPDF Test CA"
    assert sig["reason"] == "Approved for execution"
    assert sig["location"] == "San Francisco, CA"
    assert sig["contact_info"] == "alex@example.com"
    assert sig["integrity_intact"] is True
    assert sig["covers_whole_document"] is True
    assert sig["modified_after_signing"] is False
    assert sig["certificate_expired"] is False
    assert sig["status"] == "valid"
    assert sig["valid_from"] is not None
    assert sig["valid_to"] is not None

    # Zero-retention cleanup check
    assert _tmp_files() == before_files


def test_visible_pades_sign_with_graphic_and_passwordless_pfx(client):
    pdf_bytes = _make_pdf(pages=2)
    pfx_bytes = _make_pkcs12(common_name="Jordan Vance", passphrase=None)
    png_bytes = _make_png()

    sign_resp = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("agreement.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("jordan.pfx", pfx_bytes, "application/x-pkcs12"),
            "appearance_image": ("sig.png", png_bytes, "image/png"),
        },
        data={
            "passphrase": "",
            "visible": "true",
            "page": "2",
            "cx": "30",
            "cy": "80",
            "width": "35",
            "height": "14",
            "reason": "Counterparty sign-off",
            "location": "New York, NY",
        },
    )
    assert sign_resp.status_code == 200, sign_resp.text
    signed_pdf = sign_resp.content

    verify_resp = client.post(
        "/api/v1/signatures/verify",
        files={"file": ("signed_agreement.pdf", signed_pdf, "application/pdf")},
    )
    assert verify_resp.status_code == 200
    body = verify_resp.json()
    assert body["signed"] is True
    assert body["signature_count"] == 1
    assert body["all_valid"] is True
    assert body["signatures"][0]["signer_name"] == "Jordan Vance"
    assert body["signatures"][0]["integrity_intact"] is True


def test_cosigning_preserves_prior_signature_without_invalidation(client):
    pdf_bytes = _make_pdf(pages=1)
    cert_a = _make_pkcs12(common_name="Signer One", passphrase="pass-one")
    cert_b = _make_pkcs12(common_name="Signer Two", passphrase="pass-two")

    first = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("contract.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("one.p12", cert_a, "application/x-pkcs12"),
        },
        data={"passphrase": "pass-one", "visible": "false", "reason": "First signature"},
    )
    assert first.status_code == 200, first.text

    second = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("contract_signed_1.pdf", first.content, "application/pdf"),
            "certificate": ("two.p12", cert_b, "application/x-pkcs12"),
        },
        data={"passphrase": "pass-two", "visible": "false", "reason": "Second signature"},
    )
    assert second.status_code == 200, second.text
    # Incremental signing MUST NOT emit SIGNATURES_INVALIDATED
    assert second.headers.get("x-job-code") != "SIGNATURES_INVALIDATED"

    verify_resp = client.post(
        "/api/v1/signatures/verify",
        files={"file": ("contract_signed_2.pdf", second.content, "application/pdf")},
    )
    assert verify_resp.status_code == 200
    body = verify_resp.json()
    assert body["signed"] is True
    assert body["signature_count"] == 2
    assert body["all_valid"] is True
    names = [s["signer_name"] for s in body["signatures"]]
    assert names == ["Signer One", "Signer Two"]
    assert all(s["integrity_intact"] is True for s in body["signatures"])
    assert all(s["status"] == "valid" for s in body["signatures"])


def test_tampered_pdf_fails_verification(client):
    pdf_bytes = _make_pdf(pages=1, text="Original Contract Terms")
    p12_bytes = _make_pkcs12(common_name="Alex Rivera", passphrase="test-passphrase")

    sign_resp = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("contract.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("alex.p12", p12_bytes, "application/x-pkcs12"),
        },
        data={"passphrase": "test-passphrase", "visible": "false"},
    )
    assert sign_resp.status_code == 200
    signed_pdf = bytearray(sign_resp.content)

    # Tamper with bytes in the signed PDF header/body (inside the signed byte range)
    idx = signed_pdf.find(b"Original")
    if idx != -1:
        signed_pdf[idx : idx + 8] = b"Modified"
    else:
        # Flip a byte early in the PDF stream
        signed_pdf[30] ^= 0x01

    verify_resp = client.post(
        "/api/v1/signatures/verify",
        files={"file": ("tampered.pdf", bytes(signed_pdf), "application/pdf")},
    )
    assert verify_resp.status_code == 200, verify_resp.text
    body = verify_resp.json()
    assert body["signed"] is True
    assert body["signature_count"] == 1
    assert body["all_valid"] is False
    sig = body["signatures"][0]
    assert sig["integrity_intact"] is False
    assert sig["modified_after_signing"] is True
    assert sig["status"] == "invalid"


def test_unsigned_pdf_verify_returns_empty_list(client):
    pdf_bytes = _make_pdf(pages=1)
    verify_resp = client.post(
        "/api/v1/signatures/verify",
        files={"file": ("unsigned.pdf", pdf_bytes, "application/pdf")},
    )
    assert verify_resp.status_code == 200
    body = verify_resp.json()
    assert body["signed"] is False
    assert body["signature_count"] == 0
    assert body["signatures"] == []


def test_invalid_passphrase_corrupt_bundle_and_expired_cert_return_400_and_cleanup(client):
    pdf_bytes = _make_pdf(pages=1)
    valid_p12 = _make_pkcs12(passphrase="correct-passphrase")
    expired_p12 = _make_pkcs12(passphrase="expired-passphrase", expired=True)

    before_files = _tmp_files()

    # 1. Wrong passphrase
    resp_wrong = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("cert.p12", valid_p12, "application/x-pkcs12"),
        },
        data={"passphrase": "wrong-passphrase"},
    )
    assert resp_wrong.status_code == 400
    assert "passphrase" in resp_wrong.json()["detail"].lower()

    # 2. Corrupted PKCS#12
    resp_corrupt = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("broken.p12", b"not-a-pkcs12-bundle", "application/x-pkcs12"),
        },
        data={"passphrase": ""},
    )
    assert resp_corrupt.status_code == 400
    assert "pkcs#12" in resp_corrupt.json()["detail"].lower()

    # 3. Expired certificate
    resp_expired = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("expired.pfx", expired_p12, "application/x-pkcs12"),
        },
        data={"passphrase": "expired-passphrase"},
    )
    assert resp_expired.status_code == 400
    assert "expired" in resp_expired.json()["detail"].lower()

    # 4. Unsupported extension
    resp_ext = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("cert.pem", b"-----BEGIN CERTIFICATE-----", "application/x-pem-file"),
        },
        data={"passphrase": ""},
    )
    assert resp_ext.status_code == 400
    assert ".p12" in resp_ext.json()["detail"]

    # Zero-retention cleanup after all error paths
    assert _tmp_files() == before_files


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://timestamp.digicert.com",
        "https://127.0.0.1/tsa",
        "https://localhost/tsa",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/tsa",
        "https://192.168.1.10/tsa",
        "https://[::1]/tsa",
        "https://user:pass@timestamp.digicert.com",
        "https://timestamp.digicert.com:8443/tsa",
    ],
)
def test_tsa_url_ssrf_validation_rejects_unsafe_urls(client, bad_url):
    pdf_bytes = _make_pdf(pages=1)
    p12_bytes = _make_pkcs12(passphrase="test-passphrase")

    resp = client.post(
        "/api/v1/sign/certificate",
        files={
            "file": ("doc.pdf", pdf_bytes, "application/pdf"),
            "certificate": ("cert.p12", p12_bytes, "application/x-pkcs12"),
        },
        data={"passphrase": "test-passphrase", "tsa_url": bad_url},
    )
    assert resp.status_code == 400


def test_tsa_dns_resolving_to_private_ip_is_blocked():
    parsed = validate_tsa_url("https://tsa.example.com/rfc3161")
    stamper = SafeHTTPTimeStamper(parsed, timeout=5.0)
    fake_addrinfo = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
    with patch("app.tasks.pdf.pades.socket.getaddrinfo", return_value=fake_addrinfo):
        with pytest.raises(Exception) as exc_info:
            stamper._post_tsq(b"dummy")
        assert "private or local" in str(exc_info.value).lower()
