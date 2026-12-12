"""Regression tests for shared chunked rasterization across PDF, DOCX, and PPTX tasks."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from unittest.mock import patch

import pytest
from pdf2image.exceptions import PDFInfoNotInstalledError
from PIL import Image
from pypdf import PdfWriter

from app.config import settings
from app.errors import InvalidRequest
from app.limits import RenderBudgetExceeded
from app.tasks import office_tasks
from app.tasks.pdf import rasterise


def _write_blank_pdf(path: Path, num_pages: int) -> Path:
    writer = PdfWriter()
    for _ in range(num_pages):
        writer.add_blank_page(width=200, height=200)
    with open(path, "wb") as handle:
        writer.write(handle)
    return path


class _TrackedImage:
    """Thin wrapper around a real PIL Image that tracks close() calls and live peak count."""

    def __init__(self, page_num: int, tracker: dict):
        self._img = Image.new("RGB", (8, 8), (page_num % 256, 40, 80))
        self.page_num = page_num
        self.closed = False
        self.close_calls = 0
        self._tracker = tracker
        tracker["created"].append(self)
        tracker["live"] += 1
        tracker["peak_live"] = max(tracker["peak_live"], tracker["live"])

    def save(self, fp, format=None, **kwargs):
        self._img.save(fp, format=format, **kwargs)

    def close(self):
        self.close_calls += 1
        if not self.closed:
            self.closed = True
            self._tracker["live"] -= 1
            self._img.close()


def _make_mock_convert():
    calls: list[tuple[int | None, int | None]] = []
    tracker: dict = {"created": [], "live": 0, "peak_live": 0}

    def fake_convert(pdf_path, dpi=150, first_page=None, last_page=None, **kwargs):
        calls.append((first_page, last_page))
        assert first_page is not None and last_page is not None, (
            "convert_from_path must always be called with explicit chunk bounds"
        )
        return [_TrackedImage(p, tracker) for p in range(first_page, last_page + 1)]

    return fake_convert, calls, tracker


def _prepare_office_inputs(tmp_path: Path, ext: str, num_pages: int) -> tuple[Path, Path]:
    src = tmp_path / f"source.{ext}"
    src.write_bytes(b"office-placeholder")
    converted_pdf = _write_blank_pdf(tmp_path / "converted.pdf", num_pages)
    return src, converted_pdf


@pytest.mark.parametrize(
    ("task_fn", "ext", "orig_name", "expected_download", "entry_prefix"),
    [
        (office_tasks.docx_to_images_task, "docx", "report.docx", "images_report.zip", "page"),
        (office_tasks.pptx_to_images_task, "pptx", "deck.pptx", "slides_deck.zip", "slide"),
    ],
)
def test_office_range_1_to_25_uses_three_chunks_and_closes_every_image(
    tmp_path: Path, monkeypatch, task_fn, ext, orig_name, expected_download, entry_prefix
):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    src, converted_pdf = _prepare_office_inputs(tmp_path, ext, 25)
    fake_convert, calls, tracker = _make_mock_convert()

    with (
        patch.object(office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)),
        patch.object(rasterise, "convert_from_path", side_effect=fake_convert),
    ):
        artifact = task_fn(str(src), "png", 150, original_filename=orig_name, pages="1-25")
        data, download_name = artifact

    assert calls == [(1, 10), (11, 20), (21, 25)]
    assert len(tracker["created"]) == 25
    assert all(img.close_calls == 1 for img in tracker["created"])
    assert tracker["live"] == 0
    assert tracker["peak_live"] <= 10
    assert download_name == expected_download

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.namelist() == [f"{entry_prefix}_{i}.png" for i in range(1, 26)]

    artifact.cleanup()
    assert not src.exists()
    assert not converted_pdf.exists()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("kind", ["pdf", "docx", "pptx"])
def test_pages_all_on_25_page_pdf_uses_three_chunked_calls(tmp_path: Path, monkeypatch, kind):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    monkeypatch.setattr(rasterise, "ensure_tmp_dir", lambda: str(tmp_path))
    fake_convert, calls, tracker = _make_mock_convert()

    if kind == "pdf":
        src = _write_blank_pdf(tmp_path / "doc.pdf", 25)
        with patch.object(rasterise, "convert_from_path", side_effect=fake_convert):
            artifact = rasterise.pdf_to_images_task(
                str(src), "png", 150, original_filename="doc.pdf", pages="all"
            )
            data, download_name = artifact
        expected_prefix = "page"
        assert download_name == "images_doc.zip"
    elif kind == "docx":
        src, converted_pdf = _prepare_office_inputs(tmp_path, "docx", 25)
        with (
            patch.object(
                office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)
            ),
            patch.object(rasterise, "convert_from_path", side_effect=fake_convert),
        ):
            artifact = office_tasks.docx_to_images_task(
                str(src), "png", 150, original_filename="doc.docx", pages="all"
            )
            data, download_name = artifact
        expected_prefix = "page"
        assert download_name == "images_doc.zip"
    else:
        src, converted_pdf = _prepare_office_inputs(tmp_path, "pptx", 25)
        with (
            patch.object(
                office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)
            ),
            patch.object(rasterise, "convert_from_path", side_effect=fake_convert),
        ):
            artifact = office_tasks.pptx_to_images_task(
                str(src), "png", 150, original_filename="deck.pptx", pages="all"
            )
            data, download_name = artifact
        expected_prefix = "slide"
        assert download_name == "slides_deck.zip"

    assert calls == [(1, 10), (11, 20), (21, 25)]
    assert len(tracker["created"]) == 25
    assert all(img.close_calls == 1 for img in tracker["created"])
    assert tracker["peak_live"] <= 10
    assert tracker["live"] == 0

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.namelist() == [f"{expected_prefix}_{i}.png" for i in range(1, 26)]
    artifact.cleanup()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("kind", "entry_prefix"),
    [
        ("pdf", "page"),
        ("docx", "page"),
        ("pptx", "slide"),
    ],
)
def test_sparse_selection_renders_only_selected_pages_with_exact_names(
    tmp_path: Path, monkeypatch, kind, entry_prefix
):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    monkeypatch.setattr(rasterise, "ensure_tmp_dir", lambda: str(tmp_path))
    fake_convert, calls, tracker = _make_mock_convert()

    if kind == "pdf":
        src = _write_blank_pdf(tmp_path / "sparse.pdf", 25)
        with patch.object(rasterise, "convert_from_path", side_effect=fake_convert):
            artifact = rasterise.pdf_to_images_task(
                str(src), "png", 150, original_filename="sparse.pdf", pages="1, 15, 20-21"
            )
            data, _ = artifact
    elif kind == "docx":
        src, converted_pdf = _prepare_office_inputs(tmp_path, "docx", 25)
        with (
            patch.object(
                office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)
            ),
            patch.object(rasterise, "convert_from_path", side_effect=fake_convert),
        ):
            artifact = office_tasks.docx_to_images_task(
                str(src), "png", 150, original_filename="sparse.docx", pages="1, 15, 20-21"
            )
            data, _ = artifact
    else:
        src, converted_pdf = _prepare_office_inputs(tmp_path, "pptx", 25)
        with (
            patch.object(
                office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)
            ),
            patch.object(rasterise, "convert_from_path", side_effect=fake_convert),
        ):
            artifact = office_tasks.pptx_to_images_task(
                str(src), "png", 150, original_filename="sparse.pptx", pages="1, 15, 20-21"
            )
            data, _ = artifact

    assert calls == [(1, 1), (15, 15), (20, 21)]
    assert len(tracker["created"]) == 4
    assert all(img.close_calls == 1 for img in tracker["created"])
    assert tracker["live"] == 0

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.namelist() == [
            f"{entry_prefix}_1.png",
            f"{entry_prefix}_15.png",
            f"{entry_prefix}_20.png",
            f"{entry_prefix}_21.png",
        ]
    artifact.cleanup()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("task_fn", "ext", "orig_name", "expected_download"),
    [
        (office_tasks.docx_to_images_task, "docx", "memo.docx", "image_memo.png"),
        (office_tasks.pptx_to_images_task, "pptx", "pitch.pptx", "slide_pitch.png"),
    ],
)
def test_single_page_selection_returns_image_and_cleans_temp_files(
    tmp_path: Path, monkeypatch, task_fn, ext, orig_name, expected_download
):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    src, converted_pdf = _prepare_office_inputs(tmp_path, ext, 10)
    fake_convert, calls, tracker = _make_mock_convert()

    with (
        patch.object(office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)),
        patch.object(rasterise, "convert_from_path", side_effect=fake_convert),
    ):
        artifact = task_fn(str(src), "png", 150, original_filename=orig_name, pages="3")
        data, download_name = artifact

    assert calls == [(3, 3)]
    assert download_name == expected_download
    assert not zipfile.is_zipfile(io.BytesIO(data))
    with Image.open(io.BytesIO(data)) as rendered:
        assert rendered.format == "PNG"
    assert len(tracker["created"]) == 1
    assert tracker["created"][0].close_calls == 1
    artifact.cleanup()
    assert not src.exists()
    assert not converted_pdf.exists()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("task_fn", "ext", "expected_unit"),
    [
        (office_tasks.docx_to_images_task, "docx", "pages"),
        (office_tasks.pptx_to_images_task, "pptx", "slides"),
    ],
)
def test_render_budget_checked_before_poppler_and_cleans_up_on_failure(
    tmp_path: Path, monkeypatch, task_fn, ext, expected_unit
):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    monkeypatch.setattr(settings, "max_render_pages", 5)
    src, converted_pdf = _prepare_office_inputs(tmp_path, ext, 10)

    with (
        patch.object(office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)),
        patch.object(rasterise, "convert_from_path") as mock_convert,
    ):
        with pytest.raises(RenderBudgetExceeded) as excinfo:
            task_fn(str(src), "png", 150, original_filename=f"big.{ext}", pages="1-6")

    assert expected_unit in str(excinfo.value)
    assert "6" in str(excinfo.value)
    mock_convert.assert_not_called()
    assert not src.exists()
    assert not converted_pdf.exists()
    assert list(tmp_path.iterdir()) == []


def test_temp_files_deleted_and_error_translated_on_poppler_failure(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    src, converted_pdf = _prepare_office_inputs(tmp_path, "docx", 5)

    with (
        patch.object(office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)),
        patch.object(rasterise, "convert_from_path", side_effect=RuntimeError("poppler crash")),
    ):
        with pytest.raises(InvalidRequest):
            office_tasks.docx_to_images_task(str(src), "png", 150, pages="1-3")

    assert not src.exists()
    assert not converted_pdf.exists()
    assert list(tmp_path.iterdir()) == []


def test_pdfinfo_not_installed_error_propagates_unchanged(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(office_tasks, "ensure_tmp_dir", lambda: str(tmp_path))
    src, converted_pdf = _prepare_office_inputs(tmp_path, "pptx", 3)

    with (
        patch.object(office_tasks, "_convert_docx_or_pptx_to_pdf", return_value=str(converted_pdf)),
        patch.object(
            rasterise, "convert_from_path", side_effect=PDFInfoNotInstalledError("missing poppler")
        ),
    ):
        with pytest.raises(PDFInfoNotInstalledError):
            office_tasks.pptx_to_images_task(str(src), "png", 150, pages="1")

    assert not src.exists()
    assert not converted_pdf.exists()
    assert list(tmp_path.iterdir()) == []


def test_missing_input_raises_file_not_found(tmp_path: Path):
    missing = str(tmp_path / "does-not-exist.docx")
    with pytest.raises(FileNotFoundError):
        office_tasks.docx_to_images_task(missing, "png", 150)
    with pytest.raises(FileNotFoundError):
        office_tasks.pptx_to_images_task(missing, "png", 150)
