"""Unit tests for shared PyMuPDF document save and scrub helpers."""

from __future__ import annotations

import io
from pathlib import Path

import pymupdf
import pytest

from app.tasks.pdf.pymupdf_io import SAVE_PROFILES, save_document, scrub_document


class _FakeDoc:
    def __init__(self, payload: bytes = b"%PDF-1.7\nfake") -> None:
        self.payload = payload
        self.save_calls: list[tuple[object, dict[str, object]]] = []
        self.scrub_calls: list[dict[str, object]] = []

    def save(self, target, **kwargs) -> None:
        self.save_calls.append((target, kwargs))
        if isinstance(target, io.BytesIO):
            target.write(self.payload)

    def scrub(self, **kwargs) -> None:
        self.scrub_calls.append(kwargs)


@pytest.mark.parametrize(
    ("profile", "expected_kwargs"),
    [
        (
            "light",
            {
                "garbage": 1,
                "deflate": True,
                "deflate_images": False,
                "clean": False,
            },
        ),
        (
            "scrub",
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": False,
                "clean": True,
            },
        ),
        (
            "redact",
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": True,
                "clean": True,
            },
        ),
    ],
)
def test_save_document_to_output_path_by_profile(profile, expected_kwargs):
    doc = _FakeDoc()
    result = save_document(
        doc,
        output_path="/tmp/out.pdf",
        signatures_invalidated=True,
        profile=profile,
    )

    assert result == {"signatures_invalidated": True}
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert target == "/tmp/out.pdf"
    assert kwargs == expected_kwargs


@pytest.mark.parametrize(
    ("profile", "expected_kwargs"),
    [
        (
            "light",
            {
                "garbage": 1,
                "deflate": True,
                "deflate_images": False,
                "clean": False,
            },
        ),
        (
            "scrub",
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": False,
                "clean": True,
            },
        ),
        (
            "redact",
            {
                "garbage": 4,
                "deflate": True,
                "deflate_images": True,
                "clean": True,
            },
        ),
    ],
)
def test_save_document_to_bytes_by_profile(profile, expected_kwargs):
    doc = _FakeDoc(b"%PDF-1.7\nmemory")
    result = save_document(
        doc,
        output_path=None,
        signatures_invalidated=False,
        profile=profile,
    )

    assert result == b"%PDF-1.7\nmemory"
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert isinstance(target, io.BytesIO)
    assert kwargs == expected_kwargs


def test_save_document_requires_explicit_valid_profile():
    doc = _FakeDoc()

    with pytest.raises(TypeError, match="profile"):
        save_document(
            doc,
            output_path="/tmp/out.pdf",
            signatures_invalidated=False,
        )

    with pytest.raises(TypeError):
        save_document(
            doc,
            output_path="/tmp/out.pdf",
            signatures_invalidated=False,
            profile="light",
            garbage=1,
        )

    for bad_profile in ("fast", "", None, 123):
        with pytest.raises(ValueError, match="Unknown save profile"):
            save_document(
                doc,
                output_path="/tmp/out.pdf",
                signatures_invalidated=False,
                profile=bad_profile,  # type: ignore[arg-type]
            )

    assert doc.save_calls == []


def test_save_profiles_are_immutable():
    assert set(SAVE_PROFILES) == {"light", "scrub", "redact"}
    with pytest.raises(TypeError):
        SAVE_PROFILES["custom"] = {}  # type: ignore[index]
    with pytest.raises(TypeError):
        SAVE_PROFILES["light"]["garbage"] = 4  # type: ignore[index]


def test_save_document_round_trip_with_real_pymupdf_document(tmp_path):
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=200, height=200)
        page.insert_text((36, 72), "pymupdf_io test")

        out_file = tmp_path / "saved.pdf"
        file_result = save_document(
            doc,
            output_path=str(out_file),
            signatures_invalidated=False,
            profile="redact",
        )
        assert file_result == {"signatures_invalidated": False}
        assert out_file.read_bytes().startswith(b"%PDF-")

        mem_result = save_document(
            doc,
            output_path=None,
            signatures_invalidated=True,
            profile="light",
        )
        assert isinstance(mem_result, bytes)
        assert mem_result.startswith(b"%PDF-")
    finally:
        doc.close()


