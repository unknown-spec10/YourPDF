"""Direct checks for the shared image-free PyMuPDF text extraction helpers."""

from __future__ import annotations

import pymupdf

from app.tasks.pdf import pymupdf_text


class _FakePage:
    def __init__(self) -> None:
        self.calls: list[tuple[str, bool, int]] = []

    def get_text(self, mode: str, *, sort: bool = False, flags: int = 0) -> dict:
        self.calls.append((mode, sort, flags))
        return {}


def test_text_helpers_clear_preserve_images_and_forward_sort():
    page = _FakePage()

    assert pymupdf_text.extract_text_dict(page, sort=True) == {}
    assert pymupdf_text.extract_text_rawdict(page) == {}

    dict_call, rawdict_call = page.calls
    assert dict_call[0] == "dict"
    assert dict_call[1] is True
    assert dict_call[2] & pymupdf.TEXT_PRESERVE_IMAGES == 0
    assert rawdict_call[0] == "rawdict"
    assert rawdict_call[1] is False
    assert rawdict_call[2] & pymupdf.TEXT_PRESERVE_IMAGES == 0
