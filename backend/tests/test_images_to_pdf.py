"""Tests for Images to PDF layout options and multi-format normalization."""

import io
import os
import tempfile
from pathlib import Path
from unittest.mock import patch

import img2pdf
import pytest
from PIL import Image
from pypdf import PdfReader

from app.errors import InvalidRequest
from app.tasks import images_to_pdf_task


def _make_image(
    fmt: str, size: tuple[int, int] = (200, 100), mode: str = "RGB", **save_kwargs
) -> bytes:
    buf = io.BytesIO()
    color: tuple[int, ...] | int
    if mode == "RGBA":
        color = (200, 100, 50, 128)
    elif mode == "LA":
        color = (128, 128)
    elif mode == "L":
        color = 128
    elif mode == "P":
        img = Image.new("RGBA", size, (200, 100, 50, 0)).convert("P")
        img.save(buf, format=fmt, **save_kwargs)
        return buf.getvalue()
    else:
        color = (200, 100, 50)
    Image.new(mode, size, color).save(buf, format=fmt, **save_kwargs)
    return buf.getvalue()


def _make_animated_gif() -> bytes:
    buf = io.BytesIO()
    f1 = Image.new("RGB", (120, 80), (255, 0, 0))
    f2 = Image.new("RGB", (120, 80), (0, 255, 0))
    f1.save(buf, format="GIF", save_all=True, append_images=[f2], duration=100, loop=0)
    return buf.getvalue()


def _make_multipage_tiff() -> bytes:
    buf = io.BytesIO()
    f1 = Image.new("RGB", (150, 100), (10, 20, 30))
    f2 = Image.new("RGB", (150, 100), (40, 50, 60))
    f1.save(buf, format="TIFF", save_all=True, append_images=[f2])
    return buf.getvalue()


def _make_exif_rotated_webp() -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (200, 100), (30, 120, 200))
    exif = Image.Exif()
    # Orientation 6 = Rotate 90 CW, so 200x100 becomes 100x200 (portrait) after transpose.
    exif[0x0112] = 6
    img.save(buf, format="WEBP", exif=exif.tobytes())
    return buf.getvalue()


def test_images_to_pdf_a4_portrait_with_small_margin(client):
    files = [
        ("files", ("portrait.png", _make_image("PNG", (200, 400)), "image/png")),
        ("files", ("landscape.jpg", _make_image("JPEG", (400, 200)), "image/jpeg")),
    ]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"page_size": "a4", "orientation": "portrait", "margin": "small"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2

    a4_w = img2pdf.mm_to_pt(210.0)
    a4_h = img2pdf.mm_to_pt(297.0)
    margin_pt = img2pdf.mm_to_pt(10.0)
    for page in reader.pages:
        assert abs(float(page.mediabox.width) - a4_w) < 0.5
        assert abs(float(page.mediabox.height) - a4_h) < 0.5
        # Verify the image draw transform stays inside the 10 mm margin box.
        content = page.get_contents().get_data().decode("latin-1")
        cm_lines = [line for line in content.splitlines() if line.endswith(" cm")]
        assert cm_lines, "Expected image placement cm operator in page content stream"
        parts = [float(x) for x in cm_lines[0].split()[:6]]
        draw_w, draw_h, offset_x, offset_y = parts[0], parts[3], parts[4], parts[5]
        assert offset_x >= margin_pt - 0.5
        assert offset_y >= margin_pt - 0.5
        assert draw_w <= (a4_w - 2 * margin_pt) + 0.5
        assert draw_h <= (a4_h - 2 * margin_pt) + 0.5


def test_images_to_pdf_a4_landscape_with_large_margin(client):
    files = [("files", ("photo.png", _make_image("PNG", (200, 400)), "image/png"))]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"page_size": "a4", "orientation": "landscape", "margin": "large"},
    )
    assert response.status_code == 200

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    page = reader.pages[0]
    assert abs(float(page.mediabox.width) - img2pdf.mm_to_pt(297.0)) < 0.5
    assert abs(float(page.mediabox.height) - img2pdf.mm_to_pt(210.0)) < 0.5


