"""Tests for image metadata inspection, scrubbing, and compress/convert strip_metadata controls."""

from __future__ import annotations

import io
import pathlib
import struct
import tempfile
import zlib
from unittest.mock import patch

import pytest
from PIL import ExifTags, Image, ImageCms, ImageFile, PngImagePlugin
from PIL.TiffImagePlugin import IFDRational

from app.errors import InvalidRequest
from app.image_formats import register_image_formats
from app.notices import (
    IMAGE_ALREADY_OPTIMIZED,
    IMAGE_METADATA_STRIPPED_ONLY,
    TARGET_ALREADY_MET,
    TARGET_MET_METADATA_STRIPPED,
)
from app.tasks.image_metadata import (
    _METADATA_INFO_KEYS,
    _scan_png_chunks,
    clean_image_info,
    image_has_metadata,
    inspect_image_metadata_task,
)

register_image_formats()


def _srgb_icc_bytes() -> bytes:
    profile = ImageCms.createProfile("sRGB")
    return ImageCms.ImageCmsProfile(profile).tobytes()


def _build_rich_exif(orientation: int | None = None) -> bytes:
    exif = Image.Exif()
    exif[271] = "Apple"  # Make
    exif[272] = "iPhone 15 Pro"  # Model
    exif[305] = "17.6.1"  # Software
    exif[306] = "2024:09:14 18:42:11"  # DateTime
    exif[315] = "Jane Photographer"  # Artist
    exif[33432] = "Copyright 2024 Jane"  # Copyright
    if orientation is not None:
        exif[274] = orientation

    # Exif sub-IFD (0x8769)
    exif_ifd = exif.get_ifd(ExifTags.IFD.Exif)
    exif_ifd[36867] = "2024:09:14 18:42:11"  # DateTimeOriginal
    exif_ifd[36868] = "2024:09:14 18:42:11"  # DateTimeDigitized
    exif_ifd[42036] = "iPhone 15 Pro back triple camera 6.765mm f/1.78"  # LensModel
    exif_ifd[37386] = IFDRational(24, 1)  # FocalLength
    exif_ifd[33437] = IFDRational(178, 100)  # FNumber
    exif_ifd[33434] = IFDRational(1, 120)  # ExposureTime
    exif_ifd[34855] = 100  # ISOSpeedRatings

    # GPS sub-IFD (0x8825) -> 37.7749 N, 122.4194 W
    gps_ifd = exif.get_ifd(ExifTags.IFD.GPSInfo)
    gps_ifd[1] = "N"  # GPSLatitudeRef
    gps_ifd[2] = (IFDRational(37, 1), IFDRational(46, 1), IFDRational(2964, 100))  # GPSLatitude
    gps_ifd[3] = "W"  # GPSLongitudeRef
    gps_ifd[4] = (IFDRational(122, 1), IFDRational(25, 1), IFDRational(984, 100))  # GPSLongitude
    gps_ifd[5] = 0  # GPSAltitudeRef
    gps_ifd[6] = IFDRational(15, 1)  # GPSAltitude

    return exif.tobytes()


def _inject_jpeg_xmp_and_iptc(jpeg_bytes: bytes) -> bytes:
    """Inject valid APP1 XMP and APP13 Photoshop/IPTC segments after JPEG SOI."""
    assert jpeg_bytes[:2] == b"\xff\xd8"

    xmp_payload = (
        b"http://ns.adobe.com/xap/1.0/\x00"
        b'<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/">'
        b'<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>'
        b"</x:xmpmeta>"
        b'<?xpacket end="w"?>'
    )
    app1 = b"\xff\xe1" + struct.pack(">H", len(xmp_payload) + 2) + xmp_payload

    # Minimal Photoshop 3.0 APP13 carrying an 8BIM IPTC record (0x0404) with ObjectName (2:5)
    iptc_record = b"\x1c\x02\x05\x00\x05Photo"
    if len(iptc_record) % 2 == 1:
        iptc_record += b"\x00"
    bim = (
        b"8BIM"
        + struct.pack(">H", 0x0404)
        + b"\x00\x00"
        + struct.pack(">I", len(iptc_record))
        + iptc_record
    )
    app13_payload = b"Photoshop 3.0\x00" + bim
    app13 = b"\xff\xed" + struct.pack(">H", len(app13_payload) + 2) + app13_payload

    return jpeg_bytes[:2] + app1 + app13 + jpeg_bytes[2:]