def test_engine_callers_pass_intended_save_profiles(tmp_path, monkeypatch):
    """Every PyMuPDF worker engine must declare its explicit profile and emit exact save flags."""
    from app.tasks.pdf.bookmarks import engine as bookmarks_engine
    from app.tasks.pdf.edit import engine as edit_engine
    from app.tasks.pdf.flatten import engine as flatten_engine
    from app.tasks.pdf.metadata import engine as metadata_engine
    from app.tasks.pdf.nup import engine as nup_engine
    from app.tasks.pdf.redact import engine as redact_engine

    pdf_path = tmp_path / "input.pdf"
    doc = pymupdf.open()
    doc.new_page(width=200, height=200).insert_text((36, 72), "engine caller test")
    doc.save(str(pdf_path))
    doc.close()

    calls: list[dict[str, object]] = []

    class _SpyDocProxy:
        def __init__(self, real_doc) -> None:
            self._real_doc = real_doc
            self.save_kwargs: dict[str, object] | None = None

        def save(self, target, **kwargs) -> None:
            self.save_kwargs = dict(kwargs)
            self._real_doc.save(target, **kwargs)

    def spy_save_document(doc_arg, *, output_path, signatures_invalidated, profile):
        proxy = _SpyDocProxy(doc_arg)
        result = save_document(
            proxy,
            output_path=output_path,
            signatures_invalidated=signatures_invalidated,
            profile=profile,
        )
        calls.append(
            {
                "output_path": output_path,
                "signatures_invalidated": signatures_invalidated,
                "profile": profile,
                "save_kwargs": proxy.save_kwargs,
            }
        )
        return result

    for module in (
        bookmarks_engine,
        edit_engine,
        flatten_engine,
        metadata_engine,
        nup_engine,
        redact_engine,
    ):
        monkeypatch.setattr(module, "save_document", spy_save_document)

    bookmarks_engine.apply_bookmarks(
        str(pdf_path),
        bookmarks=[{"level": 1, "title": "Chapter 1", "page": 1}],
        output_path=str(tmp_path / "bookmarked.pdf"),
    )
    flatten_engine.flatten_pdf(str(pdf_path), output_path=str(tmp_path / "flat.pdf"))
    metadata_engine.apply_metadata(
        str(pdf_path),
        mode="scrub",
        standard_fields={},
        custom_fields={},
        output_path=str(tmp_path / "scrub.pdf"),
    )
    metadata_engine.apply_metadata(
        str(pdf_path),
        mode="edit",
        standard_fields={"title": "Edited"},
        custom_fields={},
        output_path=str(tmp_path / "edit-metadata.pdf"),
    )
    nup_engine.nup_pdf(
        str(pdf_path),
        pages_per_sheet=2,
        output_path=str(tmp_path / "nup.pdf"),
    )
    redact_engine.apply_redactions(
        str(pdf_path),
        redactions=[{"page": 0, "x0": 0.1, "y0": 0.1, "x1": 0.2, "y1": 0.2}],
        strip_metadata=False,
        fill_color="#000000",
        output_path=str(tmp_path / "redacted.pdf"),
    )
    saved = edit_engine.apply_edits(
        str(pdf_path),
        annotations=[],
        form_updates=[],
        output_path=str(tmp_path / "edited.pdf"),
    )
    assert saved["annotations_applied"] == 0
    assert saved["forms_updated"] == 0

    light_flags = {
        "garbage": 1,
        "deflate": True,
        "deflate_images": False,
        "clean": False,
    }
    scrub_flags = {
        "garbage": 4,
        "deflate": True,
        "deflate_images": False,
        "clean": True,
    }
    redact_flags = {
        "garbage": 4,
        "deflate": True,
        "deflate_images": True,
        "clean": True,
    }

    expected = {
        str(tmp_path / "bookmarked.pdf"): ("light", light_flags),
        str(tmp_path / "edited.pdf"): ("light", light_flags),
        str(tmp_path / "flat.pdf"): ("light", light_flags),
        str(tmp_path / "edit-metadata.pdf"): ("light", light_flags),
        str(tmp_path / "nup.pdf"): ("light", light_flags),
        str(tmp_path / "scrub.pdf"): ("scrub", scrub_flags),
        str(tmp_path / "redacted.pdf"): ("redact", redact_flags),
    }

    by_output = {str(call["output_path"]): call for call in calls}
    assert set(by_output) == set(expected)
    for output_key, (expected_profile, expected_flags) in expected.items():
        call = by_output[output_key]
        assert call["profile"] == expected_profile
        assert call["save_kwargs"] == expected_flags
        assert Path(output_key).read_bytes().startswith(b"%PDF-")


def test_scrub_document_passes_all_nine_flags():
    doc = _FakeDoc()
    result = scrub_document(doc)

    assert result is None
    assert doc.scrub_calls == [
        {
            "metadata": True,
            "xml_metadata": True,
            "javascript": True,
            "embedded_files": True,
            "thumbnails": True,
            "hidden_text": False,
            "remove_links": False,
            "reset_fields": False,
            "redactions": False,
        }
    ]
