"""Tests for POST /api/v1/image/watermark and watermark_image_task."""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from PIL import Image, ImageChops

from app.storage import tmp_root


def _make_image_bytes(
    width: int = 300,
    height: int = 200,
    color: tuple[int, ...] = (20, 40, 80),
    fmt: str = "PNG",
    mode: str = "RGB",
) -> bytes:
    buf = io.BytesIO()
    Image.new(mode, (width, height), color).save(buf, format=fmt)
    return buf.getvalue()


def _pixel_diff_count(a: Image.Image, b: Image.Image) -> int:
    ra = a.convert("RGB")
    rb = b.convert("RGB")
    assert ra.size == rb.size
    diff = ImageChops.difference(ra, rb).convert("L")
    return sum(1 for v in diff.tobytes() if v > 0)


def test_watermark_image_requires_text_or_logo(client):
    base = _make_image_bytes()
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"opacity": "0.4"},
    )
    assert resp.status_code == 400
    assert "text" in resp.json()["detail"].lower() or "image" in resp.json()["detail"].lower()

    resp_blank = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"text": "   "},
    )
    assert resp_blank.status_code == 400


def test_watermark_image_rejects_text_over_200_chars(client):
    base = _make_image_bytes()
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"text": "x" * 201},
    )
    assert resp.status_code == 400
    assert "200" in resp.json()["detail"]


def test_watermark_image_long_text_at_max_font_stays_bounded(client):
    # Regression: the text stamp was allocated at full font size before being shrunk to fit,
    # so a long string at font_size=200 on a large image attempted a multi-hundred-MB (or GB)
    # allocation on the in-process light lane. The font is now shrunk until the stamp fits a
    # pixel budget, so this completes as a normal 200 with the canvas size preserved.
    base = _make_image_bytes(width=2000, height=1000)
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={"text": "CONFIDENTIAL " * 15, "font_size": "200", "opacity": "0.5"},
    )
    assert resp.status_code == 200
    with Image.open(io.BytesIO(resp.content)) as out:
        assert out.size == (2000, 1000)


@pytest.mark.parametrize(
    "position",
    [
        "top-left",
        "top-center",
        "top-right",
        "middle-left",
        "center",
        "middle-right",
        "bottom-left",
        "bottom-center",
        "bottom-right",
    ],
)
def test_watermark_image_text_all_nine_positions_and_rotation(client, position):
    base = _make_image_bytes(400, 300, (15, 25, 35))
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={
            "text": "PROOF",
            "color": "white",
            "opacity": "0.8",
            "rotation": "-45",
            "font_size": "48",
            "position": position,
            "tile": "false",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content))
    orig = Image.open(io.BytesIO(base))
    assert out.size == orig.size
    assert _pixel_diff_count(orig, out) > 20


def test_watermark_image_text_mosaic_tile_and_legacy_position_tile(client):
    base = _make_image_bytes(420, 300, (10, 10, 10))
    # Modern tile=true
    resp_tile = client.post(
        "/api/v1/image/watermark",
        files={"file": ("proof.png", base, "image/png")},
        data={
            "text": "COPY",
            "color": "white",
            "opacity": "0.6",
            "rotation": "-45",
            "font_size": "48",
            "position": "bottom-right",
            "tile": "true",
        },
    )
    assert resp_tile.status_code == 200, resp_tile.text

    # Legacy client: position="tile" without rotation, font_size, or tile fields
    resp_legacy = client.post(
        "/api/v1/image/watermark",
        files={"file": ("proof.png", base, "image/png")},
        data={"text": "LEGACY", "position": "tile"},
    )
    assert resp_legacy.status_code == 200, resp_legacy.text
    orig = Image.open(io.BytesIO(base))
    out = Image.open(io.BytesIO(resp_legacy.content))
    assert out.size == orig.size
    assert _pixel_diff_count(orig, out) > 50