def _make_image_with_metadata(
    fmt: str,
    *,
    width: int = 80,
    height: int = 40,
    orientation: int | None = None,
    include_icc: bool = True,
    include_xmp_iptc: bool = False,
) -> tuple[bytes, str, str]:
    """Generate a test image in ``fmt`` with EXIF, GPS, optional ICC, XMP/IPTC, or PNG text."""
    img = Image.new("RGB", (width, height), (120, 80, 40))
    # Draw an asymmetric top-left block so orientation baking is verifiable on pixel coordinates.
    for y in range(min(10, height)):
        for x in range(min(10, width)):
            img.putpixel((x, y), (240, 20, 20))

    exif_bytes = _build_rich_exif(orientation=orientation)
    icc_bytes = _srgb_icc_bytes() if include_icc else None
    buf = io.BytesIO()

    if fmt == "JPEG":
        kwargs: dict = {"quality": 90, "exif": exif_bytes}
        if icc_bytes:
            kwargs["icc_profile"] = icc_bytes
        img.save(buf, "JPEG", **kwargs)
        data = buf.getvalue()
        if include_xmp_iptc:
            data = _inject_jpeg_xmp_and_iptc(data)
        return data, "sample.jpg", "image/jpeg"

    if fmt == "PNG":
        pnginfo = PngImagePlugin.PngInfo()
        pnginfo.add_text("Author", "Jane Doe")
        pnginfo.add_text("Comment", "Secret internal draft")
        pnginfo.add_text("XML:com.adobe.xmp", "<x:xmpmeta/>")
        kwargs = {"pnginfo": pnginfo, "exif": exif_bytes}
        if icc_bytes:
            kwargs["icc_profile"] = icc_bytes
        img.save(buf, "PNG", **kwargs)
        return buf.getvalue(), "sample.png", "image/png"

    if fmt == "WEBP":
        kwargs = {"quality": 90, "exif": exif_bytes}
        if icc_bytes:
            kwargs["icc_profile"] = icc_bytes
        img.save(buf, "WEBP", **kwargs)
        return buf.getvalue(), "sample.webp", "image/webp"

    if fmt == "HEIC":
        kwargs = {"quality": 90, "exif": exif_bytes}
        if icc_bytes:
            kwargs["icc_profile"] = icc_bytes
        img.save(buf, "HEIF", **kwargs)
        return buf.getvalue(), "sample.heic", "image/heic"

    if fmt == "AVIF":
        kwargs = {"quality": 90, "exif": exif_bytes}
        if icc_bytes:
            kwargs["icc_profile"] = icc_bytes
        img.save(buf, "AVIF", **kwargs)
        return buf.getvalue(), "sample.avif", "image/avif"

    raise ValueError(f"Unsupported test format: {fmt}")


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP", "HEIC", "AVIF"])
def test_inspect_and_scrub_roundtrip_all_formats(client, fmt):
    """Inspect detects EXIF/GPS/camera/ICC and scrub removes all metadata while retaining ICC."""
    raw, filename, mime = _make_image_with_metadata(
        fmt,
        include_icc=True,
        include_xmp_iptc=(fmt == "JPEG"),
    )

    inspect_res = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, raw, mime)},
    )
    assert inspect_res.status_code == 200, inspect_res.text
    meta = inspect_res.json()

    assert meta["has_metadata"] is True
    assert meta["has_exif"] is True
    assert meta["has_gps"] is True
    assert meta["gps"]["latitude"] == pytest.approx(37.7749, abs=0.001)
    assert meta["gps"]["longitude"] == pytest.approx(-122.4194, abs=0.001)
    assert meta["camera"]["make"] == "Apple"
    assert meta["camera"]["model"] == "iPhone 15 Pro"
    assert "6.765mm" in meta["camera"]["lens"]
    assert meta["timestamps"]["date_time_original"] == "2024:09:14 18:42:11"
    assert meta["software"] == "17.6.1"
    assert meta["copyright"] == "Copyright 2024 Jane"
    assert meta["has_icc_profile"] is True

    if fmt == "JPEG":
        assert meta["has_xmp"] is True
        assert meta["has_iptc"] is True
    if fmt == "PNG":
        assert meta["has_xmp"] is True
        assert set(meta["png_text_keys"]) >= {"Author", "Comment"}

    # Scrub with preserve_icc_profile=true (default)
    scrub_res = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": (filename, raw, mime)},
        data={"preserve_icc_profile": "true"},
    )
    assert scrub_res.status_code == 200, scrub_res.text
    assert scrub_res.headers.get("x-metadata-stripped") == "true"
    assert "scrubbed_" in scrub_res.headers.get("content-disposition", "")

    # Re-inspect the scrubbed output: zero metadata, ICC preserved
    re_inspect = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, scrub_res.content, mime)},
    )
    assert re_inspect.status_code == 200, re_inspect.text
    clean = re_inspect.json()
    assert clean["has_metadata"] is False
    assert clean["has_exif"] is False
    assert clean["has_gps"] is False
    assert clean["gps"] is None
    assert clean["has_xmp"] is False
    assert clean["has_iptc"] is False
    assert clean["png_text_keys"] == []
    assert clean["tags"] == []
    assert clean["has_icc_profile"] is True


