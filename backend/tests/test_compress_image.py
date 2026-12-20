from __future__ import annotations

import io
import os

import pytest
from PIL import Image

from app.errors import InvalidRequest
from app.limits import TARGET_KB_MAX, TARGET_KB_MIN
from app.notices import IMAGE_ALREADY_OPTIMIZED, TARGET_ALREADY_MET, TARGET_NOT_REACHED
from app.tasks.image_tasks import compress_image_task


def _noisy_jpeg_bytes(width: int = 800, height: int = 600, quality: int = 95) -> bytes:
    """High-entropy JPEG that compresses noticeably across quality levels."""
    rng = os.urandom(width * height * 3)
    img = Image.frombytes("RGB", (width, height), rng)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality)
    return buf.getvalue()


def _gradient_png_bytes(width: int = 320, height: int = 240) -> bytes:
    """High-color RGB PNG (>40 KB) that shrinks cleanly when palette-quantized."""
    img = Image.effect_noise((width, height), 40).convert("RGB")
    px = img.load()
    for y in range(height):
        for x in range(width):
            r, g, b = px[x, y]
            px[x, y] = (
                (r + (x * 255) // width) // 2,
                (g + (y * 255) // height) // 2,
                (b + ((x + y) * 255) // (width + height)) // 2,
            )
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=False)
    return buf.getvalue()


def _static_gif_bytes(width: int = 300, height: int = 200) -> bytes:
    img = Image.new("RGB", (width, height))
    px = img.load()
    for y in range(height):
        for x in range(width):
            px[x, y] = ((x * 255) // width, (y * 255) // height, 120)
    buf = io.BytesIO()
    img.convert("P", palette=Image.Palette.ADAPTIVE, colors=256).save(buf, "GIF", optimize=False)
    return buf.getvalue()


def _animated_gif_bytes(width: int = 200, height: int = 150, n_frames: int = 4) -> bytes:
    frames: list[Image.Image] = []
    for idx in range(n_frames):
        frame = Image.new("RGB", (width, height))
        px = frame.load()
        offset = idx * 40
        for y in range(height):
            for x in range(width):
                px[x, y] = (
                    ((x + offset) * 255) // (width + 160),
                    ((y + offset) * 255) // (height + 160),
                    (idx * 60) % 255,
                )
        frames.append(frame.convert("P", palette=Image.Palette.ADAPTIVE, colors=256))
    buf = io.BytesIO()
    frames[0].save(
        buf,
        "GIF",
        save_all=True,
        append_images=frames[1:],
        duration=80,
        loop=0,
        optimize=False,
    )
    return buf.getvalue()


@pytest.mark.parametrize("bad_target", [0, TARGET_KB_MIN - 1, TARGET_KB_MAX + 1])
def test_compress_image_rejects_out_of_bounds_target_kb(client, bad_target):
    jpg = _noisy_jpeg_bytes(120, 90)
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("photo.jpg", jpg, "image/jpeg")},
        data={"target_kb": str(bad_target)},
    )
    assert response.status_code == 400
    assert str(TARGET_KB_MIN) in response.json()["detail"]
    assert str(TARGET_KB_MAX) in response.json()["detail"]


def test_compress_image_target_already_met_returns_original(client):
    img = Image.new("RGB", (64, 64), (40, 120, 200))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=75)
    original = buf.getvalue()
    assert len(original) < 50 * 1024

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("tiny.jpg", original, "image/jpeg")},
        data={"target_kb": "50"},
    )
    assert response.status_code == 200
    assert response.content == original
    assert response.headers["x-job-code"] == TARGET_ALREADY_MET
    assert response.headers["x-metadata-stripped"] == "false"
    assert response.headers["x-target-bytes"] == str(50 * 1024)
    assert response.headers["x-target-reached"] == "true"
    assert response.headers["x-original-bytes"] == str(len(original))
    assert response.headers["x-compressed-bytes"] == str(len(original))


