"""PKCS#12 PAdES cryptographic signing and signature verification using pyHanko.

All operations run synchronously in-process with strict zero-retention cleanup:
uploaded PDFs, PKCS#12 bundles, optional appearance images, and failed outputs
are deleted in ``finally`` blocks before the task returns. Certificate
passphrases and private key material are never logged.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import http.client
import io
import ipaddress
import logging
import os
import socket
import ssl
import uuid
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from asn1crypto import cms, keys, tsp, x509 as asn1_x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.serialization import pkcs12
from PIL import Image, ImageDraw, ImageFont
from pyhanko.pdf_utils import images as pyhanko_images
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign import fields, signers, timestamps
from pyhanko.sign.diff_analysis import ModificationLevel
from pyhanko.sign.validation import validate_pdf_signature
from pyhanko.sign.validation.errors import SignatureValidationError
from pyhanko.sign.validation.status import SignatureCoverageLevel
from pyhanko.stamp import StaticStampStyle
from pyhanko_certvalidator.registry import SimpleCertificateStore

from app.errors import DomainError, InvalidRequest
from app.limits import validate_source_pages
from app.tasks.common import FileArtifact, cleanup_paths, output_filename, resolve_path
from app.tasks.pdf.encrypted import require_pypdf_unlocked
from app.tasks.pdf.web_to_pdf.ssrf import is_public_ip

logger = logging.getLogger(__name__)

TSA_TIMEOUT_SEC = 5.0
MAX_TSA_URL_CHARS = 2048
MAX_TSA_RESPONSE_BYTES = 1 * 1024 * 1024  # 1 MiB cap for RFC 3161 responses
MAX_METADATA_CHARS = 250


@dataclass(frozen=True)
class ParsedTsaUrl:
    host: str
    port: int
    path: str
    host_header: str
    original: str


def validate_tsa_url(raw_url: str) -> ParsedTsaUrl:
    """Validate an optional RFC 3161 TSA URL for HTTPS-only public-host access.

    Rejects non-HTTPS schemes, embedded credentials, non-443 ports, and private,
    loopback, link-local, or reserved IP literals.
    """
    url = (raw_url or "").strip()
    if len(url) > MAX_TSA_URL_CHARS:
        raise InvalidRequest(
            f"Timestamp server URL must be at most {MAX_TSA_URL_CHARS} characters."
        )
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise InvalidRequest("Timestamp server URL is not a valid URL.") from exc

    scheme = (parts.scheme or "").lower()
    if scheme != "https":
        raise InvalidRequest("Timestamp server URL must use https://.")
    if parts.username or parts.password:
        raise InvalidRequest("Timestamp server URL cannot contain embedded credentials.")

    hostname = (parts.hostname or "").strip().rstrip(".")
    if not hostname:
        raise InvalidRequest("Timestamp server URL must include a host name.")
    if hostname.lower() in {"localhost", "localhost.localdomain"} or hostname.lower().endswith(
        ".localhost"
    ):
        raise InvalidRequest("Timestamp server URL cannot point to a private or local host.")

    try:
        port = parts.port or 443
    except ValueError as exc:
        raise InvalidRequest("Timestamp server URL has an invalid port.") from exc
    if port != 443:
        raise InvalidRequest("Timestamp server URL must use the standard HTTPS port (443).")

    try:
        ipaddress.ip_address(hostname)
        ascii_host = hostname
        if not is_public_ip(ascii_host):
            raise InvalidRequest("Timestamp server URL cannot point to a private or local address.")
    except ValueError:
        try:
            ascii_host = hostname.encode("idna").decode("ascii")
        except UnicodeError as exc:
            raise InvalidRequest("Timestamp server URL has an invalid host name.") from exc

    path = parts.path or "/"
    if parts.query:
        path = f"{path}?{parts.query}"
    host_header = f"[{ascii_host}]" if ":" in ascii_host else ascii_host
    return ParsedTsaUrl(
        host=ascii_host,
        port=port,
        path=path,
        host_header=host_header,
        original=url,
    )


def _resolve_public_tsa_ips(host: str, port: int) -> list[str]:
    """Resolve ``host`` and verify every returned IP is globally routable."""
    try:
        ipaddress.ip_address(host)
        if not is_public_ip(host):
            raise InvalidRequest("Timestamp server URL cannot point to a private or local address.")
        return [host]
    except ValueError:
        pass

    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise InvalidRequest(
            "Could not resolve the timestamp server host. Check the URL and try again."
        ) from exc

    ips: list[str] = []
    for info in infos:
        addr = info[4][0]
        if not is_public_ip(addr):
            raise InvalidRequest(
                "Timestamp server host resolved to a private or local address, which is not allowed."
            )
        if addr not in ips:
            ips.append(addr)

    if not ips:
        raise InvalidRequest("Could not resolve a public address for the timestamp server.")
    return ips


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection pinned to a pre-validated IP while preserving TLS SNI & cert verification."""

    def __init__(
        self,
        *,
        connect_ip: str,
        server_hostname: str,
        port: int,
        timeout: float,
        context: ssl.SSLContext,
    ) -> None:
        super().__init__(host=server_hostname, port=port, timeout=timeout, context=context)
        self._connect_ip = connect_ip
        self._server_hostname = server_hostname

    def connect(self) -> None:
        raw_sock = socket.create_connection((self._connect_ip, self.port), timeout=self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw_sock, server_hostname=self._server_hostname)
        except Exception:
            raw_sock.close()
            raise