def test_scrub_can_drop_icc_profile_when_disabled(client):
    raw, filename, mime = _make_image_with_metadata("JPEG", include_icc=True)

    scrub_res = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": (filename, raw, mime)},
        data={"preserve_icc_profile": "false"},
    )
    assert scrub_res.status_code == 200
    assert scrub_res.headers.get("x-metadata-stripped") == "true"

    re_inspect = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, scrub_res.content, mime)},
    )
    assert re_inspect.status_code == 200
    clean = re_inspect.json()
    assert clean["has_metadata"] is False
    assert clean["has_icc_profile"] is False


def test_scrub_bakes_exif_orientation(client):
    """A landscape-stored image with EXIF Orientation=6 (90° CW) becomes portrait after scrub."""
    raw, filename, mime = _make_image_with_metadata("JPEG", width=80, height=40, orientation=6)

    inspect_res = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, raw, mime)},
    )
    assert inspect_res.status_code == 200
    # Inspect reports the oriented display dimensions (40 x 80).
    assert inspect_res.json()["width"] == 40
    assert inspect_res.json()["height"] == 80
    assert inspect_res.json()["orientation"] == 6

    scrub_res = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": (filename, raw, mime)},
    )
    assert scrub_res.status_code == 200

    with Image.open(io.BytesIO(scrub_res.content)) as out_img:
        assert out_img.size == (40, 80)
        assert len(out_img.getexif()) == 0


def test_compress_small_image_meeting_target_kb_still_strips_metadata(client):
    """When strip_metadata=true and image already meets target_kb, EXIF/GPS must still be stripped."""
    raw, filename, mime = _make_image_with_metadata(
        "JPEG", width=64, height=64, include_xmp_iptc=True
    )
    assert len(raw) < 50 * 1024

    res = client.post(
        "/api/v1/image/compress",
        files={"file": (filename, raw, mime)},
        data={"target_kb": "50", "strip_metadata": "true"},
    )
    assert res.status_code == 200, res.text
    assert res.headers.get("x-job-code") == TARGET_MET_METADATA_STRIPPED
    assert "strip metadata" in res.headers.get("x-job-notice", "").lower()
    assert res.headers.get("x-metadata-stripped") == "true"

    re_inspect = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, res.content, mime)},
    )
    assert re_inspect.status_code == 200
    clean = re_inspect.json()
    assert clean["has_metadata"] is False
    assert clean["has_gps"] is False
    assert clean["has_xmp"] is False
    assert clean["has_iptc"] is False


def test_compress_unoptimized_image_with_metadata_strips_instead_of_passthrough(client):
    """When compression does not reduce size, strip_metadata=true must not return unstripped raw bytes."""
    # High-entropy JPEG saved at quality=20 grows significantly at quality=100 even after EXIF
    # removal, triggering the IMAGE_METADATA_STRIPPED_ONLY branch.
    img = Image.effect_noise((200, 200), 40).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=20, exif=_build_rich_exif())
    raw = buf.getvalue()

    res = client.post(
        "/api/v1/image/compress",
        files={"file": ("small.jpg", raw, "image/jpeg")},
        data={"quality": "100", "strip_metadata": "true"},
    )
    assert res.status_code == 200, res.text
    assert res.headers.get("x-job-code") == IMAGE_METADATA_STRIPPED_ONLY
    assert "strip metadata" in res.headers.get("x-job-notice", "").lower()
    assert res.headers.get("x-metadata-stripped") == "true"

    re_inspect = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("small.jpg", res.content, "image/jpeg")},
    )
    assert re_inspect.status_code == 200
    assert re_inspect.json()["has_metadata"] is False
    assert re_inspect.json()["has_gps"] is False


def test_compress_under_target_without_metadata_passthrough_reports_not_stripped(client):
    """When strip_metadata=true but the under-target image has no metadata, raw passthrough returns TARGET_ALREADY_MET and X-Metadata-Stripped: false."""
    img = Image.new("RGB", (64, 64), (40, 120, 200))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=75)
    raw = buf.getvalue()
    assert len(raw) < 50 * 1024

    res = client.post(
        "/api/v1/image/compress",
        files={"file": ("clean.jpg", raw, "image/jpeg")},
        data={"target_kb": "50", "strip_metadata": "true"},
    )
    assert res.status_code == 200, res.text
    assert res.content == raw
    assert res.headers.get("x-job-code") == TARGET_ALREADY_MET
    assert res.headers.get("x-metadata-stripped") == "false"
    assert res.headers.get("x-metadata-present") == "false"