def test_compress_image_target_reached_for_jpeg(client):
    original = _noisy_jpeg_bytes(400, 300, quality=95)
    # Pick a target between quality=1 and original size so binary search hits it cleanly.
    target_kb = max(TARGET_KB_MIN, (len(original) // 2) // 1024)
    assert len(original) > target_kb * 1024

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("hero.jpg", original, "image/jpeg")},
        data={"target_kb": str(target_kb)},
    )
    assert response.status_code == 200
    assert len(response.content) <= target_kb * 1024
    assert len(response.content) < len(original)
    assert response.headers["x-target-bytes"] == str(target_kb * 1024)
    assert response.headers["x-target-reached"] == "true"
    assert "x-job-code" not in response.headers
    Image.open(io.BytesIO(response.content)).verify()


def test_compress_image_target_not_reached_returns_smallest(client):
    # Large high-entropy JPEG cannot fit inside 10 KB even at quality=1.
    original = _noisy_jpeg_bytes(900, 900, quality=95)

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("dense.jpg", original, "image/jpeg")},
        data={"target_kb": str(TARGET_KB_MIN)},
    )
    assert response.status_code == 200
    assert len(response.content) <= len(original)
    assert len(response.content) > TARGET_KB_MIN * 1024
    assert response.headers["x-job-code"] == TARGET_NOT_REACHED
    assert response.headers["x-target-bytes"] == str(TARGET_KB_MIN * 1024)
    assert response.headers["x-target-reached"] == "false"
    Image.open(io.BytesIO(response.content)).verify()


def test_compress_image_target_reached_for_png(client):
    original = _gradient_png_bytes(400, 300)
    target_kb = max(TARGET_KB_MIN, (len(original) // 2) // 1024)
    assert len(original) > target_kb * 1024

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("grad.png", original, "image/png")},
        data={"target_kb": str(target_kb)},
    )
    assert response.status_code == 200
    assert len(response.content) <= target_kb * 1024
    assert response.headers["x-target-reached"] == "true"
    Image.open(io.BytesIO(response.content)).verify()


@pytest.mark.parametrize("quality", [15, 55, 85])
def test_compress_image_custom_quality_values(client, quality):
    original = _noisy_jpeg_bytes(240, 180, quality=95)
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("custom.jpg", original, "image/jpeg")},
        data={"quality": str(quality)},
    )
    assert response.status_code == 200
    assert len(response.content) <= len(original)
    assert "x-target-bytes" not in response.headers
    assert "x-target-reached" not in response.headers
    Image.open(io.BytesIO(response.content)).verify()


def test_compress_image_static_gif_roundtrip(client):
    original = _static_gif_bytes(300, 200)
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("banner.gif", original, "image/gif")},
        data={"quality": "40"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/gif"
    assert "compressed_banner.gif" in response.headers["content-disposition"]
    assert len(response.content) <= len(original)
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.format == "GIF"
        assert out.size == (300, 200)


def test_compress_image_animated_gif_preserves_frames(client):
    original = _animated_gif_bytes(200, 150, n_frames=4)
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("spinner.gif", original, "image/gif")},
        data={"quality": "40"},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/gif"
    assert len(response.content) <= len(original)
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.format == "GIF"
        assert getattr(out, "n_frames", 1) == 4


