from __future__ import annotations

import io
import os

import pytest
from PIL import Image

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


def test_animated_gif_over_total_pixel_budget_rejected_at_gate(client):
    # 17 frames x 2000x2000 = 68 MP summed > 64 MP animated pixel budget: rejected at the
    # upload gate with HTTP 400 before any multi-frame encoding runs.
    original = _solid_animated_gif_bytes(2000, 2000, n_frames=17)
    response = client.post(
        "/api/v1/image/compress",
        files={"file": ("big-anim.gif", original, "image/gif")},
        data={"quality": "40"},
    )
    assert response.status_code == 400
    assert "total pixels" in response.json()["detail"].lower()


def test_encode_gif_bytes_uses_streamed_fallback_when_extraction_budget_exceeded(
    tmp_path, monkeypatch
):
    from app.tasks import image_tasks

    src = tmp_path / "anim.gif"
    src.write_bytes(_solid_animated_gif_bytes(200, 150, n_frames=4))
    monkeypatch.setattr(image_tasks, "MAX_GATE_DECODE_PIXELS", 100_000)
    with Image.open(src) as img:
        encoded = image_tasks._encode_gif_bytes(img, 128)
    with Image.open(io.BytesIO(encoded)) as out:
        assert out.format == "GIF"
        assert getattr(out, "n_frames", 1) == 4


def test_extract_gif_frames_raises_over_lowered_pixel_budget(tmp_path, monkeypatch):
    from app.tasks import image_tasks

    src = tmp_path / "anim.gif"
    src.write_bytes(_solid_animated_gif_bytes(200, 150, n_frames=4))
    monkeypatch.setattr(image_tasks, "MAX_GATE_DECODE_PIXELS", 100_000)
    with Image.open(src) as img:
        with pytest.raises(image_tasks._GifFrameBudgetExceeded):
            image_tasks._extract_gif_frames(img)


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