def test_compress_already_optimized_without_metadata_passthrough_reports_not_stripped(client):
    """When strip_metadata=true but an already-optimized image has no metadata, raw passthrough returns IMAGE_ALREADY_OPTIMIZED and X-Metadata-Stripped: false."""
    img = Image.effect_noise((200, 200), 40).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=20)
    raw = buf.getvalue()

    res = client.post(
        "/api/v1/image/compress",
        files={"file": ("clean_small.jpg", raw, "image/jpeg")},
        data={"quality": "100", "strip_metadata": "true"},
    )
    assert res.status_code == 200, res.text
    assert res.content == raw
    assert res.headers.get("x-job-code") == IMAGE_ALREADY_OPTIMIZED
    assert res.headers.get("x-metadata-stripped") == "false"
    assert res.headers.get("x-metadata-present") == "false"


def test_compress_preserve_metadata_when_strip_disabled(client):
    """Passing strip_metadata=false on compress retains EXIF metadata."""
    raw, filename, mime = _make_image_with_metadata("JPEG", width=120, height=90)

    res = client.post(
        "/api/v1/image/compress",
        files={"file": (filename, raw, mime)},
        data={"quality": "70", "strip_metadata": "false"},
    )
    assert res.status_code == 200, res.text
    assert res.headers.get("x-metadata-stripped") == "false"
    assert res.headers.get("x-metadata-present") == "true"

    re_inspect = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, res.content, mime)},
    )
    assert re_inspect.status_code == 200
    meta = re_inspect.json()
    assert meta["has_exif"] is True
    assert meta["camera"]["make"] == "Apple"


def test_compress_metadata_free_success_reports_not_stripped(client):
    img = Image.effect_noise((300, 300), 40).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=95)
    raw = buf.getvalue()

    res = client.post(
        "/api/v1/image/compress",
        files={"file": ("plain.jpg", raw, "image/jpeg")},
        data={"quality": "30", "strip_metadata": "true"},
    )
    assert res.status_code == 200, res.text
    assert len(res.content) < len(raw)
    assert res.headers.get("x-metadata-stripped") == "false"
    assert res.headers.get("x-metadata-present") == "false"


def test_convert_metadata_free_reports_not_stripped(client):
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), (20, 40, 60)).save(buf, "PNG")
    raw = buf.getvalue()

    res = client.post(
        "/api/v1/image/convert",
        files={"file": ("plain.png", raw, "image/png")},
        data={"target_format": "webp", "strip_metadata": "true"},
    )
    assert res.status_code == 200, res.text
    assert res.headers.get("x-metadata-stripped") == "false"
    assert res.headers.get("x-metadata-present") == "false"


def test_convert_strip_metadata_and_preserve_metadata(client):
    """Convert strips EXIF/GPS/PNG text when strip_metadata=true and preserves EXIF when false."""
    raw, filename, mime = _make_image_with_metadata("PNG", width=64, height=64)

    stripped = client.post(
        "/api/v1/image/convert",
        files={"file": (filename, raw, mime)},
        data={"target_format": "webp", "strip_metadata": "true"},
    )
    assert stripped.status_code == 200, stripped.text
    assert stripped.headers.get("x-metadata-stripped") == "true"
    assert stripped.headers.get("x-metadata-present") == "true"

    re_inspect_stripped = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("out.webp", stripped.content, "image/webp")},
    )
    assert re_inspect_stripped.status_code == 200
    assert re_inspect_stripped.json()["has_metadata"] is False
    assert re_inspect_stripped.json()["has_icc_profile"] is True

    preserved = client.post(
        "/api/v1/image/convert",
        files={"file": (filename, raw, mime)},
        data={"target_format": "jpg", "strip_metadata": "false"},
    )
    assert preserved.status_code == 200, preserved.text
    assert preserved.headers.get("x-metadata-stripped") == "false"
    assert preserved.headers.get("x-metadata-present") == "true"

    re_inspect_preserved = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("out.jpg", preserved.content, "image/jpeg")},
    )
    assert re_inspect_preserved.status_code == 200
    assert re_inspect_preserved.json()["has_exif"] is True
    assert re_inspect_preserved.json()["camera"]["make"] == "Apple"


def _animated_frames() -> list[Image.Image]:
    return [
        Image.new("RGB", (24, 18), color) for color in ((240, 20, 20), (20, 200, 20), (20, 20, 240))
    ]


def _animated_bytes(fmt: str) -> bytes:
    frames = _animated_frames()
    buf = io.BytesIO()
    frames[0].save(
        buf,
        fmt,
        save_all=True,
        append_images=frames[1:],
        duration=[100, 150, 200],
        loop=1,
        exif=_build_rich_exif(),
    )
    return buf.getvalue()