def test_images_to_pdf_letter_auto_orientation(client):
    files = [
        ("files", ("portrait.png", _make_image("PNG", (200, 400)), "image/png")),
        ("files", ("landscape.jpg", _make_image("JPEG", (400, 200)), "image/jpeg")),
    ]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"page_size": "letter", "orientation": "auto", "margin": "none"},
    )
    assert response.status_code == 200

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2

    letter_w = img2pdf.mm_to_pt(215.9)
    letter_h = img2pdf.mm_to_pt(279.4)
    # Page 1: portrait image -> portrait Letter
    assert abs(float(reader.pages[0].mediabox.width) - letter_w) < 0.5
    assert abs(float(reader.pages[0].mediabox.height) - letter_h) < 0.5
    # Page 2: landscape image -> landscape Letter
    assert abs(float(reader.pages[1].mediabox.width) - letter_h) < 0.5
    assert abs(float(reader.pages[1].mediabox.height) - letter_w) < 0.5


def test_images_to_pdf_multi_format_and_transparency(client):
    files = [
        ("files", ("opaque.png", _make_image("PNG", (120, 80), "RGB"), "image/png")),
        ("files", ("photo.jpg", _make_image("JPEG", (120, 80), "RGB"), "image/jpeg")),
        ("files", ("alpha.png", _make_image("PNG", (120, 80), "RGBA"), "image/png")),
        ("files", ("gray_alpha.png", _make_image("PNG", (120, 80), "LA"), "image/png")),
        (
            "files",
            ("palette_alpha.png", _make_image("PNG", (120, 80), "P", transparency=0), "image/png"),
        ),
        ("files", ("modern.webp", _make_image("WEBP", (120, 80), "RGBA"), "image/webp")),
        ("files", ("bitmap.bmp", _make_image("BMP", (120, 80), "RGB"), "image/bmp")),
        ("files", ("scan.tiff", _make_multipage_tiff(), "image/tiff")),
        ("files", ("short.tif", _make_image("TIFF", (120, 80), "RGB"), "image/tiff")),
        ("files", ("anim.gif", _make_animated_gif(), "image/gif")),
    ]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"page_size": "a4", "orientation": "auto", "margin": "small"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"

    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == len(files)


def test_images_to_pdf_exif_transpose_on_normalized_format(client):
    files = [("files", ("rotated.webp", _make_exif_rotated_webp(), "image/webp"))]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"page_size": "fit", "orientation": "auto", "margin": "none"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    page = reader.pages[0]
    # Original was 200x100 with EXIF Rotate 90 CW -> transposed to portrait (height > width).
    assert float(page.mediabox.height) > float(page.mediabox.width)


@pytest.mark.parametrize(
    "field,value,expected_text",
    [
        ("page_size", "a3", "Invalid page size"),
        ("orientation", "diagonal", "Invalid orientation"),
        ("margin", "huge", "Invalid margin"),
    ],
)
def test_images_to_pdf_rejects_invalid_layout_choices(client, field, value, expected_text):
    files = [("files", ("img.png", _make_image("PNG"), "image/png"))]
    response = client.post("/api/v1/images-to-pdf", files=files, data={field: value})
    assert response.status_code == 400
    assert expected_text in response.json()["detail"]


@pytest.mark.parametrize("filename", ["photo.psd", "vector.svg", "doc.pdf"])
def test_images_to_pdf_rejects_unsupported_extensions(client, filename):
    files = [("files", (filename, b"dummy bytes", "application/octet-stream"))]
    response = client.post("/api/v1/images-to-pdf", files=files)
    assert response.status_code == 400
    assert "not a supported image format" in response.json()["detail"]


def test_opaque_jpeg_and_png_passthrough_without_reencoding():
    """Opaque RGB/L JPEG and PNG files must bypass Pillow re-encoding."""
    with tempfile.TemporaryDirectory() as tmp:
        jpg_path = os.path.join(tmp, "rgb.jpg")
        png_path = os.path.join(tmp, "gray.png")
        with open(jpg_path, "wb") as fh:
            fh.write(_make_image("JPEG", (100, 80), "RGB"))
        with open(png_path, "wb") as fh:
            fh.write(_make_image("PNG", (100, 80), "L"))

        captured_paths: list[str] = []
        real_convert = img2pdf.convert

        def spy_convert(paths, *args, **kwargs):
            captured_paths.extend(paths)
            return real_convert(paths, *args, **kwargs)

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=spy_convert):
            data, name = images_to_pdf_task([jpg_path, png_path], "rgb.jpg")

        # Production may hand img2pdf POSIX-style paths; compare as Paths so the
        # assertion is separator-agnostic (Windows vs Linux tmp dirs).
        assert [Path(p) for p in captured_paths] == [Path(jpg_path), Path(png_path)]
        assert data.startswith(b"%PDF")
        assert name == "compiled_rgb.pdf"
        assert not os.path.exists(jpg_path)
        assert not os.path.exists(png_path)