def test_watermark_image_logo_upload_formats_and_placement(client):
    base = _make_image_bytes(400, 300, (20, 20, 20))
    for ext, fmt, mime in [
        ("png", "PNG", "image/png"),
        ("jpg", "JPEG", "image/jpeg"),
        ("webp", "WEBP", "image/webp"),
    ]:
        logo = _make_image_bytes(80, 40, (255, 120, 40), fmt=fmt)
        resp = client.post(
            "/api/v1/image/watermark",
            files={
                "file": ("product.png", base, "image/png"),
                "image": (f"logo.{ext}", logo, mime),
            },
            data={
                "opacity": "0.5",
                "rotation": "-15",
                "image_scale": "0.25",
                "position": "bottom-right",
                "tile": "false",
            },
        )
        assert resp.status_code == 200, resp.text
        out = Image.open(io.BytesIO(resp.content)).convert("RGB")
        # Bottom-right quadrant should be modified while top-left corner stays untouched
        assert out.getpixel((5, 5)) == (20, 20, 20)
        br_crop = out.crop((200, 150, 400, 300))
        orig_br = Image.open(io.BytesIO(base)).convert("RGB").crop((200, 150, 400, 300))
        assert _pixel_diff_count(orig_br, br_crop) > 50


def test_watermark_image_logo_takes_precedence_over_text(client):
    base = _make_image_bytes(300, 300, (0, 0, 0))
    red_logo = _make_image_bytes(60, 60, (255, 0, 0))
    resp = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("logo.png", red_logo, "image/png"),
        },
        data={
            "text": "SHOULD NOT RENDER",
            "color": "blue",
            "opacity": "1.0",
            "image_scale": "0.25",
            "position": "center",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content)).convert("RGB")
    r, g, b = out.getpixel((150, 150))
    assert r > 200 and b < 30


def test_watermark_image_logo_mosaic_tile_and_cleanup(client):
    base = _make_image_bytes(360, 360, (0, 0, 0))
    logo = _make_image_bytes(60, 60, (0, 220, 80))
    before_files = set(Path(tmp_root()).rglob("*"))

    resp = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.jpg", base, "image/jpeg"),
            "image": ("mark.png", logo, "image/png"),
        },
        data={
            "opacity": "0.8",
            "rotation": "30",
            "image_scale": "0.2",
            "tile": "true",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content)).convert("RGB")
    # Center of top-left and bottom-right 3x3 cells should both have green logo pixels
    assert out.getpixel((60, 60))[1] > 100
    assert out.getpixel((300, 300))[1] > 100

    # Both uploaded temp files and streamed output should be cleaned up
    after_files = set(Path(tmp_root()).rglob("*"))
    leaked = [p for p in (after_files - before_files) if p.is_file() and p.name != "yourpdf.log"]
    assert not leaked, f"Leaked temp files: {leaked}"


def test_watermark_image_rejects_bad_logo_and_out_of_range_params(client):
    base = _make_image_bytes(200, 200)

    # Unsupported logo extension
    resp_ext = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("logo.svg", b"<svg width='10' height='10'></svg>", "image/svg+xml"),
        },
    )
    assert resp_ext.status_code == 400

    # Corrupt logo bytes
    resp_corrupt = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("logo.png", b"not-a-valid-png", "image/png"),
        },
    )
    assert resp_corrupt.status_code == 400

    # Oversized logo (> 5 MB)
    oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (5 * 1024 * 1024 + 128))
    resp_large = client.post(
        "/api/v1/image/watermark",
        files={
            "file": ("photo.png", base, "image/png"),
            "image": ("huge.png", oversized, "image/png"),
        },
    )
    assert resp_large.status_code == 413

    # Out-of-range parameters -> 400
    for bad_data in [
        {"text": "OK", "opacity": "1.5"},
        {"text": "OK", "opacity": "-0.1"},
        {"text": "OK", "rotation": "361"},
        {"text": "OK", "rotation": "-361"},
        {"text": "OK", "font_size": "11"},
        {"text": "OK", "font_size": "201"},
        {"text": "OK", "image_scale": "0.01"},
        {"text": "OK", "image_scale": "1.5"},
        {"text": "OK", "position": "diagonal"},
        {"text": "OK", "color": "#12345"},
        {"text": "OK", "color": "#GGGGGG"},
        {"text": "OK", "color": "purple"},
        {"text": "OK", "font_name": "ComicSans"},
        {"text": "OK", "font_name": "Times"},
    ]:
        resp = client.post(
            "/api/v1/image/watermark",
            files={"file": ("photo.png", base, "image/png")},
            data=bad_data,
        )
        assert resp.status_code == 400, f"Expected 400 for {bad_data}, got {resp.status_code}"