def test_scrub_animated_webp_preserves_all_frames_and_strips_metadata(client):
    raw = _animated_bytes("WEBP")
    with Image.open(io.BytesIO(raw)) as original:
        assert getattr(original, "n_frames", 1) == 3
        assert original.info.get("exif")

    response = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": ("anim.webp", raw, "image/webp")},
        data={"preserve_icc_profile": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers.get("x-metadata-stripped") == "true"

    with Image.open(io.BytesIO(response.content)) as cleaned:
        assert getattr(cleaned, "n_frames", 1) == 3
        assert not cleaned.info.get("exif")
        colors = []
        for idx in range(cleaned.n_frames):
            cleaned.seek(idx)
            colors.append(cleaned.convert("RGB").getpixel((0, 0)))
        # Frames keep their distinct colors (red, green, blue), not just frame 0 duplicated.
        assert colors[0][0] > 180 and colors[0][1] < 80
        assert colors[1][1] > 150 and colors[1][0] < 80
        assert colors[2][2] > 180 and colors[2][0] < 80


def test_compress_target_already_met_animated_webp_strips_metadata_without_losing_frames(client):
    raw = _animated_bytes("WEBP")
    assert len(raw) < 20 * 1024

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("anim.webp", raw, "image/webp")},
        data={"target_kb": "50", "strip_metadata": "true"},
    )
    assert response.status_code == 200, response.text
    assert response.headers.get("x-metadata-stripped") == "true"

    with Image.open(io.BytesIO(response.content)) as cleaned:
        assert getattr(cleaned, "n_frames", 1) == 3
        assert not cleaned.info.get("exif")


@pytest.mark.parametrize(
    ("fmt", "ext", "mime"), [("HEIF", ".heif", "image/heif"), ("AVIF", ".avif", "image/avif")]
)
def test_scrub_animated_heif_avif_selects_only_the_primary_frame(client, fmt, ext, mime):
    raw = _animated_bytes(fmt)
    with Image.open(io.BytesIO(raw)) as original:
        assert getattr(original, "n_frames", 1) == 3
        assert original.info.get("exif")

    response = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": (f"anim{ext}", raw, mime)},
        data={"preserve_icc_profile": "false"},
    )
    assert response.status_code == 200, response.text
    assert response.headers.get("x-metadata-stripped") == "true"

    with Image.open(io.BytesIO(response.content)) as cleaned:
        assert getattr(cleaned, "n_frames", 1) == 1
        assert cleaned.size == (24, 18)
        assert not cleaned.info.get("exif")
        pixel = cleaned.convert("RGB").getpixel((0, 0))
        # Primary frame 0 is red, not a later green/blue animation frame.
        assert pixel[0] > 180 and pixel[1] < 80


@pytest.mark.parametrize("target_format", ["webp", "gif"])
def test_convert_animated_webp_preserves_frames_and_strips_metadata(client, target_format):
    raw = _animated_bytes("WEBP")
    response = client.post(
        "/api/v1/image/convert",
        files={"file": ("anim.webp", raw, "image/webp")},
        data={"target_format": target_format, "strip_metadata": "true"},
    )
    assert response.status_code == 200, response.text
    assert response.headers.get("x-metadata-stripped") == "true"
    with Image.open(io.BytesIO(response.content)) as converted:
        assert getattr(converted, "n_frames", 1) == 3
        assert not converted.info.get("exif")


def test_compress_prefers_metadata_stripped_copy_notice_does_not_claim_original_returned(client):
    raw = _animated_bytes("WEBP")
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("anim.webp", raw, "image/webp")},
        data={"target_kb": "50", "strip_metadata": "true"},
    )
    assert response.status_code == 200, response.text
    notice = response.headers.get("x-job-notice", "").lower()
    assert "original" not in notice


def test_metadata_endpoints_reject_invalid_uploads(client):
    bad_ext = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    assert bad_ext.status_code == 400

    corrupt = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": ("broken.jpg", b"\xff\xd8not-a-real-jpeg", "image/jpeg")},
    )
    assert corrupt.status_code == 400


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _inject_png_chunks(
    png_bytes: bytes,
    *,
    before_idat: list[tuple[bytes, bytes]] | None = None,
    after_idat: list[tuple[bytes, bytes]] | None = None,
) -> bytes:
    """Insert custom PNG chunks before the first IDAT and/or right before IEND."""
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    out = bytearray(png_bytes[:8])
    pos = 8
    inserted_before = False
    while pos < len(png_bytes):
        length = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        ctype = png_bytes[pos + 4 : pos + 8]
        chunk_end = pos + 12 + length
        if ctype == b"IDAT" and not inserted_before and before_idat:
            for bt, bd in before_idat:
                out.extend(_png_chunk(bt, bd))
            inserted_before = True
        if ctype == b"IEND" and after_idat:
            for at, ad in after_idat:
                out.extend(_png_chunk(at, ad))
        out.extend(png_bytes[pos:chunk_end])
        pos = chunk_end
    return bytes(out)