def test_normalized_temp_files_cleaned_up_on_success_and_failure():
    """Normalized intermediate files must not leak in tmp_dir on success or failure."""
    from app.tasks.common import ensure_tmp_dir

    tmp_dir = ensure_tmp_dir()
    before = set(os.listdir(tmp_dir))

    with tempfile.TemporaryDirectory() as src_dir:
        webp_path = os.path.join(src_dir, "a.webp")
        with open(webp_path, "wb") as fh:
            fh.write(_make_image("WEBP", (80, 60), "RGBA"))

        artifact = images_to_pdf_task([webp_path], "a.webp")
        artifact.cleanup()

    after_success = set(os.listdir(tmp_dir))
    assert [f for f in after_success - before if f.startswith("norm_")] == []

    # Simulate failure after normalization to verify finally cleanup.
    with tempfile.TemporaryDirectory() as src_dir:
        webp_path = os.path.join(src_dir, "b.webp")
        with open(webp_path, "wb") as fh:
            fh.write(_make_image("WEBP", (80, 60), "RGBA"))

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=RuntimeError("boom")):
            with pytest.raises(RuntimeError, match="boom"):
                images_to_pdf_task([webp_path], "b.webp")

    after_failure = set(os.listdir(tmp_dir))
    assert [f for f in after_failure - before if f.startswith("norm_")] == []


def test_images_to_pdf_task_enforces_max_image_dimension():
    """Direct task calls must enforce MAX_IMAGE_DIMENSION before decoding."""
    with tempfile.TemporaryDirectory() as src_dir:
        path = os.path.join(src_dir, "small.webp")
        with open(path, "wb") as fh:
            fh.write(_make_image("WEBP", (100, 100), "RGB"))

        with patch("app.tasks.pdf.rasterise.MAX_IMAGE_DIMENSION", 50):
            with pytest.raises(InvalidRequest, match="at most 50 pixels"):
                images_to_pdf_task([path], "small.webp")
        assert not os.path.exists(path)


def _make_corner_marked_image(fmt: str = "PNG", size: tuple[int, int] = (200, 100)) -> bytes:
    """Create a white image with a 20x20 red square in the top-left corner."""
    img = Image.new("RGB", size, (255, 255, 255))
    for x in range(20):
        for y in range(20):
            img.putpixel((x, y), (255, 0, 0))
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _make_exif_rotated_jpeg() -> bytes:
    """Create a 200x100 JPEG with EXIF Orientation 6 (90 CW -> 100x200 portrait)."""
    buf = io.BytesIO()
    img = Image.new("RGB", (200, 100), (30, 120, 200))
    exif = Image.Exif()
    exif[0x0112] = 6
    img.save(buf, format="JPEG", exif=exif.tobytes())
    return buf.getvalue()