@pytest.mark.parametrize(
    ("color", "expected_rgb"),
    [
        ("#1E3A8A", (30, 58, 138)),
        ("#0f0", (0, 255, 0)),
        ("red", (255, 0, 0)),
    ],
)
def test_watermark_image_custom_hex_and_preset_colors(
    client, color: str, expected_rgb: tuple[int, int, int]
):
    base = _make_image_bytes(320, 200, (255, 255, 255))
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={
            "text": "BRAND",
            "color": color,
            "opacity": "1.0",
            "rotation": "0",
            "font_size": "72",
            "position": "center",
        },
    )
    assert resp.status_code == 200, resp.text
    out = Image.open(io.BytesIO(resp.content)).convert("RGB")
    er, eg, eb = expected_rgb
    raw = out.tobytes()
    found = any(
        abs(raw[i] - er) <= 25 and abs(raw[i + 1] - eg) <= 25 and abs(raw[i + 2] - eb) <= 25
        for i in range(0, len(raw), 3)
        if (raw[i], raw[i + 1], raw[i + 2]) != (255, 255, 255)
    )
    assert found, f"Expected pixels close to {expected_rgb} for color={color}"


@pytest.mark.parametrize(
    "font_name",
    [
        "Helvetica",
        "Helvetica-Bold",
        "Helvetica-Oblique",
        "Helvetica-BoldOblique",
        "Times-Roman",
        "Times-Bold",
        "Times-Italic",
        "Times-BoldItalic",
        "Courier",
        "Courier-Bold",
        "Courier-Oblique",
        "Courier-BoldOblique",
    ],
)
def test_watermark_image_all_twelve_fonts_render(client, font_name: str):
    base = _make_image_bytes(320, 200, (255, 255, 255))
    resp = client.post(
        "/api/v1/image/watermark",
        files={"file": ("photo.png", base, "image/png")},
        data={
            "text": "CONFIDENTIAL",
            "color": "#1E3A8A",
            "font_name": font_name,
            "opacity": "0.9",
            "font_size": "48",
        },
    )
    assert resp.status_code == 200, resp.text
    orig = Image.open(io.BytesIO(base))
    out = Image.open(io.BytesIO(resp.content))
    assert out.size == orig.size
    assert _pixel_diff_count(orig, out) > 30


def test_load_watermark_font_resolves_distinct_family_faces():
    """Each family/style key must resolve to its real face, not a uniform fallback:
    pixel-diff alone cannot distinguish families. Skips where no candidate font
    files exist at all (every key falls back to Pillow's default face)."""
    from app.tasks import image_tasks

    faces = {
        name: image_tasks._load_watermark_font(24, name).getname()[0]
        for name in (
            "Helvetica",
            "Helvetica-Bold",
            "Times-Roman",
            "Times-BoldItalic",
            "Courier",
            "Courier-BoldOblique",
        )
    }
    if len(set(faces.values())) == 1:
        pytest.skip("no candidate watermark fonts installed in this environment")
    assert faces["Helvetica"] != faces["Times-Roman"]
    assert faces["Helvetica"] != faces["Courier"]
    assert faces["Times-Roman"] != faces["Courier"]


def test_load_watermark_font_falls_back_when_truetype_missing(monkeypatch):
    from app.tasks import image_tasks

    real_truetype = image_tasks.ImageFont.truetype

    def _fail_system_truetype(font=None, *args, **kwargs):
        if isinstance(font, str):
            raise OSError("font not found")
        return real_truetype(font, *args, **kwargs)

    monkeypatch.setattr(image_tasks.ImageFont, "truetype", _fail_system_truetype)
    font = image_tasks._load_watermark_font(24, "Times-BoldItalic")
    assert font is not None