def _minimal_png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), (40, 90, 140)).save(buf, "PNG")
    return buf.getvalue()


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP", "HEIC", "AVIF"])
def test_inspect_never_calls_image_load(tmp_path, fmt):
    """Metadata inspection must read only headers/chunks and never decode pixel buffers."""
    raw, filename, _mime = _make_image_with_metadata(
        fmt, include_icc=True, include_xmp_iptc=(fmt == "JPEG")
    )
    path = tmp_path / filename
    path.write_bytes(raw)

    with (
        patch.object(Image.Image, "load", side_effect=AssertionError("Image.load() called")),
        patch.object(
            ImageFile.ImageFile, "load", side_effect=AssertionError("ImageFile.load() called")
        ),
        patch.object(
            PngImagePlugin.PngImageFile,
            "load",
            side_effect=AssertionError("PngImageFile.load() called"),
        ),
    ):
        result = inspect_image_metadata_task(str(path))

    assert result.has_metadata is True
    assert result.has_exif is True
    assert result.has_gps is True
    assert result.camera["make"] == "Apple"
    assert result.has_icc_profile is True


def test_inspect_png_detects_pre_and_post_idat_text_xmp_and_trailing_exif_without_load(tmp_path):
    """PNG chunk scanner detects pre-IDAT and post-IDAT tEXt/zTXt/iTXt/XMP and trailing eXIf."""
    base_png = _minimal_png_bytes()
    exif_raw = _build_rich_exif()
    # PNG eXIf payload is raw TIFF bytes (without the 6-byte "Exif\x00\x00" prefix).
    tiff_payload = exif_raw[6:] if exif_raw.startswith(b"Exif\x00\x00") else exif_raw

    pre_chunks = [
        (b"tEXt", b"PreText\x00hello-pre"),
        (b"zTXt", b"PreZip\x00\x00" + zlib.compress(b"compressed-pre")),
        (b"iTXt", b"PreIntl\x00\x00\x00en\x00\x00utf8-pre-\xc3\xa9"),
    ]
    post_chunks = [
        (b"tEXt", b"PostText\x00hello-post"),
        (b"zTXt", b"PostZip\x00\x00" + zlib.compress(b"compressed-post")),
        (b"iTXt", b"PostIntlZip\x00\x01\x00en\x00\x00" + zlib.compress("utf8-post-✓".encode())),
        (b"iTXt", b"XML:com.adobe.xmp\x00\x00\x00\x00\x00<x:xmpmeta/>"),
        (b"eXIf", tiff_payload),
    ]
    png_bytes = _inject_png_chunks(base_png, before_idat=pre_chunks, after_idat=post_chunks)
    path = tmp_path / "chunks.png"
    path.write_bytes(png_bytes)

    with (
        patch.object(Image.Image, "load", side_effect=AssertionError("Image.load() called")),
        patch.object(
            PngImagePlugin.PngImageFile,
            "load",
            side_effect=AssertionError("PngImageFile.load() called"),
        ),
    ):
        # Verify image_has_metadata also works without loading pixels and preserves stream pos.
        with Image.open(io.BytesIO(png_bytes)) as opened:
            pos_before = opened.fp.tell()
            assert image_has_metadata(opened) is True
            assert opened.fp.tell() == pos_before

        result = inspect_image_metadata_task(str(path))

    assert result.has_metadata is True
    assert result.has_xmp is True
    assert result.has_exif is True
    assert result.has_gps is True
    assert result.camera["make"] == "Apple"
    assert set(result.png_text_keys) == {
        "PreText",
        "PreZip",
        "PreIntl",
        "PostText",
        "PostZip",
        "PostIntlZip",
    }
    tags_by_name = {t["tag"]: t["value"] for t in result.tags}
    assert tags_by_name["PNG:PreText"] == "hello-pre"
    assert tags_by_name["PNG:PreZip"] == "compressed-pre"
    assert tags_by_name["PNG:PreIntl"] == "utf8-pre-é"
    assert tags_by_name["PNG:PostText"] == "hello-post"
    assert tags_by_name["PNG:PostZip"] == "compressed-post"
    assert tags_by_name["PNG:PostIntlZip"] == "utf8-post-✓"


@pytest.mark.parametrize("chunk_kind", ["zTXt", "iTXt"])
def test_inspect_png_rejects_oversized_compressed_text_chunk(
    client, tmp_path, monkeypatch, chunk_kind
):
    """Oversized post-IDAT zTXt/iTXt payloads exceeding MAX_TEXT_CHUNK fail with HTTP 400."""
    monkeypatch.setattr(PngImagePlugin, "MAX_TEXT_CHUNK", 1024)
    big_compressed = zlib.compress(b"A" * 4096)
    if chunk_kind == "zTXt":
        chunk = (b"zTXt", b"Bomb\x00\x00" + big_compressed)
    else:
        chunk = (b"iTXt", b"Bomb\x00\x01\x00en\x00\x00" + big_compressed)

    png_bytes = _inject_png_chunks(_minimal_png_bytes(), after_idat=[chunk])

    res = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("bomb.png", png_bytes, "image/png")},
    )
    assert res.status_code == 400

    path = tmp_path / "bomb.png"
    path.write_bytes(png_bytes)
    with pytest.raises(InvalidRequest) as exc_info:
        inspect_image_metadata_task(str(path))
    assert exc_info.value.http_status == 400