def test_images_to_pdf_per_image_clockwise_rotations(client):
    """0, 90, 180, and 270 clockwise rotations produce exact dimensions and pixel orientations."""
    img_bytes = _make_corner_marked_image("PNG", (200, 100))
    files = [
        ("files", ("p0.png", img_bytes, "image/png")),
        ("files", ("p90.png", img_bytes, "image/png")),
        ("files", ("p180.png", img_bytes, "image/png")),
        ("files", ("p270.png", img_bytes, "image/png")),
    ]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={
            "page_size": "fit",
            "orientation": "auto",
            "margin": "none",
            "rotations": "[0, 90, 180, 270]",
        },
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 4

    # Page 0 (0 deg): 200x100 landscape, red at top-left
    assert float(reader.pages[0].mediabox.width) > float(reader.pages[0].mediabox.height)
    embedded_0 = Image.open(io.BytesIO(reader.pages[0].images[0].data)).convert("RGB")
    assert embedded_0.size == (200, 100)
    assert embedded_0.getpixel((5, 5))[0] > 200 and embedded_0.getpixel((5, 5))[1] < 50

    # Page 1 (90 deg CW): 100x200 portrait, red at top-right
    assert float(reader.pages[1].mediabox.height) > float(reader.pages[1].mediabox.width)
    embedded_90 = Image.open(io.BytesIO(reader.pages[1].images[0].data)).convert("RGB")
    assert embedded_90.size == (100, 200)
    assert embedded_90.getpixel((94, 5))[0] > 200 and embedded_90.getpixel((94, 5))[1] < 50

    # Page 2 (180 deg CW): 200x100 landscape, red at bottom-right
    assert float(reader.pages[2].mediabox.width) > float(reader.pages[2].mediabox.height)
    embedded_180 = Image.open(io.BytesIO(reader.pages[2].images[0].data)).convert("RGB")
    assert embedded_180.size == (200, 100)
    assert embedded_180.getpixel((194, 94))[0] > 200 and embedded_180.getpixel((194, 94))[1] < 50

    # Page 3 (270 deg CW): 100x200 portrait, red at bottom-left
    assert float(reader.pages[3].mediabox.height) > float(reader.pages[3].mediabox.width)
    embedded_270 = Image.open(io.BytesIO(reader.pages[3].images[0].data)).convert("RGB")
    assert embedded_270.size == (100, 200)
    assert embedded_270.getpixel((5, 194))[0] > 200 and embedded_270.getpixel((5, 194))[1] < 50


def test_images_to_pdf_exif_plus_user_rotation(client):
    """User rotation is applied on top of EXIF orientation for both JPEG and WebP."""
    files = [
        ("files", ("exif.jpg", _make_exif_rotated_jpeg(), "image/jpeg")),
        ("files", ("exif.webp", _make_exif_rotated_webp(), "image/webp")),
    ]
    # Both start 200x100 with EXIF 6 (90 CW -> 100x200 portrait).
    # Applying an additional 90 CW user rotation produces 200x100 landscape.
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"page_size": "fit", "rotations": "[90, 90]"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 2
    for page in reader.pages:
        assert float(page.mediabox.width) > float(page.mediabox.height)


def test_images_to_pdf_mixed_zero_and_nonzero_rotation_passthrough_and_cleanup():
    """Zero-rotation opaque JPEG stays passthrough while rotated PNG normalizes and cleans up."""
    from app.tasks.common import ensure_tmp_dir

    tmp_dir = ensure_tmp_dir()
    before = set(os.listdir(tmp_dir))

    with tempfile.TemporaryDirectory() as src_dir:
        jpg_path = os.path.join(src_dir, "keep.jpg")
        png_path = os.path.join(src_dir, "turn.png")
        with open(jpg_path, "wb") as fh:
            fh.write(_make_image("JPEG", (120, 80), "RGB"))
        with open(png_path, "wb") as fh:
            fh.write(_make_image("PNG", (120, 80), "RGB"))

        captured_paths: list[str] = []
        real_convert = img2pdf.convert

        def spy_convert(paths, *args, **kwargs):
            captured_paths.extend(paths)
            return real_convert(paths, *args, **kwargs)

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=spy_convert):
            artifact = images_to_pdf_task([jpg_path, png_path], "keep.jpg", rotations=[0, 90])
            artifact.cleanup()

        assert Path(captured_paths[0]) == Path(jpg_path)
        assert Path(captured_paths[1]) != Path(png_path)
        assert os.path.basename(captured_paths[1]).startswith("norm_")

    after = set(os.listdir(tmp_dir))
    assert [f for f in after - before if f.startswith("norm_")] == []