def _reference_full_canvas_watermark(
    input_path: Path,
    *,
    ext: str,
    text: str = "",
    color: str = "gray",
    opacity: float = 0.3,
    position: str = "center",
    image_path: Path | None = None,
    rotation: int = 0,
    font_size: int = 48,
    font_name: str = "Helvetica-Bold",
    image_scale: float = 0.25,
    tile: bool = False,
) -> bytes:
    """Reference implementation using a full-frame transparent layer + Image.alpha_composite."""
    from app.tasks import image_tasks
    from app.tasks.watermark_spec import resolve_watermark_coords, tile_centers

    with Image.open(input_path) as img:
        image_tasks._select_primary_frame(img, ext)
        img = image_tasks._apply_exif_orientation(img, ext=ext)
        source_had_alpha = image_tasks._has_alpha(img)
        w, h = img.size
        watermark_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        if image_path is not None:
            stamp = image_tasks._build_logo_stamp(
                str(image_path), w, h, image_scale, opacity, rotation, tile
            )
        else:
            stamp = image_tasks._build_text_stamp(
                text, color, opacity, font_size, rotation, w, h, tile, font_name=font_name
            )
        try:
            centers = (
                tile_centers(w, h)
                if tile
                else [resolve_watermark_coords(position, w, h, *stamp.size, y_origin_top=True)]
            )
            for cx, cy in centers:
                image_tasks._composite_stamp(watermark_layer, stamp, cx, cy)
        finally:
            stamp.close()

        orig_rgba = img.convert("RGBA")
        watermarked_img = Image.alpha_composite(orig_rgba, watermark_layer)

        buf = io.BytesIO()
        if ext in (".jpg", ".jpeg"):
            watermarked_img.convert("RGB").save(buf, "JPEG")
        elif ext in (".heic", ".heif", ".avif"):
            out_img = watermarked_img if source_had_alpha else watermarked_img.convert("RGB")
            fmt = "AVIF" if ext == ".avif" else "HEIF"
            out_img.save(buf, fmt)
        else:
            fmt = {".png": "PNG", ".webp": "WEBP"}.get(ext, "PNG")
            watermarked_img.save(buf, fmt)
        return buf.getvalue()


def _max_channel_diff(a: Image.Image, b: Image.Image) -> int:
    assert a.size == b.size
    assert a.mode == b.mode
    diff = ImageChops.difference(a, b)
    extrema = diff.getextrema()
    if isinstance(extrema[0], tuple):
        return max(hi for _, hi in extrema)
    return int(extrema[1])