def test_compress_image_animated_gif_target_size_preserves_frames(client):
    original = _animated_gif_bytes(220, 160, n_frames=4)
    target_kb = max(TARGET_KB_MIN, (len(original) // 2) // 1024)
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("anim.gif", original, "image/gif")},
        data={"target_kb": str(target_kb)},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/gif"
    assert len(response.content) <= len(original)
    assert response.headers["x-target-bytes"] == str(target_kb * 1024)
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.format == "GIF"
        assert getattr(out, "n_frames", 1) == 4


def _solid_animated_gif_bytes(width: int, height: int, n_frames: int) -> bytes:
    frames = [
        Image.new("RGB", (width, height), (idx * 13 % 255, 40, 90)).convert(
            "P", palette=Image.Palette.ADAPTIVE, colors=256
        )
        for idx in range(n_frames)
    ]
    buf = io.BytesIO()
    frames[0].save(buf, "GIF", save_all=True, append_images=frames[1:], duration=50, optimize=False)
    return buf.getvalue()


def _palette_animated_gif_bytes(width: int, height: int, n_frames: int) -> bytes:
    frames = [Image.new("P", (width, height), color=(idx % 4)) for idx in range(n_frames)]
    buf = io.BytesIO()
    frames[0].save(
        buf,
        format="GIF",
        save_all=True,
        append_images=frames[1:],
        duration=50,
        loop=0,
        optimize=True,
    )
    return buf.getvalue()


@pytest.mark.parametrize(
    ("endpoint", "form_data"),
    [
        ("/api/v1/image/compress", {"quality": "75"}),
        ("/api/v1/image/compress", {"quality": "85"}),
        ("/api/v1/image/compress", {"quality": "75", "target_kb": "500"}),
        ("/api/v1/image/convert", {"target_format": "gif"}),
    ],
)
def test_animated_gif_over_pixel_budget_is_rejected(client, endpoint, form_data):
    # 80 frames x 1000x1000 = 80 MP summed > 64 MP animated pixel budget.
    original = _palette_animated_gif_bytes(1000, 1000, n_frames=80)
    response = client.post(
        endpoint,
        files={"file": ("anim.gif", original, "image/gif")},
        data=form_data,
    )
    assert response.status_code == 400, response.text
    assert "pixel" in response.json()["detail"].lower()


def test_animated_gif_within_budget_convert_to_gif_succeeds(client):
    original = _animated_gif_bytes(120, 90, n_frames=4)
    response = client.post(
        "/api/v1/image/convert",
        files={"file": ("small-anim.gif", original, "image/gif")},
        data={"target_format": "gif"},
    )
    assert response.status_code == 200, response.text
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.format == "GIF"
        assert getattr(out, "n_frames", 1) == 4


def test_task_helpers_reject_over_budget_animated_gif_without_fallback(tmp_path, monkeypatch):
    from app.tasks import image_tasks

    src = tmp_path / "anim.gif"
    src.write_bytes(_solid_animated_gif_bytes(200, 150, n_frames=4))
    monkeypatch.setattr(image_tasks, "MAX_ANIMATED_IMAGE_PIXELS", 100_000)

    with Image.open(src) as img:
        with pytest.raises(InvalidRequest):
            image_tasks._extract_gif_frames(img)
        with pytest.raises(InvalidRequest):
            image_tasks._encode_gif_bytes(img, None)
        with pytest.raises(InvalidRequest):
            image_tasks._encode_gif_bytes(img, 128)
        with pytest.raises(InvalidRequest):
            image_tasks._save_converted_image(
                img,
                str(tmp_path / "out.gif"),
                "gif",
                quality=None,
                matte_rgb=(255, 255, 255),
            )
        with pytest.raises(InvalidRequest):
            image_tasks._load_all_frames(img)


def test_load_all_frames_stops_when_header_underreports_n_frames(monkeypatch):
    from app.tasks import image_tasks

    class _UnderreportedAnimatedImage:
        format = "GIF"
        is_animated = True
        n_frames = 1
        width = 100
        height = 100

        def __init__(self) -> None:
            self._pos = 0
            self.loaded_frames = 0

        def tell(self) -> int:
            return self._pos

        def seek(self, idx: int) -> None:
            self._pos = idx

        def load(self) -> None:
            self.loaded_frames += 1

    monkeypatch.setattr(image_tasks, "MAX_ANIMATED_IMAGE_FRAMES", 3)
    fake_img = _UnderreportedAnimatedImage()
    with pytest.raises(InvalidRequest, match="frames"):
        image_tasks._load_all_frames(fake_img)
    assert fake_img.loaded_frames == 3


def test_compress_image_task_already_optimized_gif(tmp_path):
    # Tiny 16x16 solid GIF cannot shrink further -> returns original with IMAGE_ALREADY_OPTIMIZED
    img = Image.new("P", (16, 16), 0)
    src = tmp_path / "tiny.gif"
    img.save(src, "GIF", optimize=True)
    original = src.read_bytes()

    result = compress_image_task(str(src), quality=90, original_filename="tiny.gif")
    assert result.data == original
    assert result.output_size == len(original)
    assert result.already_optimized is True
    assert result.notice_code == IMAGE_ALREADY_OPTIMIZED


def test_target_jpeg_runs_fast_probes_and_single_optimize_pass(client, monkeypatch):
    original = _noisy_jpeg_bytes(400, 300, quality=95)
    target_kb = max(TARGET_KB_MIN, (len(original) // 2) // 1024)
    assert len(original) > target_kb * 1024

    save_calls: list[dict] = []
    real_save = Image.Image.save

    def spy_save(self, fp, format=None, **params):
        if format == "JPEG":
            save_calls.append(dict(params))
        return real_save(self, fp, format=format, **params)

    monkeypatch.setattr(Image.Image, "save", spy_save)

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("hero.jpg", original, "image/jpeg")},
        data={"target_kb": str(target_kb)},
    )
    assert response.status_code == 200
    assert len(response.content) <= target_kb * 1024
    assert response.headers["x-target-bytes"] == str(target_kb * 1024)
    assert response.headers["x-target-reached"] == "true"
    assert "x-job-code" not in response.headers

    optimized_calls = [call for call in save_calls if call.get("optimize") is True]
    probe_calls = [call for call in save_calls if call.get("optimize") is False]
    assert len(optimized_calls) == 1
    assert len(probe_calls) >= 1


def test_target_png_runs_fast_probes_and_single_optimize_pass(client, monkeypatch):
    original = _gradient_png_bytes(400, 300)
    target_kb = max(TARGET_KB_MIN, (len(original) // 2) // 1024)
    assert len(original) > target_kb * 1024

    save_calls: list[dict] = []
    real_save = Image.Image.save

    def spy_save(self, fp, format=None, **params):
        if format == "PNG":
            save_calls.append(dict(params))
        return real_save(self, fp, format=format, **params)

    monkeypatch.setattr(Image.Image, "save", spy_save)

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("grad.png", original, "image/png")},
        data={"target_kb": str(target_kb)},
    )
    assert response.status_code == 200
    assert len(response.content) <= target_kb * 1024
    assert response.headers["x-target-bytes"] == str(target_kb * 1024)
    assert response.headers["x-target-reached"] == "true"
    assert "x-job-code" not in response.headers

    optimized_calls = [call for call in save_calls if call.get("optimize") is True]
    probe_calls = [call for call in save_calls if call.get("optimize") is False]
    assert len(optimized_calls) == 1
    assert len(probe_calls) >= 1
    assert all(call.get("compress_level") == 1 for call in probe_calls)


def test_target_non_palettizable_png_runs_single_encode_pass(tmp_path, monkeypatch):
    # Mode "1" is not in _PNG_PALETTE_MODES, so target mode should not repeat 5 identical encodes.
    img = Image.frombytes("1", (640, 480), os.urandom((640 * 480) // 8))
    src = tmp_path / "bilevel.png"
    img.save(src, "PNG", optimize=False, compress_level=0)
    assert src.stat().st_size > 10 * 1024

    save_calls: list[dict] = []
    real_save = Image.Image.save

    def spy_save(self, fp, format=None, **params):
        if format == "PNG":
            save_calls.append(dict(params))
        return real_save(self, fp, format=format, **params)

    monkeypatch.setattr(Image.Image, "save", spy_save)

    result = compress_image_task(
        str(src), quality=75, original_filename="bilevel.png", target_kb=10
    )
    assert result.target_bytes == 10 * 1024
    assert len(save_calls) == 1
    assert save_calls[0].get("optimize") is True


def test_target_animated_gif_runs_fast_probes_and_single_optimize_pass(client, monkeypatch):
    original = _animated_gif_bytes(220, 160, n_frames=4)
    target_kb = max(TARGET_KB_MIN, (len(original) // 2) // 1024)

    save_calls: list[dict] = []
    real_save = Image.Image.save

    def spy_save(self, fp, format=None, **params):
        if format == "GIF":
            save_calls.append(dict(params))
        return real_save(self, fp, format=format, **params)

    monkeypatch.setattr(Image.Image, "save", spy_save)

    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("anim.gif", original, "image/gif")},
        data={"target_kb": str(target_kb)},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/gif"
    assert response.headers["x-target-bytes"] == str(target_kb * 1024)
    with Image.open(io.BytesIO(response.content)) as out:
        assert out.format == "GIF"
        assert getattr(out, "n_frames", 1) == 4

    optimized_calls = [call for call in save_calls if call.get("optimize") is True]
    probe_calls = [call for call in save_calls if call.get("optimize") is False]
    assert len(optimized_calls) == 1
    assert len(probe_calls) >= 1


@pytest.mark.parametrize(
    "kwargs",
    [
        {"quality": 40},
        {"quality": 85},
        {"quality": 75, "target_kb": TARGET_KB_MIN},
    ],
)
def test_over_budget_animated_gif_fails_closed_without_gif_save(tmp_path, monkeypatch, kwargs):
    from app.tasks import image_tasks

    original = _animated_gif_bytes(200, 150, n_frames=4)
    src = tmp_path / "over-budget.gif"
    src.write_bytes(original)
    # Force budget exceeded without allocating >64 MP in unit tests; call the task directly
    # so the HTTP upload gate cannot mask whether the task itself fails closed.
    monkeypatch.setattr(image_tasks, "MAX_ANIMATED_IMAGE_PIXELS", 100_000)

    gif_save_calls: list[dict] = []
    real_save = Image.Image.save

    def spy_save(self, fp, format=None, **params):
        if format == "GIF":
            gif_save_calls.append(dict(params))
        return real_save(self, fp, format=format, **params)

    monkeypatch.setattr(Image.Image, "save", spy_save)

    with pytest.raises(InvalidRequest, match="pixel|megapixel"):
        compress_image_task(str(src), original_filename="over-budget.gif", **kwargs)
    assert gif_save_calls == []


def test_animated_budget_uses_actual_format_not_extension(tmp_path, monkeypatch):
    from app.tasks import image_tasks

    src = tmp_path / "disguised.heic"
    src.write_bytes(_animated_gif_bytes(200, 150, n_frames=4))
    monkeypatch.setattr(image_tasks, "MAX_ANIMATED_IMAGE_PIXELS", 100_000)

    with Image.open(src) as img:
        assert img.format == "GIF"
        with pytest.raises(InvalidRequest):
            image_tasks._validate_animated_budget(img)

    animated = _animated_gif_bytes(200, 150, n_frames=4)
    task_calls = (
        lambda path: image_tasks.resize_image_task(path, width=100),
        lambda path: image_tasks.crop_image_task(path, 0, 0, 50, 50),
        lambda path: image_tasks.rotate_image_task(path, angle=90),
        lambda path: image_tasks.watermark_image_task(path, text="COPY"),
        lambda path: image_tasks.preview_image_task(path),
    )
    for idx, task_call in enumerate(task_calls):
        target = tmp_path / f"disguised-{idx}.heic"
        target.write_bytes(animated)
        with pytest.raises(InvalidRequest):
            task_call(str(target))


def test_target_lossy_marks_reached_when_final_optimize_drops_under_target(tmp_path, monkeypatch):
    from app.tasks import image_tasks

    original = _noisy_jpeg_bytes(200, 150, quality=95)
    src = tmp_path / "edge.jpg"
    src.write_bytes(original)
    target_kb = 10
    target_bytes = target_kb * 1024

    # Fast probes slightly exceed target_bytes even at quality=1, while optimize=True fits.
    def fake_encode(img, ext, quality, optimize=True):
        if not optimize:
            return b"x" * (target_bytes + 50 + quality)
        return b"y" * (target_bytes - 100)

    monkeypatch.setattr(image_tasks, "_encode_lossy_bytes", fake_encode)

    result = compress_image_task(
        str(src), quality=75, original_filename="edge.jpg", target_kb=target_kb
    )
    assert result.target_reached is True
    assert result.notice_code is None
    assert result.output_size == target_bytes - 100
    assert result.data == b"y" * (target_bytes - 100)


def test_target_lossy_keeps_smaller_probe_if_optimize_grows(tmp_path, monkeypatch):
    from app.tasks import image_tasks

    original = _noisy_jpeg_bytes(200, 150, quality=95)
    src = tmp_path / "noregress.jpg"
    src.write_bytes(original)
    target_kb = 10
    target_bytes = target_kb * 1024

    def fake_encode(img, ext, quality, optimize=True):
        if not optimize:
            return b"p" * (target_bytes - 200)
        return b"o" * (target_bytes - 50)

    monkeypatch.setattr(image_tasks, "_encode_lossy_bytes", fake_encode)

    result = compress_image_task(
        str(src), quality=75, original_filename="noregress.jpg", target_kb=target_kb
    )
    assert result.target_reached is True
    assert result.output_size == target_bytes - 200
    assert result.data == b"p" * (target_bytes - 200)


def test_extract_gif_frames_keeps_source_mode_for_memory_budget():
    from app.tasks.image_tasks import _extract_gif_frames

    raw = _animated_gif_bytes(80, 60, n_frames=3)
    with Image.open(io.BytesIO(raw)) as expected:
        expected_modes = []
        for idx in range(3):
            expected.seek(idx)
            expected_modes.append(expected.mode)
    assert expected_modes[0] == "P"

    with Image.open(io.BytesIO(raw)) as img:
        frames, save_meta = _extract_gif_frames(img)
        assert len(frames) == 3
        # Frames keep the exact modes Pillow exposes (no eager RGB/RGBA expansion): palette
        # frames stay at 1 byte/pixel across the whole 64 MP budget.
        assert [frame.mode for frame in frames] == expected_modes
        assert save_meta["save_all"] is True
        for frame in frames:
            frame.close()


@pytest.mark.parametrize(
    ("mode", "filename"),
    [("RGBA", "alpha.png"), ("LA", "gray-alpha.png"), ("P", "palette.png")],
)
def test_target_png_modes_succeed(tmp_path, mode, filename):
    base = Image.effect_noise((320, 240), 60).convert("RGB")
    if mode == "RGBA":
        img = base.convert("RGBA")
    elif mode == "LA":
        img = base.convert("LA")
    else:
        img = base.convert("P", palette=Image.Palette.ADAPTIVE, colors=64)
    src = tmp_path / filename
    img.save(src, "PNG")
    raw_size = src.stat().st_size
    assert raw_size > TARGET_KB_MIN * 1024
    target_kb = max(TARGET_KB_MIN, min(TARGET_KB_MAX, raw_size // 2048))

    result = compress_image_task(
        str(src), quality=75, original_filename=filename, target_kb=target_kb
    )
    assert result.target_bytes == target_kb * 1024
    assert result.output_size > 0
    assert result.download_name == f"compressed_{filename}"


def test_target_static_gif_and_webp_succeed(tmp_path):
    gif = tmp_path / "still.gif"
    gif.write_bytes(_static_gif_bytes(320, 240))
    gif_target_kb = max(TARGET_KB_MIN, gif.stat().st_size // 2048)
    gif_result = compress_image_task(
        str(gif), quality=75, original_filename="still.gif", target_kb=gif_target_kb
    )
    assert gif_result.target_bytes == gif_target_kb * 1024
    assert gif_result.output_size > 0

    webp = tmp_path / "photo.webp"
    buf = io.BytesIO()
    Image.frombytes("RGB", (320, 240), os.urandom(320 * 240 * 3)).save(buf, "WEBP", quality=95)
    webp.write_bytes(buf.getvalue())
    webp_target_kb = max(TARGET_KB_MIN, webp.stat().st_size // 2048)
    webp_result = compress_image_task(
        str(webp), quality=75, original_filename="photo.webp", target_kb=webp_target_kb
    )
    assert webp_result.target_bytes == webp_target_kb * 1024
    assert webp_result.output_size > 0


def test_animated_gif_compress_preserves_frames_and_transparency(tmp_path):
    frames = []
    palette = [0, 0, 0, 200, 40, 40] + [0] * (768 - 6)
    for idx in range(3):
        frame = Image.new("P", (80, 60), 0)
        frame.putpalette(palette)
        for y in range(10, 40):
            for x in range(idx * 10, idx * 10 + 30):
                frame.putpixel((x, y), 1)
        frames.append(frame)
    buf = io.BytesIO()
    frames[0].save(
        buf,
        "GIF",
        save_all=True,
        append_images=frames[1:],
        duration=80,
        loop=0,
        transparency=0,
        disposal=2,
    )
    src = tmp_path / "anim.gif"
    src.write_bytes(buf.getvalue())

    artifact = compress_image_task(str(src), quality=60, original_filename="anim.gif")
    with Image.open(io.BytesIO(artifact.data)) as out:
        assert out.format == "GIF"
        assert getattr(out, "n_frames", 1) == 3
        assert out.info.get("loop") == 0
        out.seek(0)
        rgba = out.convert("RGBA")
        assert rgba.getpixel((0, 0))[3] == 0
        assert rgba.getpixel((5, 20))[3] == 255


@pytest.mark.parametrize(
    ("optimized", "best_meeting", "smallest", "target_bytes", "expected_best", "expected_smallest"),
    [
        # Existing best_meeting: strict `<` replaces only when strictly smaller.
        (b"o" * 4, b"b" * 5, b"s" * 5, 10, b"o" * 4, b"s" * 5),
        (b"o" * 5, b"b" * 5, b"s" * 5, 10, b"b" * 5, b"s" * 5),
        (b"o" * 6, b"b" * 5, b"s" * 5, 10, b"b" * 5, b"s" * 5),
        # No best_meeting and no smallest: initializes smallest; `<=` promotes exact target tie.
        (b"o" * 10, None, None, 10, b"o" * 10, b"o" * 10),
        (b"o" * 11, None, None, 10, None, b"o" * 11),
        # No best_meeting with existing smallest: strict `<` for smallest, `<=` for target_bytes.
        (b"o" * 12, None, b"s" * 12, 10, None, b"s" * 12),
        (b"o" * 13, None, b"s" * 12, 10, None, b"s" * 12),
        (b"o" * 11, None, b"s" * 12, 10, None, b"o" * 11),
        (b"o" * 10, None, b"s" * 12, 10, b"o" * 10, b"o" * 10),
        # Equal-size tie with smallest at exact target keeps existing smallest, sets best_meeting.
        (b"o" * 10, None, b"s" * 10, 10, b"o" * 10, b"s" * 10),
    ],
)
def test_update_optimized_candidate_tie_breaking(
    optimized, best_meeting, smallest, target_bytes, expected_best, expected_smallest
):
    from app.tasks.image_tasks import _update_optimized_candidate

    new_best, new_smallest = _update_optimized_candidate(
        optimized, best_meeting, smallest, target_bytes
    )
    assert new_best == expected_best
    assert new_smallest == expected_smallest


def test_compress_image_artifact_cleanup_paths_and_download_name(tmp_path):
    # 1. Target already met (use_original fallback)
    img = Image.new("RGB", (64, 64), (40, 120, 200))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=75)
    small_bytes = buf.getvalue()

    src_target = tmp_path / "tiny.jpg"
    src_target.write_bytes(small_bytes)
    res_target = compress_image_task(
        str(src_target), quality=75, original_filename="photo.jpg", target_kb=50
    )
    assert res_target.artifact is not None
    assert res_target.artifact.cleanup_paths == (res_target.artifact.path,)
    assert res_target.download_name == "compressed_photo.jpg"
    assert res_target.artifact.download_name == "compressed_photo.jpg"
    assert res_target.notice_code == TARGET_ALREADY_MET
    assert not src_target.exists()
    res_target.artifact.cleanup()
    assert not os.path.exists(res_target.artifact.path)

    # 2. Preset mode compression
    src_preset = tmp_path / "noisy.jpg"
    src_preset.write_bytes(_noisy_jpeg_bytes(240, 180, quality=95))
    res_preset = compress_image_task(str(src_preset), quality=40, original_filename="photo.jpg")
    assert res_preset.artifact is not None
    assert res_preset.artifact.cleanup_paths == (res_preset.artifact.path,)
    assert res_preset.download_name == "compressed_photo.jpg"
    assert res_preset.notice_code is None
    assert not src_preset.exists()
    res_preset.artifact.cleanup()
    assert list(tmp_path.iterdir()) == []


def test_compress_image_failed_os_replace_cleans_up_temp_files(tmp_path, monkeypatch):
    import app.tasks.image_tasks as image_tasks

    # Noisy low-quality JPEG re-encoded at quality=95 grows, triggering the preset fallback.
    src = tmp_path / "already_opt.jpg"
    src.write_bytes(_noisy_jpeg_bytes(200, 150, quality=20))

    def failing_replace(src_path, dst_path):
        raise OSError("simulated replace failure")

    monkeypatch.setattr(image_tasks.os, "replace", failing_replace)

    with pytest.raises(InvalidRequest):
        compress_image_task(str(src), quality=95, original_filename="photo.jpg")

    assert list(tmp_path.iterdir()) == []