@pytest.mark.parametrize(
    "rotations_payload",
    [
        "not-json",
        "   ",
        "[]",
        "90",
        '{"0": 90}',
        "[0]",
        "[0, 90, 180]",
        "[45, 0]",
        "[-90, 0]",
        "[360, 0]",
        '["90", 0]',
        "[90.0, 0]",
        "[null, 0]",
        "[true, 0]",
        "[false, 0]",
    ],
)
def test_images_to_pdf_rejects_invalid_rotations(client, rotations_payload):
    files = [
        ("files", ("a.png", _make_image("PNG"), "image/png")),
        ("files", ("b.png", _make_image("PNG"), "image/png")),
    ]
    response = client.post(
        "/api/v1/images-to-pdf",
        files=files,
        data={"rotations": rotations_payload},
    )
    assert response.status_code == 400
    assert "rotation" in response.json()["detail"].lower()


def _page_image_filters(page) -> list[str]:
    """Return the PDF stream filter names for all image XObjects on ``page``."""
    resources = page["/Resources"].get_object()
    xobjects = resources["/XObject"].get_object()
    filters: list[str] = []
    for obj_ref in xobjects.values():
        obj = obj_ref.get_object()
        if obj.get("/Subtype") == "/Image":
            flt = obj.get("/Filter")
            if isinstance(flt, list):
                filters.extend(str(f) for f in flt)
            elif flt is not None:
                filters.append(str(flt))
    return filters