@pytest.mark.parametrize(
    ("mode", "ext", "fmt", "tile", "use_logo", "rotation"),
    [
        ("RGB", ".jpg", "JPEG", False, False, -30),
        ("RGB", ".png", "PNG", False, False, 0),
        ("RGBA", ".png", "PNG", False, False, -45),
        ("RGBA", ".png", "PNG", True, False, -30),
        ("RGB", ".webp", "WEBP", False, False, 15),
        ("RGBA", ".webp", "WEBP", True, False, -20),
        ("RGBA", ".png", "PNG", False, True, 35),
        ("RGBA", ".png", "PNG", True, True, 45),
        ("RGB", ".jpg", "JPEG", True, True, -30),
        ("P", ".png", "PNG", False, False, 0),
        ("P", ".png", "PNG", True, False, 20),
        ("LA", ".png", "PNG", True, False, -15),
    ],
)
def test_watermark_image_in_place_matches_full_canvas_reference(
    mode: str,
    ext: str,
    fmt: str,
    tile: bool,
    use_logo: bool,
    rotation: int,
):
    from app.tasks.image_tasks import watermark_image_task

    work_dir = Path(tmp_root()) / "test_wm_equiv"
    work_dir.mkdir(parents=True, exist_ok=True)
    src_path = work_dir / f"src_{mode}_{fmt}_{tile}_{use_logo}{ext}"
    ref_src_path = work_dir / f"ref_src_{mode}_{fmt}_{tile}_{use_logo}{ext}"

    if mode == "RGBA":
        color: int | tuple[int, ...] = (40, 80, 120, 180)
    elif mode == "LA":
        color = (80, 180)
    elif mode == "P":
        color = 5
    else:
        color = (40, 80, 120)
    base_img = Image.new(mode, (360, 240), color)
    base_img.save(src_path, format=fmt)
    base_img.save(ref_src_path, format=fmt)
    base_img.close()

    logo_path: Path | None = None
    ref_logo_path: Path | None = None
    if use_logo:
        logo_path = work_dir / f"logo_{mode}_{fmt}_{tile}.png"
        ref_logo_path = work_dir / f"ref_logo_{mode}_{fmt}_{tile}.png"
        logo_img = Image.new("RGBA", (90, 60), (220, 60, 30, 190))
        logo_img.save(logo_path, format="PNG")
        logo_img.save(ref_logo_path, format="PNG")
        logo_img.close()

    try:
        ref_bytes = _reference_full_canvas_watermark(
            ref_src_path,
            ext=ext,
            text="" if use_logo else "EQUIVALENCE",
            color="#1E3A8A",
            opacity=0.45,
            position="bottom-right",
            image_path=ref_logo_path,
            rotation=rotation,
            font_size=42,
            image_scale=0.3,
            tile=tile,
        )

        artifact = watermark_image_task(
            str(src_path),
            text="" if use_logo else "EQUIVALENCE",
            color="#1E3A8A",
            opacity=0.45,
            position="bottom-right",
            image_path=str(logo_path) if logo_path is not None else None,
            rotation=rotation,
            font_size=42,
            image_scale=0.3,
            tile=tile,
        )
        try:
            with (
                Image.open(artifact.path) as actual_img,
                Image.open(io.BytesIO(ref_bytes)) as expected_img,
            ):
                # Overlapping tiles composite in a different associativity order than the
                # layered reference, allowing at most a 1-LSB rounding difference
                # (owner-accepted, invisible in practice).
                max_allowed = 1 if tile else 0
                assert _max_channel_diff(actual_img, expected_img) <= max_allowed
        finally:
            Path(artifact.path).unlink(missing_ok=True)
    finally:
        ref_src_path.unlink(missing_ok=True)
        if ref_logo_path is not None:
            ref_logo_path.unlink(missing_ok=True)


def test_watermark_image_in_place_preserves_exif_orientation_and_icc_profile():
    from app.tasks.image_tasks import watermark_image_task

    work_dir = Path(tmp_root()) / "test_wm_meta"
    work_dir.mkdir(parents=True, exist_ok=True)

    # 1) EXIF orientation tag 274 = 6 (90 deg CW): 300x200 stored becomes 200x300 baked
    exif_src = work_dir / "exif_orient6.jpg"
    exif_ref_src = work_dir / "exif_orient6_ref.jpg"
    img = Image.new("RGB", (300, 200), (25, 50, 90))
    exif = Image.Exif()
    exif[274] = 6
    img.save(exif_src, format="JPEG", exif=exif.tobytes())
    img.save(exif_ref_src, format="JPEG", exif=exif.tobytes())
    img.close()

    # 2) Embedded icc_profile metadata on RGBA PNG
    icc_bytes = b"fake-icc-profile-payload"
    icc_src = work_dir / "icc_rgba.png"
    icc_ref_src = work_dir / "icc_rgba_ref.png"
    icc_img = Image.new("RGBA", (240, 160), (15, 35, 55, 210))
    icc_img.save(icc_src, format="PNG", icc_profile=icc_bytes)
    icc_img.save(icc_ref_src, format="PNG", icc_profile=icc_bytes)
    icc_img.close()

    try:
        ref_exif = _reference_full_canvas_watermark(
            exif_ref_src, ext=".jpg", text="ORIENTED", opacity=0.5, rotation=-15
        )
        exif_artifact = watermark_image_task(
            str(exif_src), text="ORIENTED", opacity=0.5, rotation=-15
        )
        try:
            with (
                Image.open(exif_artifact.path) as actual_exif,
                Image.open(io.BytesIO(ref_exif)) as expected_exif,
            ):
                assert actual_exif.size == (200, 300)
                assert actual_exif.getexif().get(274) in (None, 1)
                assert _max_channel_diff(actual_exif, expected_exif) == 0
        finally:
            Path(exif_artifact.path).unlink(missing_ok=True)

        ref_icc = _reference_full_canvas_watermark(
            icc_ref_src, ext=".png", text="PROFILE", opacity=0.5, tile=True
        )
        icc_artifact = watermark_image_task(str(icc_src), text="PROFILE", opacity=0.5, tile=True)
        try:
            with (
                Image.open(icc_artifact.path) as actual_icc,
                Image.open(io.BytesIO(ref_icc)) as expected_icc,
            ):
                assert actual_icc.info.get("icc_profile") == expected_icc.info.get("icc_profile")
                assert _max_channel_diff(actual_icc, expected_icc) == 0
        finally:
            Path(icc_artifact.path).unlink(missing_ok=True)
    finally:
        exif_ref_src.unlink(missing_ok=True)
        icc_ref_src.unlink(missing_ok=True)