@pytest.mark.parametrize(
    "chunks",
    [
        pytest.param(
            [
                (b"tEXt", b"Part1\x00" + b"x" * 300),
                (b"tEXt", b"Part2\x00" + b"y" * 300),
            ],
            id="tEXt",
        ),
        pytest.param(
            [
                (b"zTXt", b"Part1\x00\x00" + zlib.compress(b"x" * 300)),
                (b"zTXt", b"Part2\x00\x00" + zlib.compress(b"y" * 300)),
            ],
            id="zTXt",
        ),
        pytest.param(
            [
                (b"iTXt", b"Part1\x00\x00\x00en\x00\x00" + b"x" * 300),
                (b"iTXt", b"Part2\x00\x00\x00en\x00\x00" + b"y" * 300),
            ],
            id="iTXt-uncompressed",
        ),
        pytest.param(
            [
                (b"iTXt", b"Part1\x00\x01\x00en\x00\x00" + zlib.compress(b"x" * 300)),
                (b"iTXt", b"Part2\x00\x01\x00en\x00\x00" + zlib.compress(b"y" * 300)),
            ],
            id="iTXt-compressed",
        ),
        pytest.param(
            [
                (b"tEXt", b"Part1\x00" + b"x" * 200),
                (b"zTXt", b"Part2\x00\x00" + zlib.compress(b"y" * 200)),
                (b"iTXt", b"Part3\x00\x01\x00en\x00\x00" + zlib.compress(b"z" * 200)),
            ],
            id="mixed",
        ),
    ],
)
def test_inspect_png_rejects_text_chunks_exceeding_max_text_memory(client, monkeypatch, chunks):
    """Cumulative PNG text chunks exceeding MAX_TEXT_MEMORY fail with HTTP 400."""
    monkeypatch.setattr(PngImagePlugin, "MAX_TEXT_CHUNK", 4096)
    monkeypatch.setattr(PngImagePlugin, "MAX_TEXT_MEMORY", 512)
    png_bytes = _inject_png_chunks(_minimal_png_bytes(), after_idat=chunks)

    with pytest.raises(
        Image.DecompressionBombError,
        match=r"Too much memory used in PNG text chunks: 600>512",
    ):
        _scan_png_chunks(io.BytesIO(png_bytes))

    res = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("mem.png", png_bytes, "image/png")},
    )
    assert res.status_code == 400


def test_inspect_png_malformed_compressed_chunks_match_pillow_behavior(client, tmp_path):
    """Bad zTXt compression method returns 400; corrupt zlib streams fall back safely like Pillow."""
    bad_method_png = _inject_png_chunks(
        _minimal_png_bytes(),
        after_idat=[(b"zTXt", b"BadMethod\x00\x01" + zlib.compress(b"hello"))],
    )
    res_bad = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("bad_method.png", bad_method_png, "image/png")},
    )
    assert res_bad.status_code == 400

    # Corrupt zlib streams in zTXt (safe empty value) and iTXt (skipped) match Pillow behavior.
    corrupt_zlib_png = _inject_png_chunks(
        _minimal_png_bytes(),
        after_idat=[
            (b"zTXt", b"CorruptZ\x00\x00not-valid-zlib"),
            (b"iTXt", b"CorruptI\x00\x01\x00en\x00\x00not-valid-zlib"),
            (b"tEXt", b"ValidKey\x00still-ok"),
        ],
    )
    path = tmp_path / "corrupt_zlib.png"
    path.write_bytes(corrupt_zlib_png)
    result = inspect_image_metadata_task(str(path))
    assert "ValidKey" in result.png_text_keys
    assert "CorruptZ" in result.png_text_keys
    assert "CorruptI" not in result.png_text_keys

    # Truncated PNG chunk before IEND returns 400.
    truncated_png = _minimal_png_bytes()[:-16]
    trunc_path = tmp_path / "truncated.png"
    trunc_path.write_bytes(truncated_png)
    with pytest.raises(InvalidRequest) as exc_info:
        inspect_image_metadata_task(str(trunc_path))
    assert exc_info.value.http_status == 400