def _make_photographic_jpeg(size: tuple[int, int] = (400, 300), quality: int = 88) -> bytes:
    """Create a textured RGB JPEG that inflates heavily if re-encoded as lossless PNG."""
    width, height = size
    img = Image.new("RGB", size)
    pixels = img.load()
    state = 0x12345678
    for y in range(height):
        for x in range(width):
            state = (1103515245 * state + 12345) & 0x7FFFFFFF
            noise = (state >> 16) & 0x3F
            r = min(255, (x * 255) // width + noise)
            g = min(255, (y * 255) // height + ((noise * 3) & 0x3F))
            b = min(255, ((width - x) * 255) // width + ((noise * 5) & 0x3F))
            pixels[x, y] = (r, g, b)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def test_rotated_opaque_jpegs_reencode_as_jpeg_dctdecode_and_cleanup():
    """Rotated opaque RGB and grayscale JPEGs save as norm_*.jpg, embed as DCTDecode,
    preserve physical mediabox/pixel orientation, stay compact, and clean up temp files."""
    from app.tasks.common import ensure_tmp_dir

    tmp_dir = ensure_tmp_dir()
    before = set(os.listdir(tmp_dir))

    rgb_marked = _make_corner_marked_image("JPEG", (200, 100))
    gray_img = Image.new("L", (200, 100), 255)
    for x in range(20):
        for y in range(20):
            gray_img.putpixel((x, y), 0)
    gray_buf = io.BytesIO()
    gray_img.save(gray_buf, format="JPEG", quality=92)
    gray_marked = gray_buf.getvalue()

    photo_jpg = _make_photographic_jpeg((400, 300), quality=88)

    with tempfile.TemporaryDirectory() as src_dir:
        paths = [
            os.path.join(src_dir, "rgb_90.jpg"),
            os.path.join(src_dir, "rgb_180.jpg"),
            os.path.join(src_dir, "rgb_270.jpg"),
            os.path.join(src_dir, "gray_90.jpg"),
            os.path.join(src_dir, "photo_90.jpg"),
        ]
        payloads = [rgb_marked, rgb_marked, rgb_marked, gray_marked, photo_jpg]
        for p, data in zip(paths, payloads):
            with open(p, "wb") as fh:
                fh.write(data)

        captured_paths: list[str] = []
        real_convert = img2pdf.convert

        def spy_convert(convert_paths, *args, **kwargs):
            captured_paths.extend(convert_paths)
            return real_convert(convert_paths, *args, **kwargs)

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=spy_convert):
            artifact = images_to_pdf_task(
                paths,
                "rgb_90.jpg",
                rotations=[90, 180, 270, 90, 90],
            )
            pdf_bytes = Path(artifact.path).read_bytes()
            artifact.cleanup()

        # Every rotated opaque JPEG must normalize to norm_*.jpg (never .png).
        assert len(captured_paths) == 5
        for p in captured_paths:
            base = os.path.basename(p)
            assert base.startswith("norm_") and base.endswith(".jpg"), f"Unexpected temp file: {p}"

        reader = PdfReader(io.BytesIO(pdf_bytes))
        assert len(reader.pages) == 5
        for page in reader.pages:
            filters = _page_image_filters(page)
            assert "/DCTDecode" in filters
            assert "/FlateDecode" not in filters

        # Page 0 (RGB 90 CW): 100x200 portrait, red at top-right
        assert float(reader.pages[0].mediabox.height) > float(reader.pages[0].mediabox.width)
        emb_90 = Image.open(io.BytesIO(reader.pages[0].images[0].data)).convert("RGB")
        assert emb_90.size == (100, 200)
        assert emb_90.getpixel((94, 5))[0] > 200 and emb_90.getpixel((94, 5))[1] < 50

        # Page 1 (RGB 180 CW): 200x100 landscape, red at bottom-right
        assert float(reader.pages[1].mediabox.width) > float(reader.pages[1].mediabox.height)
        emb_180 = Image.open(io.BytesIO(reader.pages[1].images[0].data)).convert("RGB")
        assert emb_180.size == (200, 100)
        assert emb_180.getpixel((194, 94))[0] > 200 and emb_180.getpixel((194, 94))[1] < 50

        # Page 2 (RGB 270 CW): 100x200 portrait, red at bottom-left
        assert float(reader.pages[2].mediabox.height) > float(reader.pages[2].mediabox.width)
        emb_270 = Image.open(io.BytesIO(reader.pages[2].images[0].data)).convert("RGB")
        assert emb_270.size == (100, 200)
        assert emb_270.getpixel((5, 194))[0] > 200 and emb_270.getpixel((5, 194))[1] < 50

        # Page 3 (Grayscale 90 CW): 100x200 portrait, dark square at top-right
        assert float(reader.pages[3].mediabox.height) > float(reader.pages[3].mediabox.width)
        emb_gray = Image.open(io.BytesIO(reader.pages[3].images[0].data)).convert("L")
        assert emb_gray.size == (100, 200)
        assert emb_gray.getpixel((94, 5)) < 40
        assert emb_gray.getpixel((5, 5)) > 220

        # Page 4 (Photographic JPEG 90 CW): compact PDF stream close to input JPEG size
        total_input_size = sum(len(b) for b in payloads)
        assert len(pdf_bytes) < total_input_size * 2.0

    # Verify norm_*.jpg temp files cleaned up on success.
    after_success = set(os.listdir(tmp_dir))
    assert [f for f in after_success - before if f.startswith("norm_")] == []

    # Verify norm_*.jpg temp files cleaned up on failure as well.
    with tempfile.TemporaryDirectory() as src_dir:
        fail_jpg = os.path.join(src_dir, "fail.jpg")
        with open(fail_jpg, "wb") as fh:
            fh.write(rgb_marked)

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=RuntimeError("boom")):
            with pytest.raises(RuntimeError, match="boom"):
                images_to_pdf_task([fail_jpg], "fail.jpg", rotations=[90])

    after_failure = set(os.listdir(tmp_dir))
    assert [f for f in after_failure - before if f.startswith("norm_")] == []


def test_rotated_jpeg_preserves_icc_profile():
    from PIL import ImageCms

    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    buf = io.BytesIO()
    Image.new("RGB", (160, 80), (40, 120, 200)).save(
        buf, format="JPEG", quality=92, icc_profile=profile
    )
    icc_jpeg = buf.getvalue()

    with tempfile.TemporaryDirectory() as src_dir:
        path = os.path.join(src_dir, "icc.jpg")
        with open(path, "wb") as fh:
            fh.write(icc_jpeg)
        captured_bytes: list[bytes] = []
        real_convert = img2pdf.convert

        def spy_convert(convert_paths, *args, **kwargs):
            for p in convert_paths:
                if os.path.basename(p).startswith("norm_"):
                    with open(p, "rb") as fh:
                        captured_bytes.append(fh.read())
            return real_convert(convert_paths, *args, **kwargs)

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=spy_convert):
            artifact = images_to_pdf_task([path], "icc.jpg", rotations=[90])
            pdf_bytes = Path(artifact.path).read_bytes()
            artifact.cleanup()

    assert len(captured_bytes) == 1
    embedded = Image.open(io.BytesIO(captured_bytes[0]))
    assert embedded.format == "JPEG"
    assert embedded.info.get("icc_profile") == profile
    assert b"/ICCBased" in pdf_bytes