def test_watermark_image_does_not_allocate_full_frame_layer_or_call_full_alpha_composite(
    monkeypatch,
):
    from app.tasks import image_tasks

    canvas_size = (640, 480)
    work_dir = Path(tmp_root()) / "test_wm_spy"
    work_dir.mkdir(parents=True, exist_ok=True)
    src_path = work_dir / "spy_input.png"
    Image.new("RGBA", canvas_size, (10, 20, 30, 255)).save(src_path, format="PNG")

    new_sizes: list[tuple[int, int]] = []
    alpha_composite_sizes: list[tuple[int, int]] = []
    real_new = image_tasks.Image.new
    real_alpha_composite = image_tasks.Image.alpha_composite

    def _spy_new(mode, size, *args, **kwargs):
        new_sizes.append(tuple(size))
        return real_new(mode, size, *args, **kwargs)

    def _spy_alpha_composite(im1, im2, **kwargs):
        alpha_composite_sizes.append(tuple(im1.size))
        return real_alpha_composite(im1, im2, **kwargs)

    monkeypatch.setattr(image_tasks.Image, "new", _spy_new)
    monkeypatch.setattr(image_tasks.Image, "alpha_composite", _spy_alpha_composite)

    artifact = image_tasks.watermark_image_task(
        str(src_path),
        text="NO FULL LAYER",
        opacity=0.4,
        rotation=-30,
        tile=True,
    )
    try:
        assert canvas_size not in new_sizes
        assert alpha_composite_sizes, "Expected clipped stamp compositing to run"
        assert canvas_size not in alpha_composite_sizes
        assert all(w < canvas_size[0] and h < canvas_size[1] for w, h in alpha_composite_sizes)
        with Image.open(artifact.path) as out:
            assert out.size == canvas_size
    finally:
        Path(artifact.path).unlink(missing_ok=True)


def test_watermark_image_rgba_does_not_double_close_opened_handle(monkeypatch):
    from app.tasks import image_tasks

    work_dir = Path(tmp_root()) / "test_wm_close"
    work_dir.mkdir(parents=True, exist_ok=True)
    # Animated RGBA WebP causes _apply_exif_orientation to return opened_img directly.
    anim_path = work_dir / "anim_rgba.webp"
    frames = [
        Image.new("RGBA", (120, 90), (20, 40, 60, 200)),
        Image.new("RGBA", (120, 90), (60, 40, 20, 200)),
    ]
    frames[0].save(anim_path, format="WEBP", save_all=True, append_images=frames[1:], duration=100)
    for f in frames:
        f.close()

    manual_close_count = 0
    real_open = image_tasks.Image.open

    def _tracked_open(fp, *args, **kwargs):
        opened = real_open(fp, *args, **kwargs)
        orig_close = opened.close

        def _counted_close():
            nonlocal manual_close_count
            manual_close_count += 1
            return orig_close()

        opened.close = _counted_close
        return opened

    monkeypatch.setattr(image_tasks.Image, "open", _tracked_open)

    artifact = image_tasks.watermark_image_task(str(anim_path), text="ONCE", opacity=0.5)
    try:
        # Context manager owns closing opened_img; watermark_image_task must not close it manually.
        assert manual_close_count == 0
        with Image.open(artifact.path) as out:
            assert out.size == (120, 90)
    finally:
        Path(artifact.path).unlink(missing_ok=True)