def test_inspect_and_has_metadata_missing_png_exif_never_load_pixels():
    png_bytes = _minimal_png_bytes()
    with tempfile.TemporaryDirectory() as tmp:
        path = pathlib.Path(tmp) / "plain.png"
        path.write_bytes(png_bytes)
        with (
            patch.object(Image.Image, "load", side_effect=AssertionError("Image.load() called")),
            patch.object(
                PngImagePlugin.PngImageFile,
                "load",
                side_effect=AssertionError("PngImageFile.load() called"),
            ),
        ):
            result = inspect_image_metadata_task(str(path))
            with Image.open(io.BytesIO(png_bytes)) as opened:
                pos_before = opened.fp.tell()
                assert image_has_metadata(opened) is False
                assert opened.fp.tell() == pos_before
    assert result.has_metadata is False
    assert result.has_exif is False


def test_inspect_png_legacy_raw_profile_exif_without_load():
    base_png = _minimal_png_bytes()
    exif_raw = _build_rich_exif()
    tiff_payload = exif_raw[6:] if exif_raw.startswith(b"Exif\x00\x00") else exif_raw
    profile = f"\nexif\n{len(tiff_payload)}\n{tiff_payload.hex()}"
    png_bytes = _inject_png_chunks(
        base_png,
        before_idat=[(b"tEXt", b"Raw profile type exif\x00" + profile.encode("ascii"))],
    )
    with tempfile.TemporaryDirectory() as tmp:
        path = pathlib.Path(tmp) / "raw-profile.png"
        path.write_bytes(png_bytes)
        with (
            patch.object(Image.Image, "load", side_effect=AssertionError("Image.load() called")),
            patch.object(
                PngImagePlugin.PngImageFile,
                "load",
                side_effect=AssertionError("PngImageFile.load() called"),
            ),
        ):
            result = inspect_image_metadata_task(str(path))
    assert result.has_exif is True
    assert result.has_gps is True
    assert result.camera["make"] == "Apple"


def test_inspect_header_only_accepts_truncated_pixel_payload(client):
    raw, _, _ = _make_image_with_metadata("JPEG", include_icc=False, include_xmp_iptc=False)
    truncated = raw[:-512] + b"\xff\xd9"
    # The file opens from headers but its pixel payload cannot be decoded.
    with tempfile.TemporaryDirectory() as tmp:
        path = pathlib.Path(tmp) / "truncated.jpg"
        path.write_bytes(truncated)
        with Image.open(path) as img:
            with pytest.raises(OSError):
                img.load()

    inspect_res = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": ("truncated.jpg", truncated, "image/jpeg")},
    )
    assert inspect_res.status_code == 200

    scrub_res = client.post(
        "/api/v1/image/metadata/scrub",
        files={"file": ("truncated.jpg", truncated, "image/jpeg")},
    )
    assert scrub_res.status_code == 400


def test_clean_image_info_strips_in_place_without_copy():
    """clean_image_info removes all metadata info keys in place without calling Image.copy()."""
    img = Image.new("RGBA", (32, 32), (10, 20, 30, 255))
    for key in _METADATA_INFO_KEYS:
        img.info[key] = b"dummy"
    img.info["dpi"] = (72, 72)

    with patch.object(Image.Image, "copy", side_effect=AssertionError("Image.copy() called")):
        cleaned = clean_image_info(img)

    assert cleaned is img
    for key in _METADATA_INFO_KEYS:
        assert key not in cleaned.info
    assert cleaned.info.get("dpi") == (72, 72)


@pytest.mark.parametrize(
    ("fmt", "ext", "mime"),
    [
        ("JPEG", ".jpg", "image/jpeg"),
        ("PNG", ".png", "image/png"),
        ("WEBP", ".webp", "image/webp"),
        ("HEIC", ".heic", "image/heic"),
        ("AVIF", ".avif", "image/avif"),
    ],
)
def test_save_clean_image_never_calls_image_copy(client, tmp_path, fmt, ext, mime):
    """_save_clean_image strips metadata in place without Image.copy() and leaks zero metadata."""
    from app.tasks.image_metadata import _save_clean_image

    raw, filename, _ = _make_image_with_metadata(
        fmt, include_icc=True, include_xmp_iptc=(fmt == "JPEG")
    )
    out_path = tmp_path / f"clean{ext}"

    with Image.open(io.BytesIO(raw)) as img:
        icc_profile = (img.info or {}).get("icc_profile")
        img.load()
        with patch.object(Image.Image, "copy", side_effect=AssertionError("Image.copy() called")):
            _save_clean_image(img, str(out_path), ext, icc_profile=icc_profile)

    re_inspect = client.post(
        "/api/v1/image/metadata/inspect",
        files={"file": (filename, out_path.read_bytes(), mime)},
    )
    assert re_inspect.status_code == 200
    clean = re_inspect.json()
    assert clean["has_metadata"] is False
    assert clean["has_icc_profile"] is True