def test_rotated_non_jpeg_and_unrotated_jpeg_preserve_expected_paths():
    """Unrotated opaque JPEGs pass through; rotated PNG/WebP still normalize as norm_*.png."""
    with tempfile.TemporaryDirectory() as src_dir:
        keep_jpg = os.path.join(src_dir, "keep.jpg")
        rot_jpg = os.path.join(src_dir, "rot.jpg")
        rot_png = os.path.join(src_dir, "rot.png")
        rot_webp = os.path.join(src_dir, "rot.webp")
        with open(keep_jpg, "wb") as fh:
            fh.write(_make_image("JPEG", (120, 80), "RGB"))
        with open(rot_jpg, "wb") as fh:
            fh.write(_make_image("JPEG", (120, 80), "RGB"))
        with open(rot_png, "wb") as fh:
            fh.write(_make_image("PNG", (120, 80), "RGBA"))
        with open(rot_webp, "wb") as fh:
            fh.write(_make_image("WEBP", (120, 80), "RGB"))

        captured_paths: list[str] = []
        real_convert = img2pdf.convert

        def spy_convert(convert_paths, *args, **kwargs):
            captured_paths.extend(convert_paths)
            return real_convert(convert_paths, *args, **kwargs)

        with patch("app.tasks.pdf.rasterise.img2pdf.convert", side_effect=spy_convert):
            artifact = images_to_pdf_task(
                [keep_jpg, rot_jpg, rot_png, rot_webp],
                "keep.jpg",
                rotations=[0, 90, 90, 180],
            )
            pdf_bytes = Path(artifact.path).read_bytes()
            artifact.cleanup()

        assert Path(captured_paths[0]) == Path(keep_jpg)
        assert os.path.basename(captured_paths[1]).startswith("norm_")
        assert captured_paths[1].endswith(".jpg")
        assert os.path.basename(captured_paths[2]).startswith("norm_")
        assert captured_paths[2].endswith(".png")
        assert os.path.basename(captured_paths[3]).startswith("norm_")
        assert captured_paths[3].endswith(".png")

        reader = PdfReader(io.BytesIO(pdf_bytes))
        assert "/DCTDecode" in _page_image_filters(reader.pages[0])
        assert "/DCTDecode" in _page_image_filters(reader.pages[1])
        assert "/DCTDecode" not in _page_image_filters(reader.pages[2])
        assert "/DCTDecode" not in _page_image_filters(reader.pages[3])


def test_rotated_exif_mirrored_jpeg_embeds_dctdecode_with_upright_pixels(client):
    """EXIF mirrored orientation (tag 5 = Transpose) is applied before user rotation and
    saved as a DCTDecode JPEG stream."""
    # Start with a 200x100 image with red at top-left (0..20, 0..20).
    # EXIF Orientation 5 (Transpose: flip across main diagonal) maps (x, y) -> (y, x),
    # producing 100x200 with red still at top-left (0..20, 0..20).
    # Applying user 90 CW rotation on top produces 200x100 with red at top-right (180..200, 0..20).
    img = Image.new("RGB", (200, 100), (255, 255, 255))
    for x in range(20):
        for y in range(20):
            img.putpixel((x, y), (255, 0, 0))
    exif = Image.Exif()
    exif[0x0112] = 5
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92, exif=exif.tobytes())

    response = client.post(
        "/api/v1/images-to-pdf",
        files=[("files", ("mirrored.jpg", buf.getvalue(), "image/jpeg"))],
        data={"page_size": "fit", "rotations": "[90]"},
    )
    assert response.status_code == 200
    reader = PdfReader(io.BytesIO(response.content))
    assert len(reader.pages) == 1
    page = reader.pages[0]
    assert "/DCTDecode" in _page_image_filters(page)
    assert "/FlateDecode" not in _page_image_filters(page)
    assert float(page.mediabox.width) > float(page.mediabox.height)

    embedded = Image.open(io.BytesIO(page.images[0].data)).convert("RGB")
    assert embedded.size == (200, 100)
    assert embedded.getpixel((194, 5))[0] > 200 and embedded.getpixel((194, 5))[1] < 50
    assert embedded.getpixel((5, 5))[0] > 200 and embedded.getpixel((5, 5))[1] > 200
