"""Unit tests for shared PyMuPDF document save and scrub helpers."""

from __future__ import annotations

import io
from pathlib import Path

import pymupdf

from app.tasks.pdf.pymupdf_io import save_document, scrub_document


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


def test_save_document_to_output_path_with_default_deflate_images():
    doc = _FakeDoc()
    result = save_document(
        doc,
        output_path="/tmp/out.pdf",
        signatures_invalidated=True,
    )

    assert result == {"signatures_invalidated": True}
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert target == "/tmp/out.pdf"
    assert kwargs == {
        "garbage": 4,
        "deflate": True,
        "deflate_images": True,
        "clean": True,
    }


def test_save_document_to_output_path_omits_deflate_images_when_none():
    doc = _FakeDoc()
    result = save_document(
        doc,
        output_path="/tmp/out.pdf",
        signatures_invalidated=False,
        deflate_images=None,
    )

    assert result == {"signatures_invalidated": False}
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert target == "/tmp/out.pdf"
    assert "deflate_images" not in kwargs
    assert kwargs == {
        "garbage": 4,
        "deflate": True,
        "clean": True,
    }


def test_save_document_to_output_path_passes_explicit_false_and_custom_flags():
    doc = _FakeDoc()
    result = save_document(
        doc,
        output_path="/tmp/out.pdf",
        signatures_invalidated=False,
        garbage=1,
        deflate=True,
        deflate_images=False,
        clean=False,
    )

    assert result == {"signatures_invalidated": False}
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert target == "/tmp/out.pdf"
    assert kwargs == {
        "garbage": 1,
        "deflate": True,
        "deflate_images": False,
        "clean": False,
    }


def test_save_document_to_bytes_with_deflate_images_true():
    doc = _FakeDoc(b"%PDF-1.7\nmemory")
    result = save_document(
        doc,
        output_path=None,
        signatures_invalidated=True,
        deflate_images=True,
    )

    assert result == b"%PDF-1.7\nmemory"
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert isinstance(target, io.BytesIO)
    assert kwargs == {
        "garbage": 4,
        "deflate": True,
        "deflate_images": True,
        "clean": True,
    }


def test_save_document_to_bytes_omits_deflate_images_when_none():
    doc = _FakeDoc(b"%PDF-1.7\nflatten")
    result = save_document(
        doc,
        output_path=None,
        signatures_invalidated=False,
        deflate_images=None,
    )

    assert result == b"%PDF-1.7\nflatten"
    assert len(doc.save_calls) == 1
    target, kwargs = doc.save_calls[0]
    assert isinstance(target, io.BytesIO)
    assert "deflate_images" not in kwargs
    assert kwargs == {
        "garbage": 4,
        "deflate": True,
        "clean": True,
    }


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
            deflate_images=True,
        )
        assert file_result == {"signatures_invalidated": False}
        assert out_file.read_bytes().startswith(b"%PDF-")

        mem_result = save_document(
            doc,
            output_path=None,
            signatures_invalidated=True,
            deflate_images=False,
        )
        assert isinstance(mem_result, bytes)
        assert mem_result.startswith(b"%PDF-")
    finally:
        doc.close()


def test_engine_callers_pass_intended_deflate_images(tmp_path, monkeypatch):
    """Each worker engine must keep its intentional deflate_images flag (or legacy omit)."""
    import pymupdf

    from app.tasks.pdf.edit import engine as edit_engine
    from app.tasks.pdf.flatten import engine as flatten_engine
    from app.tasks.pdf.metadata import engine as metadata_engine
    from app.tasks.pdf.redact import engine as redact_engine

    pdf_path = tmp_path / "input.pdf"
    doc = pymupdf.open()
    doc.new_page(width=200, height=200).insert_text((36, 72), "engine caller test")
    doc.save(str(pdf_path))
    doc.close()

    calls: list[dict[str, object]] = []

    def spy_save_document(doc_arg, **kwargs):
        calls.append({"doc": doc_arg, **kwargs})
        if kwargs["output_path"] is not None:
            Path(kwargs["output_path"]).write_bytes(b"%PDF-1.7\nsaved")
            return {"signatures_invalidated": kwargs["signatures_invalidated"]}
        return b"%PDF-1.7\nmemory"

    for module in (flatten_engine, metadata_engine, redact_engine, edit_engine):
        monkeypatch.setattr(module, "save_document", spy_save_document)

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

    by_output = {str(call["output_path"]): call for call in calls}
    assert by_output[str(tmp_path / "flat.pdf")]["deflate_images"] is False
    assert by_output[str(tmp_path / "scrub.pdf")]["deflate_images"] is False
    assert by_output[str(tmp_path / "edit-metadata.pdf")]["deflate_images"] is False
    assert by_output[str(tmp_path / "redacted.pdf")]["deflate_images"] is True
    assert by_output[str(tmp_path / "edited.pdf")]["deflate_images"] is False
    # Edit PDF and Flatten now intentionally use the light save flags (#291).
    for key in (str(tmp_path / "flat.pdf"), str(tmp_path / "edited.pdf")):
        call = by_output[key]
        assert call["garbage"] == 1
        assert call["clean"] is False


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
