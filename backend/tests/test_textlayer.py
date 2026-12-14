"""Unit tests for per-page text-layer detection and its plain-text fast path."""

from __future__ import annotations

import io

import pymupdf
from PIL import Image

from app.tasks.pdf import textlayer


def _sample_png() -> bytes:
    img = Image.new("RGB", (48, 48), (180, 40, 40))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_page_is_scanned_skips_texttrace_on_digital_page(monkeypatch):
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_text((72, 72), "Digital selectable text", fontsize=14)

        def fail_texttrace(*args, **kwargs):
            raise AssertionError("get_texttrace must not be called on a digital page")

        monkeypatch.setattr(pymupdf.Page, "get_texttrace", fail_texttrace)

        assert textlayer.page_is_scanned(page) is False
    finally:
        doc.close()


def test_page_is_scanned_skips_texttrace_on_ocr_layer_page(monkeypatch):
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_image(page.rect, stream=_sample_png())
        # render_mode=3 writes an invisible OCR text layer (texttrace span type == 3).
        page.insert_text((72, 72), "Invisible OCR text layer", fontsize=14, render_mode=3)

        assert textlayer.page_text_flags(page) == (False, True)

        def fail_texttrace(*args, **kwargs):
            raise AssertionError("get_texttrace must not be called on an OCR-layered page")

        monkeypatch.setattr(pymupdf.Page, "get_texttrace", fail_texttrace)

        assert textlayer.page_is_scanned(page) is False
    finally:
        doc.close()


def test_page_is_scanned_detects_blank_and_image_only_scans():
    doc = pymupdf.open()
    try:
        doc.new_page(width=400, height=400)
        image_only = doc.new_page(width=400, height=400)
        image_only.insert_image(image_only.rect, stream=_sample_png())

        assert textlayer.page_is_scanned(doc[0]) is True
        assert textlayer.page_is_scanned(doc[1]) is True
    finally:
        doc.close()


def test_page_is_scanned_falls_back_to_text_flags_for_whitespace_only_layer():
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=400, height=400)
        page.insert_text((72, 72), "   ", fontsize=14)

        assert (page.get_text("text") or "").strip() == ""
        assert textlayer.page_text_flags(page) == (True, False)
        assert textlayer.page_is_scanned(page) is False
    finally:
        doc.close()