class SafeHTTPTimeStamper(timestamps.TimeStamper):
    """RFC 3161 TimeStamper with SSRF protection, DNS pinning, and a strict 5-second timeout."""

    def __init__(self, parsed_url: ParsedTsaUrl, *, timeout: float = TSA_TIMEOUT_SEC) -> None:
        super().__init__()
        self._parsed = parsed_url
        self._timeout = timeout

    def _post_tsq(self, req_bytes: bytes) -> bytes:
        ips = _resolve_public_tsa_ips(self._parsed.host, self._parsed.port)
        ssl_ctx = ssl.create_default_context()
        last_err: Exception | None = None

        for ip in ips:
            conn = _PinnedHTTPSConnection(
                connect_ip=ip,
                server_hostname=self._parsed.host,
                port=self._parsed.port,
                timeout=self._timeout,
                context=ssl_ctx,
            )
            try:
                conn.request(
                    "POST",
                    self._parsed.path,
                    body=req_bytes,
                    headers={
                        "Host": self._parsed.host_header,
                        "Content-Type": "application/timestamp-query",
                        "Accept": "application/timestamp-reply",
                        "User-Agent": "YourPDF-PAdES/1.0",
                    },
                )
                resp = conn.getresponse()
                if resp.status != 200:
                    raise InvalidRequest(
                        f"Timestamp server returned HTTP {resp.status}. "
                        "Verify the RFC 3161 TSA URL or sign without a timestamp server."
                    )
                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(16 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_TSA_RESPONSE_BYTES:
                        raise InvalidRequest("Timestamp server response exceeded the size limit.")
                    chunks.append(chunk)
                return b"".join(chunks)
            except InvalidRequest:
                raise
            except (TimeoutError, socket.timeout) as exc:
                last_err = exc
                continue
            except (OSError, http.client.HTTPException, ssl.SSLError) as exc:
                last_err = exc
                continue
            finally:
                with contextlib.suppress(Exception):
                    conn.close()

        if isinstance(last_err, (TimeoutError, socket.timeout)):
            raise InvalidRequest(
                "Timestamp server timed out after 5 seconds. "
                "Try again or sign without a timestamp server."
            )
        raise InvalidRequest(
            "Could not reach the timestamp server. "
            "Check the HTTPS URL or sign without a timestamp server."
        )

    async def async_request_tsa_response(self, req: tsp.TimeStampReq) -> tsp.TimeStampResp:
        body = self._post_tsq(req.dump())
        try:
            return tsp.TimeStampResp.load(body)
        except Exception as exc:
            raise InvalidRequest(
                "Timestamp server returned an unreadable RFC 3161 response."
            ) from exc

    async def async_timestamp(self, message_digest: bytes, md_algorithm: str) -> cms.ContentInfo:
        return await super().async_timestamp(message_digest, md_algorithm)


def _format_utc(value: dt.datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _extract_asn1_name(name_obj: asn1_x509.Name) -> tuple[str, str | None]:
    native = name_obj.native if hasattr(name_obj, "native") else {}
    if not isinstance(native, dict):
        native = {}
    cn = native.get("common_name")
    org = native.get("organization_name")
    email = native.get("email_address")
    if isinstance(cn, list):
        cn = cn[0] if cn else None
    if isinstance(org, list):
        org = org[0] if org else None
    if isinstance(email, list):
        email = email[0] if email else None
    display = str(cn or org or email or getattr(name_obj, "human_friendly", "") or "Unknown")
    return display.strip(), (str(email).strip() if email else None)


def _load_pkcs12_signer(
    cert_bytes: bytes,
    passphrase: str | None,
) -> tuple[signers.SimpleSigner, str]:
    """Load a PKCS#12 bundle into a pyHanko SimpleSigner and validate certificate dates.

    Returns ``(signer, signer_common_name)``. Never logs ``passphrase`` or key material.
    """
    pwd_bytes: bytes | None = passphrase.encode("utf-8") if passphrase else None
    try:
        private_key, leaf_cert, additional_certs = pkcs12.load_key_and_certificates(
            cert_bytes, pwd_bytes
        )
    except ValueError as exc:
        msg = str(exc).lower()
        if "mac" in msg or "password" in msg or "passphrase" in msg or "decrypt" in msg:
            raise InvalidRequest(
                "The certificate passphrase is incorrect. "
                "Check the passphrase and try again, or leave it blank if the file is not password-protected."
            ) from exc
        raise InvalidRequest(
            "Could not read the certificate file. "
            "Upload a valid PKCS#12 (.p12 or .pfx) bundle containing a private key and certificate."
        ) from exc
    except Exception as exc:
        raise InvalidRequest(
            "Could not read the certificate file. Upload a valid PKCS#12 (.p12 or .pfx) bundle."
        ) from exc

    if private_key is None or leaf_cert is None:
        raise InvalidRequest(
            "This certificate bundle is missing a private key or signing certificate. "
            "Export a full PKCS#12 (.p12 or .pfx) bundle that includes both the private key and certificate."
        )

    now_utc = dt.datetime.now(dt.timezone.utc)
    not_before = leaf_cert.not_valid_before_utc
    not_after = leaf_cert.not_valid_after_utc
    if now_utc > not_after:
        expired_str = not_after.strftime("%Y-%m-%d")
        raise InvalidRequest(
            f"This signing certificate expired on {expired_str}. "
            "Upload a valid, unexpired PKCS#12 certificate to sign this PDF."
        )
    if now_utc < not_before:
        starts_str = not_before.strftime("%Y-%m-%d")
        raise InvalidRequest(
            f"This signing certificate is not valid until {starts_str}. "
            "Upload a currently active certificate."
        )

    key_der = private_key.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    cert_der = leaf_cert.public_bytes(serialization.Encoding.DER)
    asn1_key = keys.PrivateKeyInfo.load(key_der)
    asn1_cert = asn1_x509.Certificate.load(cert_der)
    other_certs = [
        asn1_x509.Certificate.load(c.public_bytes(serialization.Encoding.DER))
        for c in (additional_certs or [])
    ]

    signer_cn, _ = _extract_asn1_name(asn1_cert.subject)
    simple_signer = signers.SimpleSigner(
        signing_cert=asn1_cert,
        signing_key=asn1_key,
        cert_registry=SimpleCertificateStore.from_certs([asn1_cert, *other_certs]),
    )
    return simple_signer, signer_cn


def _load_pil_font(
    size: int, *, bold: bool = False
) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            with contextlib.suppress(Exception):
                return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def _truncate_text(draw: ImageDraw.ImageDraw, text: str, font: Any, max_width: int) -> str:
    if max_width <= 0:
        return ""
    if draw.textlength(text, font=font) <= max_width:
        return text
    ellipsis = "..."
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(text[:mid] + ellipsis, font=font) <= max_width:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo] + ellipsis if lo > 0 else ellipsis


def _render_visible_stamp_image(
    *,
    box_w_pt: float,
    box_h_pt: float,
    signer_name: str,
    signed_at_utc: str,
    reason: str = "",
    location: str = "",
    appearance_image_path: str | None = None,
) -> Image.Image:
    """Render a crisp high-DPI PIL image for the visible PAdES signature box."""
    scale = 3.0
    img_w = max(180, int(round(box_w_pt * scale)))
    img_h = max(60, int(round(box_h_pt * scale)))

    canvas = Image.new("RGBA", (img_w, img_h), (255, 250, 246, 245))
    draw = ImageDraw.Draw(canvas)

    border_w = max(2, int(round(1.5 * scale)))
    radius = max(4, int(round(4 * scale)))
    draw.rounded_rectangle(
        [border_w // 2, border_w // 2, img_w - 1 - border_w // 2, img_h - 1 - border_w // 2],
        radius=radius,
        fill=(255, 251, 248, 245),
        outline=(204, 125, 86, 255),
        width=border_w,
    )

    pad_x = max(8, int(round(8 * scale)))
    pad_y = max(6, int(round(6 * scale)))
    text_left = pad_x

    if appearance_image_path and os.path.exists(appearance_image_path):
        try:
            with Image.open(appearance_image_path) as raw_img:
                sig_img = raw_img.convert("RGBA")
                max_sig_w = max(24, int((img_w - pad_x * 3) * 0.36))
                max_sig_h = max(24, img_h - pad_y * 2)
                sig_img.thumbnail((max_sig_w, max_sig_h), Image.Resampling.LANCZOS)
                paste_x = pad_x + (max_sig_w - sig_img.width) // 2
                paste_y = (img_h - sig_img.height) // 2
                canvas.paste(sig_img, (paste_x, paste_y), sig_img)
                text_left = pad_x + max_sig_w + pad_x
        except Exception:
            # Ignore decorative image decode failure; text stamp still renders cleanly.
            pass

    avail_w = max(40, img_w - text_left - pad_x)
    lines: list[tuple[str, bool]] = [
        (f"Digitally signed by {signer_name}", True),
        (f"Date: {signed_at_utc}", False),
    ]
    if reason:
        lines.append((f"Reason: {reason}", False))
    if location:
        lines.append((f"Location: {location}", False))

    usable_h = max(24, img_h - pad_y * 2)
    base_font_size = max(14, min(32, int(usable_h / (len(lines) * 1.45))))
    title_font = _load_pil_font(base_font_size, bold=True)
    body_font = _load_pil_font(max(12, int(base_font_size * 0.88)), bold=False)

    line_step = int(base_font_size * 1.32)
    total_text_h = line_step * len(lines)
    y = max(pad_y, (img_h - total_text_h) // 2)

    for text, is_bold in lines:
        font = title_font if is_bold else body_font
        color = (28, 27, 24, 255) if is_bold else (74, 70, 63, 255)
        clipped = _truncate_text(draw, text, font, avail_w)
        draw.text((text_left, y), clipped, fill=color, font=font)
        y += line_step

    return canvas


def _compute_visible_box(
    *,
    media_box: tuple[float, float, float, float],
    rotation: int,
    cx_pct: float,
    cy_pct: float,
    width_pct: float,
    height_pct: float,
) -> tuple[int, int, int, int]:
    """Convert percentage placement (top-left display space) to PDF user-space box (x1, y1, x2, y2)."""
    x0, y0, x1, y1 = media_box
    raw_w = max(1.0, x1 - x0)
    raw_h = max(1.0, y1 - y0)
    rot_norm = rotation % 360

    disp_w, disp_h = (raw_h, raw_w) if rot_norm in (90, 270) else (raw_w, raw_h)
    box_w = max(36.0, disp_w * (width_pct / 100.0))
    box_h = max(20.0, disp_h * (height_pct / 100.0))

    center_x = disp_w * (cx_pct / 100.0)
    center_y_from_bottom = disp_h * (1.0 - cy_pct / 100.0)

    bx1 = max(0.0, min(disp_w - box_w, center_x - box_w / 2.0))
    by1 = max(0.0, min(disp_h - box_h, center_y_from_bottom - box_h / 2.0))
    bx2 = min(disp_w, bx1 + box_w)
    by2 = min(disp_h, by1 + box_h)

    return (int(round(x0 + bx1)), int(round(y0 + by1)), int(round(x0 + bx2)), int(round(y0 + by2)))


def _unique_sig_field_name(existing_names: set[str]) -> str:
    for _ in range(16):
        candidate = f"Signature_{uuid.uuid4().hex[:8]}"
        if candidate not in existing_names:
            return candidate
    return f"Signature_{uuid.uuid4().hex}"


def sign_pdf_certificate_task(
    relative_path: str,
    cert_relative_path: str,
    *,
    passphrase: str = "",
    visible: bool = False,
    page: int = 1,
    cx: float = 25.0,
    cy: float = 82.0,
    width: float = 32.0,
    height: float = 12.0,
    reason: str = "",
    location: str = "",
    contact_info: str = "",
    tsa_url: str = "",
    appearance_image_relative_path: str | None = None,
    original_filename: str | None = None,
) -> FileArtifact:
    """Incrementally sign a PDF using a PKCS#12 certificate (PAdES-B-B or PAdES-B-T)."""
    file_path = resolve_path(relative_path)
    cert_path = resolve_path(cert_relative_path)
    appearance_path = (
        resolve_path(appearance_image_relative_path) if appearance_image_relative_path else None
    )
    output_path = os.path.join(
        os.path.dirname(file_path), f"cert_signed_{uuid.uuid4().hex[:12]}.pdf"
    )
    keep_output = False

    try:
        # Validate PDF is unlocked and within page budget.
        reader = require_pypdf_unlocked(
            file_path,
            "This PDF is password-protected. Unlock it first before signing.",
        )
        num_pages = len(reader.pages)
        validate_source_pages(num_pages)

        if visible and not (1 <= page <= num_pages):
            raise InvalidRequest(
                f"Page {page} is out of range. This document has {num_pages} page(s)."
            )

        parsed_tsa = validate_tsa_url(tsa_url) if (tsa_url or "").strip() else None

        with open(cert_path, "rb") as cert_handle:
            cert_bytes = cert_handle.read()
        simple_signer, signer_cn = _load_pkcs12_signer(cert_bytes, passphrase)

        clean_reason = (reason or "").strip() or None
        clean_location = (location or "").strip() or None
        clean_contact = (contact_info or "").strip() or None

        timestamper: timestamps.TimeStamper | None = (
            SafeHTTPTimeStamper(parsed_tsa, timeout=TSA_TIMEOUT_SEC) if parsed_tsa else None
        )

        # Read existing PDF into incremental writer so prior digital signatures stay intact.
        with open(file_path, "rb") as pdf_in:
            pdf_bytes = pdf_in.read()

        buf_in = io.BytesIO(pdf_bytes)
        writer = IncrementalPdfFileWriter(buf_in, strict=False)

        existing_fields: set[str] = set()
        with contextlib.suppress(Exception):
            pyhanko_reader = PdfFileReader(io.BytesIO(pdf_bytes), strict=False)
            for embedded in pyhanko_reader.embedded_signatures:
                if embedded.field_name:
                    existing_fields.add(embedded.field_name)

        field_name = _unique_sig_field_name(existing_fields)

        sig_meta = signers.PdfSignatureMetadata(
            field_name=field_name,
            md_algorithm="sha256",
            subfilter=fields.SigSeedSubFilter.PADES,
            reason=clean_reason,
            location=clean_location,
            contact_info=clean_contact,
            name=signer_cn,
        )

        stamp_style: StaticStampStyle | None = None
        if visible:
            target_page = reader.pages[page - 1]
            mb = target_page.mediabox
            media_box = (float(mb.left), float(mb.bottom), float(mb.right), float(mb.top))
            rot = int(target_page.get("/Rotate") or 0)
            box = _compute_visible_box(
                media_box=media_box,
                rotation=rot,
                cx_pct=cx,
                cy_pct=cy,
                width_pct=width,
                height_pct=height,
            )
            now_label = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
            stamp_img = _render_visible_stamp_image(
                box_w_pt=float(box[2] - box[0]),
                box_h_pt=float(box[3] - box[1]),
                signer_name=signer_cn,
                signed_at_utc=now_label,
                reason=clean_reason or "",
                location=clean_location or "",
                appearance_image_path=appearance_path,
            )
            stamp_style = StaticStampStyle(
                background=pyhanko_images.PdfImage(stamp_img),
                border_width=0,
            )
            new_field_spec = fields.SigFieldSpec(
                sig_field_name=field_name,
                on_page=page - 1,
                box=box,
            )
        else:
            new_field_spec = fields.SigFieldSpec(sig_field_name=field_name)

        pdf_signer = signers.PdfSigner(
            signature_meta=sig_meta,
            signer=simple_signer,
            timestamper=timestamper,
            stamp_style=stamp_style,
            new_field_spec=new_field_spec,
        )

        with open(output_path, "wb") as pdf_out:
            pdf_signer.sign_pdf(writer, output=pdf_out)

        download_name = output_filename("signed", original_filename, extension=".pdf")
        keep_output = True
        return FileArtifact(
            path=output_path,
            download_name=download_name,
            cleanup_paths=(output_path,),
            metadata={"signatures_invalidated": False},
        )
    except DomainError:
        raise
    except Exception:
        logger.exception("Certificate signing task failed")
        raise InvalidRequest(
            "Could not apply the digital signature to this PDF. "
            "Check that the PDF and PKCS#12 certificate are valid and try again."
        )
    finally:
        paths_to_clean = [file_path, cert_path]
        if appearance_path:
            paths_to_clean.append(appearance_path)
        cleanup_paths(*paths_to_clean)
        if not keep_output:
            cleanup_paths(output_path)


def _decode_pdf_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def verify_pdf_signatures_task(relative_path: str) -> dict[str, Any]:
    """Inspect and cryptographically verify every embedded signature in a PDF."""
    file_path = resolve_path(relative_path)
    try:
        # Refuse locked or corrupt PDFs with standard 422 codes.
        require_pypdf_unlocked(
            file_path,
            "This PDF is password-protected. Unlock it first to verify signatures.",
        )

        with open(file_path, "rb") as handle:
            reader = PdfFileReader(handle, strict=False)
            embedded_sigs = list(reader.embedded_signatures)

            if not embedded_sigs:
                return {
                    "signed": False,
                    "signature_count": 0,
                    "all_valid": True,
                    "summary": "No digital signatures found in this PDF.",
                    "signatures": [],
                }

            now_utc = dt.datetime.now(dt.timezone.utc)
            results: list[dict[str, Any]] = []

            for idx, sig in enumerate(embedded_sigs, start=1):
                field_name = sig.field_name or f"Signature {idx}"
                sig_obj = sig.sig_object
                reason = _decode_pdf_str(sig_obj.get("/Reason")) if sig_obj else None
                location = _decode_pdf_str(sig_obj.get("/Location")) if sig_obj else None
                contact_info = _decode_pdf_str(sig_obj.get("/ContactInfo")) if sig_obj else None

                signer_name = "Unknown signer"
                signer_email: str | None = None
                issuer = "Unknown issuer"
                serial_number: str | None = None
                valid_from: str | None = None
                valid_to: str | None = None
                certificate_expired = False

                with contextlib.suppress(Exception):
                    cert = sig.signer_cert
                    if cert is not None:
                        signer_name, signer_email = _extract_asn1_name(cert.subject)
                        issuer, _ = _extract_asn1_name(cert.issuer)
                        serial_number = format(cert.serial_number, "X")
                        not_before = cert.not_valid_before
                        not_after = cert.not_valid_after
                        valid_from = _format_utc(not_before)
                        valid_to = _format_utc(not_after)
                        if not_after is not None:
                            na_utc = (
                                not_after.replace(tzinfo=dt.timezone.utc)
                                if not_after.tzinfo is None
                                else not_after.astimezone(dt.timezone.utc)
                            )
                            certificate_expired = now_utc > na_utc

                signing_time: str | None = None
                timestamp_time: str | None = None
                has_timestamp = False
                integrity_intact = False
                covers_whole_document = False
                modified_after_signing = True
                status_label = "invalid"
                summary_text = "Signature could not be cryptographically verified."

                try:
                    val_status = validate_pdf_signature(sig)
                    integrity_intact = bool(val_status.intact)

                    if val_status.timestamp_validity is not None:
                        ts_dt = getattr(val_status.timestamp_validity, "timestamp", None)
                        if ts_dt is not None:
                            timestamp_time = _format_utc(ts_dt)
                            has_timestamp = True

                    reported_dt = getattr(val_status, "signer_reported_dt", None)
                    signing_time = timestamp_time or _format_utc(reported_dt)

                    coverage = val_status.coverage
                    mod_level = (
                        val_status.diff_result.modification_level
                        if val_status.diff_result is not None
                        else None
                    )

                    if coverage == SignatureCoverageLevel.ENTIRE_FILE:
                        covers_whole_document = True
                        modified_after_signing = False
                    elif coverage == SignatureCoverageLevel.ENTIRE_REVISION:
                        # Incremental co-signatures or LTA updates are permitted post-signing updates.
                        if mod_level in (
                            None,
                            ModificationLevel.NONE,
                            ModificationLevel.LTA_UPDATES,
                            ModificationLevel.FORM_FILLING,
                        ):
                            covers_whole_document = True
                            modified_after_signing = False
                        else:
                            covers_whole_document = False
                            modified_after_signing = True
                    else:
                        covers_whole_document = False
                        modified_after_signing = True

                    if not integrity_intact:
                        status_label = "invalid"
                        modified_after_signing = True
                        summary_text = "Signature digest does not match — this document was modified after signing."
                    elif modified_after_signing:
                        status_label = "invalid"
                        summary_text = (
                            "Document bytes were modified after this signature was applied."
                        )
                    elif certificate_expired:
                        status_label = "warning"
                        summary_text = "Signature integrity is intact, but the signing certificate has expired."
                    else:
                        status_label = "valid"
                        summary_text = (
                            "Signature is cryptographically intact and the document is unchanged."
                        )
                except SignatureValidationError:
                    integrity_intact = False
                    covers_whole_document = False
                    modified_after_signing = True
                    status_label = "invalid"
                    summary_text = "Signature failed cryptographic verification or is corrupted."
                except Exception:
                    integrity_intact = False
                    covers_whole_document = False
                    modified_after_signing = True
                    status_label = "invalid"
                    summary_text = "Signature could not be verified due to an invalid structure."

                results.append(
                    {
                        "field_name": field_name,
                        "signer_name": signer_name,
                        "signer_email": signer_email,
                        "issuer": issuer,
                        "serial_number": serial_number,
                        "signing_time": signing_time,
                        "timestamp_time": timestamp_time,
                        "has_timestamp": has_timestamp,
                        "reason": reason,
                        "location": location,
                        "contact_info": contact_info,
                        "valid_from": valid_from,
                        "valid_to": valid_to,
                        "certificate_expired": certificate_expired,
                        "integrity_intact": integrity_intact,
                        "covers_whole_document": covers_whole_document,
                        "modified_after_signing": modified_after_signing,
                        "status": status_label,
                        "summary": summary_text,
                    }
                )

            valid_count = sum(1 for item in results if item["status"] == "valid")
            invalid_count = sum(1 for item in results if item["status"] == "invalid")
            total = len(results)
            all_valid = valid_count == total

            if all_valid:
                noun = "signature" if total == 1 else "signatures"
                overall = f"{total} {noun} valid"
            elif invalid_count > 0:
                noun = "signature" if invalid_count == 1 else "signatures"
                overall = f"{invalid_count} of {total} {noun} invalid or modified"
            else:
                noun = "signature" if total == 1 else "signatures"
                overall = f"{total} {noun} found with warnings"

            return {
                "signed": True,
                "signature_count": total,
                "all_valid": all_valid,
                "summary": overall,
                "signatures": results,
            }
    except DomainError:
        raise
    except Exception:
        logger.exception("Signature verification task failed")
        raise InvalidRequest("Could not inspect signatures in this PDF.")
    finally:
        cleanup_paths(file_path)
