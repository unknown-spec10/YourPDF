"""Image metadata inspection and scrubbing tasks (Pillow + pillow-heif, no external binaries)."""

from __future__ import annotations

import io
import logging
import os
import uuid
from dataclasses import dataclass, field
from typing import Any, ClassVar

from PIL import ExifTags, Image, ImageCms, ImageOps, IptcImagePlugin

from app.errors import DomainError, InvalidRequest
from app.image_formats import register_image_formats
from app.tasks.artifacts import ArtifactResultMixin
from app.tasks.common import (
    FileArtifact,
    cleanup_paths,
    output_filename as output_name,
    resolve_path,
)

logger = logging.getLogger(__name__)
register_image_formats()

_HEIF_AVIF_EXTS = frozenset({".heic", ".heif", ".avif"})
_ALPHA_MODES = frozenset({"RGBA", "LA", "PA"})
_METADATA_INFO_KEYS = frozenset(
    {
        "exif",
        "xmp",
        "XML:com.adobe.xmp",
        "iptc",
        "photoshop",
        "comment",
        "icc_profile",
        "metadata",
    }
)
_SUPPORTED_METADATA_EXTS = frozenset({".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".avif"})
_ORIENTATION_TAG = 274  # 0x0112
_EXIF_IFD_TAG = ExifTags.IFD.Exif
_GPS_IFD_TAG = ExifTags.IFD.GPSInfo
_XMP_APP1_PREFIX = b"http://ns.adobe.com/xap/1.0/\x00"
_PHOTOSHOP_APP13_PREFIX = b"Photoshop 3.0\x00"
_MAX_TAG_VALUE_LEN = 240

_DECODE_ERROR_TYPES = (
    Image.UnidentifiedImageError,
    Image.DecompressionBombError,
    OSError,
    SyntaxError,
    EOFError,
)


def _has_alpha(img: Image.Image) -> bool:
    return img.mode in _ALPHA_MODES or (img.mode == "P" and "transparency" in img.info)


def _select_primary_frame(img: Image.Image, ext: str) -> None:
    if ext in _HEIF_AVIF_EXTS and getattr(img, "n_frames", 1) > 1:
        img.seek(0)


def _apply_exif_orientation(img: Image.Image, *, ext: str = "") -> Image.Image:
    if ext not in _HEIF_AVIF_EXTS and getattr(img, "is_animated", False):
        return img
    return ImageOps.exif_transpose(img)


def _to_float(value: Any) -> float | None:
    """Convert an EXIF rational, tuple ``(num, den)``, int, or float to ``float``."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, tuple) and len(value) == 2:
        num, den = value
        try:
            den_f = float(den)
            if den_f == 0:
                return None
            return float(num) / den_f
        except (TypeError, ValueError, ZeroDivisionError):
            return None
    try:
        return float(value)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _clean_text(value: Any) -> str:
    """Normalize an EXIF/text value into a clean printable string."""
    if value is None:
        return ""
    if isinstance(value, bytes):
        text = value.decode("utf-8", errors="replace")
    else:
        text = str(value)
    text = text.replace("\x00", "").strip()
    if len(text) > _MAX_TAG_VALUE_LEN:
        text = text[: _MAX_TAG_VALUE_LEN - 1].rstrip() + "…"
    return text


def _dms_to_decimal_and_display(
    dms: Any, ref: Any, *, positive_refs: tuple[str, ...], negative_refs: tuple[str, ...]
) -> tuple[float | None, str]:
    """Convert EXIF GPS DMS triplet + ref to ``(decimal_degrees, formatted_dms)``."""
    if not isinstance(dms, (list, tuple)) or len(dms) != 3:
        return None, ""
    deg = _to_float(dms[0])
    minutes = _to_float(dms[1])
    seconds = _to_float(dms[2])
    if deg is None or minutes is None or seconds is None:
        return None, ""

    ref_str = _clean_text(ref).upper()[:1]
    decimal = abs(deg) + abs(minutes) / 60.0 + abs(seconds) / 3600.0
    if ref_str in negative_refs:
        decimal = -decimal
    elif ref_str not in positive_refs and deg < 0:
        decimal = -decimal
        ref_str = negative_refs[0]
    elif not ref_str:
        ref_str = positive_refs[0]

    display = f"{int(abs(deg))}° {int(abs(minutes))}' {abs(seconds):.2f}\" {ref_str}"
    return round(decimal, 6), display


def _format_focal_length(value: Any) -> str:
    fl = _to_float(value)
    if fl is None or fl <= 0:
        return ""
    if abs(fl - round(fl)) < 0.05:
        return f"{int(round(fl))}mm"
    return f"{fl:.1f}mm"


def _format_aperture(value: Any) -> str:
    fnum = _to_float(value)
    if fnum is None or fnum <= 0:
        return ""
    return f"f/{fnum:.2f}".rstrip("0").rstrip(".")


def _format_exposure_time(value: Any) -> str:
    sec = _to_float(value)
    if sec is None or sec <= 0:
        return ""
    if sec < 1.0:
        denom = round(1.0 / sec)
        if denom > 0:
            return f"1/{denom} s"
    return f"{sec:.2f}".rstrip("0").rstrip(".") + " s"


def _detect_xmp(img: Image.Image) -> bool:
    info = img.info or {}
    if info.get("xmp") or info.get("XML:com.adobe.xmp"):
        return True
    # pillow-heif stores non-EXIF metadata items as a list of dicts with "type" and "data".
    for item in info.get("metadata") or []:
        if isinstance(item, dict) and str(item.get("type", "")).lower() == "mime":
            data = item.get("data") or b""
            if b"xpacket" in data or b"xmpmeta" in data:
                return True
    for marker, payload in getattr(img, "applist", []) or []:
        if marker == "APP1" and isinstance(payload, (bytes, bytearray)):
            if payload.startswith(_XMP_APP1_PREFIX) or b"<x:xmpmeta" in payload:
                return True
    png_text = getattr(img, "text", None)
    if isinstance(png_text, dict) and "XML:com.adobe.xmp" in png_text:
        return True
    return False


def _detect_iptc(img: Image.Image) -> bool:
    info = img.info or {}
    if info.get("iptc") or info.get("photoshop"):
        return True
    try:
        iptc = IptcImagePlugin.getiptcinfo(img)
        if iptc:
            return True
    except Exception:
        pass
    for marker, payload in getattr(img, "applist", []) or []:
        if marker == "APP13" and isinstance(payload, (bytes, bytearray)):
            if payload.startswith(_PHOTOSHOP_APP13_PREFIX):
                return True
    return False


def _extract_png_text(img: Image.Image) -> dict[str, str]:
    png_text = getattr(img, "text", None)
    if not isinstance(png_text, dict):
        return {}
    result: dict[str, str] = {}
    for key, val in png_text.items():
        if key == "XML:com.adobe.xmp":
            continue
        cleaned_key = _clean_text(key)
        if cleaned_key:
            result[cleaned_key] = _clean_text(val)
    return result


def _extract_comment(img: Image.Image) -> str:
    raw = (img.info or {}).get("comment")
    if not raw:
        return ""
    return _clean_text(raw)


def _extract_icc_profile_name(icc_bytes: bytes | None) -> str:
    if not icc_bytes:
        return ""
    try:
        profile = ImageCms.ImageCmsProfile(io.BytesIO(icc_bytes))
        desc = ImageCms.getProfileDescription(profile)
        return _clean_text(desc)
    except Exception:
        return ""


def image_has_metadata(img: Image.Image) -> bool:
    """Return True if ``img`` carries EXIF, GPS, XMP, IPTC, PNG text, or comment metadata."""
    try:
        exif = img.getexif()
        if len(exif) > 0:
            return True
        if exif.get_ifd(_EXIF_IFD_TAG) or exif.get_ifd(_GPS_IFD_TAG):
            return True
    except Exception:
        if (img.info or {}).get("exif"):
            return True
    if _detect_xmp(img) or _detect_iptc(img):
        return True
    if _extract_png_text(img) or _extract_comment(img):
        return True
    return False


def _strip_metadata_info_in_place(img: Image.Image) -> None:
    """Remove metadata entries from ``img.info`` without copying image frames."""
    for key in list(img.info.keys()):
        if key in _METADATA_INFO_KEYS:
            img.info.pop(key, None)


def clean_image_info(img: Image.Image) -> Image.Image:
    """Return a shallow pixel copy with all metadata entries removed from ``img.info``."""
    cleaned = img.copy()
    _strip_metadata_info_in_place(cleaned)
    return cleaned


def extract_preserved_exif_bytes(img: Image.Image) -> bytes | None:
    """Extract EXIF bytes with Orientation reset to 1 (for post-transpose preservation)."""
    try:
        exif = img.getexif()
        if not exif and not exif.get_ifd(_EXIF_IFD_TAG) and not exif.get_ifd(_GPS_IFD_TAG):
            return None
        if _ORIENTATION_TAG in exif:
            exif[_ORIENTATION_TAG] = 1
        data = exif.tobytes()
        return data if data else None
    except Exception:
        return None


@dataclass(frozen=True)
class ImageMetadataInspectResult:
    format: str
    width: int
    height: int
    file_size: int
    has_metadata: bool
    has_exif: bool
    has_gps: bool
    gps: dict[str, Any] | None
    camera: dict[str, str]
    timestamps: dict[str, str]
    software: str
    artist: str
    copyright: str
    orientation: int | None
    has_xmp: bool
    has_iptc: bool
    png_text_keys: list[str]
    has_comment: bool
    has_icc_profile: bool
    icc_profile_name: str
    tags: list[dict[str, str]]

    def to_dict(self) -> dict[str, Any]:
        return {
            "format": self.format,
            "width": self.width,
            "height": self.height,
            "file_size": self.file_size,
            "has_metadata": self.has_metadata,
            "has_exif": self.has_exif,
            "has_gps": self.has_gps,
            "gps": self.gps,
            "camera": self.camera,
            "timestamps": self.timestamps,
            "software": self.software,
            "artist": self.artist,
            "copyright": self.copyright,
            "orientation": self.orientation,
            "has_xmp": self.has_xmp,
            "has_iptc": self.has_iptc,
            "png_text_keys": self.png_text_keys,
            "has_comment": self.has_comment,
            "has_icc_profile": self.has_icc_profile,
            "icc_profile_name": self.icc_profile_name,
            "tags": self.tags,
        }


@dataclass(frozen=True)
class ImageMetadataScrubResult(ArtifactResultMixin):
    """Scrubbed image artifact plus metadata-stripping flags."""

    _require_payload: ClassVar[bool] = True

    artifact: FileArtifact | None = None
    download_name: str = ""
    metadata_stripped: bool = True
    icc_preserved: bool = False
    _data: bytes | None = field(default=None, repr=False)


def _display_format_label(img: Image.Image, ext: str) -> str:
    ext_lower = ext.lower()
    if ext_lower == ".heic":
        return "HEIC"
    if ext_lower == ".heif":
        return "HEIF"
    if ext_lower == ".avif":
        return "AVIF"
    if img.format:
        return img.format.upper()
    return ext_lower.lstrip(".").upper() or "IMAGE"


def inspect_image_metadata_task(file_path: str) -> ImageMetadataInspectResult:
    """Inspect EXIF, GPS, camera, software, XMP, IPTC, PNG text, and ICC metadata."""
    resolved = resolve_path(file_path)
    if not os.path.exists(resolved):
        raise FileNotFoundError(f"Input file not found: {resolved}")

    ext = os.path.splitext(resolved)[1].lower()
    file_size = os.path.getsize(resolved)

    try:
        with Image.open(resolved) as img:
            _select_primary_frame(img, ext)
            img.load()

            fmt_label = _display_format_label(img, ext)
            width, height = img.size

            exif = img.getexif()
            exif_ifd = exif.get_ifd(_EXIF_IFD_TAG) or {}
            gps_ifd = exif.get_ifd(_GPS_IFD_TAG) or {}

            raw_orientation = exif.get(_ORIENTATION_TAG)
            orientation = int(raw_orientation) if isinstance(raw_orientation, int) else None
            if orientation in (5, 6, 7, 8):
                width, height = height, width

            # GPS extraction
            gps_named: dict[str, Any] = {
                ExifTags.GPSTAGS.get(k, str(k)): v for k, v in gps_ifd.items()
            }
            lat_dec, lat_disp = _dms_to_decimal_and_display(
                gps_named.get("GPSLatitude"),
                gps_named.get("GPSLatitudeRef"),
                positive_refs=("N",),
                negative_refs=("S",),
            )
            lon_dec, lon_disp = _dms_to_decimal_and_display(
                gps_named.get("GPSLongitude"),
                gps_named.get("GPSLongitudeRef"),
                positive_refs=("E",),
                negative_refs=("W",),
            )
            alt_val = _to_float(gps_named.get("GPSAltitude"))
            if alt_val is not None:
                alt_ref = gps_named.get("GPSAltitudeRef")
                if alt_ref in (1, b"\x01"):
                    alt_val = -abs(alt_val)
                alt_val = round(alt_val, 2)

            has_gps = bool(gps_ifd) or (lat_dec is not None and lon_dec is not None)
            gps_payload: dict[str, Any] | None = None
            if has_gps:
                gps_payload = {
                    "latitude": lat_dec,
                    "longitude": lon_dec,
                    "altitude": alt_val,
                    "latitude_display": lat_disp,
                    "longitude_display": lon_disp,
                }

            # Base & Exif sub-IFD fields
            base_named = {ExifTags.TAGS.get(k, str(k)): v for k, v in exif.items()}
            sub_named = {ExifTags.TAGS.get(k, str(k)): v for k, v in exif_ifd.items()}

            make = _clean_text(base_named.get("Make"))
            model = _clean_text(base_named.get("Model"))
            lens = _clean_text(sub_named.get("LensModel") or sub_named.get("LensMake"))
            focal_length = _format_focal_length(
                sub_named.get("FocalLengthIn35mmFilm") or sub_named.get("FocalLength")
            )
            aperture = _format_aperture(sub_named.get("FNumber"))
            exposure_time = _format_exposure_time(sub_named.get("ExposureTime"))
            iso_raw = sub_named.get("ISOSpeedRatings") or sub_named.get("PhotographicSensitivity")
            if isinstance(iso_raw, (list, tuple)) and iso_raw:
                iso_raw = iso_raw[0]
            iso = _clean_text(iso_raw)

            date_time_original = _clean_text(sub_named.get("DateTimeOriginal"))
            date_time_digitized = _clean_text(sub_named.get("DateTimeDigitized"))
            date_time = _clean_text(base_named.get("DateTime"))
            software = _clean_text(base_named.get("Software"))
            artist = _clean_text(base_named.get("Artist"))
            copyright_text = _clean_text(base_named.get("Copyright"))

            has_xmp = _detect_xmp(img)
            has_iptc = _detect_iptc(img)
            png_text = _extract_png_text(img)
            comment = _extract_comment(img)

            icc_bytes = (img.info or {}).get("icc_profile")
            has_icc_profile = bool(icc_bytes)
            icc_profile_name = _extract_icc_profile_name(icc_bytes)

            has_exif = bool(exif) or bool(exif_ifd) or bool(gps_ifd)
            has_metadata = bool(has_exif or has_gps or has_xmp or has_iptc or png_text or comment)

            # Build ordered detected tags list for the audit table
            tags: list[dict[str, str]] = []
            seen_tags: set[str] = set()

            def _add_tag(name: str, value: str, category: str) -> None:
                if not value or name in seen_tags:
                    return
                seen_tags.add(name)
                tags.append({"tag": name, "value": value, "category": category})

            if lat_disp:
                _add_tag("GPSLatitude", lat_disp, "gps")
            if lon_disp:
                _add_tag("GPSLongitude", lon_disp, "gps")
            if alt_val is not None:
                _add_tag("GPSAltitude", f"{alt_val} m", "gps")

            _add_tag("Make", make, "camera")
            _add_tag("Model", model, "camera")
            _add_tag("LensModel", lens, "camera")
            _add_tag("FocalLength", focal_length, "camera")
            _add_tag("FNumber", aperture, "camera")
            _add_tag("ExposureTime", exposure_time, "camera")
            _add_tag("ISOSpeedRatings", iso, "camera")

            _add_tag("DateTimeOriginal", date_time_original, "timestamps")
            _add_tag("DateTimeDigitized", date_time_digitized, "timestamps")
            _add_tag("DateTime", date_time, "timestamps")

            _add_tag("Software", software, "software")
            _add_tag("Artist", artist, "software")
            _add_tag("Copyright", copyright_text, "software")
            if orientation is not None and orientation != 1:
                _add_tag("Orientation", str(orientation), "camera")

            # Any additional non-binary base/sub EXIF tags not yet listed
            skip_extra = {
                "ExifOffset",
                "GPSInfo",
                "MakerNote",
                "UserComment",
                "PrintImageMatching",
                "Orientation",
                "Make",
                "Model",
                "LensModel",
                "LensMake",
                "FocalLength",
                "FocalLengthIn35mmFilm",
                "FNumber",
                "ExposureTime",
                "ISOSpeedRatings",
                "PhotographicSensitivity",
                "DateTimeOriginal",
                "DateTimeDigitized",
                "DateTime",
                "Software",
                "Artist",
                "Copyright",
            }
            for tag_name, raw_val in list(base_named.items()) + list(sub_named.items()):
                if tag_name in skip_extra or tag_name in seen_tags:
                    continue
                if isinstance(raw_val, (bytes, bytearray)) and len(raw_val) > 64:
                    continue
                cleaned = _clean_text(raw_val)
                if cleaned:
                    _add_tag(str(tag_name), cleaned, "exif")

            if has_xmp:
                _add_tag("XMP", "Embedded XMP packet", "hidden")
            if has_iptc:
                _add_tag("IPTC", "Embedded IPTC block", "hidden")
            for png_key, png_val in png_text.items():
                _add_tag(f"PNG:{png_key}", png_val or "(present)", "hidden")
            if comment:
                _add_tag("Comment", comment, "hidden")

            return ImageMetadataInspectResult(
                format=fmt_label,
                width=width,
                height=height,
                file_size=file_size,
                has_metadata=has_metadata,
                has_exif=has_exif,
                has_gps=has_gps,
                gps=gps_payload,
                camera={
                    "make": make,
                    "model": model,
                    "lens": lens,
                    "focal_length": focal_length,
                    "aperture": aperture,
                    "exposure_time": exposure_time,
                    "iso": iso,
                },
                timestamps={
                    "date_time_original": date_time_original,
                    "date_time_digitized": date_time_digitized,
                    "date_time": date_time,
                },
                software=software,
                artist=artist,
                copyright=copyright_text,
                orientation=orientation,
                has_xmp=has_xmp,
                has_iptc=has_iptc,
                png_text_keys=list(png_text.keys()),
                has_comment=bool(comment),
                has_icc_profile=has_icc_profile,
                icc_profile_name=icc_profile_name,
                tags=tags,
            )
    except DomainError:
        raise
    except _DECODE_ERROR_TYPES as exc:
        raise InvalidRequest(
            status_code=400,
            detail="This image could not be read. It may be corrupt or truncated.",
        ) from exc
    finally:
        cleanup_paths(resolved)


def _save_clean_image(
    img: Image.Image,
    output_path: str,
    ext: str,
    *,
    icc_profile: bytes | None = None,
) -> None:
    """Save ``img`` to ``output_path`` with all metadata stripped and optional ICC retention."""
    ext_lower = ext.lower()

    if (
        ext_lower == ".webp"
        and getattr(img, "is_animated", False)
        and getattr(img, "n_frames", 1) > 1
    ):
        # Animated WebP must save every frame: stripping metadata in place avoids copying only
        # the current frame and silently dropping the animation.
        _strip_metadata_info_in_place(img)
        img.seek(0)
        kwargs: dict[str, Any] = {"quality": 95, "optimize": True, "save_all": True}
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        img.save(output_path, "WEBP", **kwargs)
        return

    if ext_lower in (".heic", ".heif", ".avif") and getattr(img, "n_frames", 1) > 1:
        img.seek(0)
    cleaned = clean_image_info(img)

    if ext_lower in (".jpg", ".jpeg"):
        out = cleaned if cleaned.mode in ("RGB", "L", "CMYK") else cleaned.convert("RGB")
        kwargs = {"quality": 95, "subsampling": 0, "optimize": True}
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        out.save(output_path, "JPEG", **kwargs)
    elif ext_lower == ".png":
        kwargs = {"optimize": True}
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        cleaned.save(output_path, "PNG", **kwargs)
    elif ext_lower == ".webp":
        kwargs = {"quality": 95, "optimize": True}
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        cleaned.save(output_path, "WEBP", **kwargs)
    elif ext_lower in (".heic", ".heif"):
        out = cleaned
        if out.mode not in ("RGB", "RGBA", "L"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        kwargs = {"quality": 95, "exif": None, "xmp": None}
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        out.save(output_path, "HEIF", **kwargs)
    elif ext_lower == ".avif":
        out = cleaned
        if out.mode not in ("RGB", "RGBA"):
            out = out.convert("RGBA" if _has_alpha(out) else "RGB")
        kwargs = {"quality": 95}
        if icc_profile:
            kwargs["icc_profile"] = icc_profile
        out.save(output_path, "AVIF", **kwargs)
    else:
        raise ValueError(f"Unsupported image format: {ext}")


def scrub_image_metadata_task(
    file_path: str,
    *,
    preserve_icc_profile: bool = True,
    original_filename: str | None = None,
) -> ImageMetadataScrubResult:
    """Bake EXIF orientation, strip all metadata segments, and optionally retain ICC profile."""
    resolved = resolve_path(file_path)
    if not os.path.exists(resolved):
        raise FileNotFoundError(f"Input file not found: {resolved}")

    ext = os.path.splitext(resolved)[1].lower()
    if ext not in _SUPPORTED_METADATA_EXTS:
        raise InvalidRequest(
            "Only JPG, JPEG, PNG, WEBP, HEIC, HEIF, and AVIF image files are supported."
        )

    download_name = output_name("scrubbed", original_filename, extension=ext)
    output_path = os.path.join(os.path.dirname(resolved), f"scrubbed_{uuid.uuid4()}{ext}")

    keep_output = False
    try:
        with Image.open(resolved) as img:
            _select_primary_frame(img, ext)
            icc_profile = (img.info or {}).get("icc_profile") if preserve_icc_profile else None
            img = _apply_exif_orientation(img, ext=ext)
            img.load()
            _save_clean_image(img, output_path, ext, icc_profile=icc_profile)

        keep_output = True
        return ImageMetadataScrubResult(
            artifact=FileArtifact(
                path=output_path,
                download_name=download_name,
                cleanup_paths=(output_path,),
            ),
            download_name=download_name,
            metadata_stripped=True,
            icc_preserved=bool(icc_profile),
        )
    except DomainError:
        raise
    except _DECODE_ERROR_TYPES as exc:
        raise InvalidRequest(
            status_code=400,
            detail="This image could not be read. It may be corrupt or truncated.",
        ) from exc
    finally:
        cleanup_paths(resolved)
        if not keep_output:
            cleanup_paths(output_path)
