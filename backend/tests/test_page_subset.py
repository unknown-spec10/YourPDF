"""Unit tests for the shared PDF page-subset context manager and converter budget parity."""

from __future__ import annotations

import dataclasses
import io
from pathlib import Path

import pytest
from pypdf import PdfReader, PdfWriter
from reportlab.pdfgen import canvas

from app.config import settings
from app.errors import InvalidRequest
from app.limits import LimitExceeded, SourceBudgetExceeded
from app.tasks.pdf.page_subset import PageSubsetSelection, select_pdf_pages


def _make_numbered_pdf(pages: int, *, page_size: tuple[float, float] = (612, 792)) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=page_size)
    for idx in range(1, pages + 1):
        c.setFont("Helvetica", 14)
        c.drawString(72, 700, f"Page {idx} Marker")
        c.showPage()
    c.save()
    return buf.getvalue()


def _make_blank_pdf(pages: int, *, width: float = 200, height: float = 200) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=width, height=height)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_page_subset_selection_is_frozen_dataclass():
    selection = PageSubsetSelection(
        source_path="/tmp/example.pdf",
        selected_indices=[0, 2],
        page_count=4,
    )
    assert selection.source_path == "/tmp/example.pdf"
    assert selection.selected_indices == [0, 2]
    assert selection.page_count == 4
    with pytest.raises(dataclasses.FrozenInstanceError):
        selection.source_path = "/tmp/other.pdf"  # type: ignore[misc]


@pytest.mark.parametrize("pages_spec", ["all", " ALL ", "1-3", "3, 1, 2, 2"])
def test_select_pdf_pages_full_document_passthrough_writes_no_temp_file(tmp_path: Path, pages_spec):
    src = tmp_path / "source.pdf"
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    src.write_bytes(_make_numbered_pdf(3))

    reader = PdfReader(str(src))
    with select_pdf_pages(reader, str(src), str(work_dir), pages=pages_spec) as selection:
        assert selection.source_path == str(src)
        assert selection.selected_indices == [0, 1, 2]
        assert selection.page_count == 3
        assert list(work_dir.iterdir()) == []

    assert src.exists()
    assert list(work_dir.iterdir()) == []


def test_select_pdf_pages_extracts_subset_and_cleans_up_on_normal_exit(tmp_path: Path):
    src = tmp_path / "source.pdf"
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    src.write_bytes(_make_numbered_pdf(4))

    reader = PdfReader(str(src))
    created_subset_path: Path | None = None
    with select_pdf_pages(reader, str(src), str(work_dir), pages="4, 2, 2") as selection:
        assert selection.selected_indices == [1, 3]
        assert selection.page_count == 4
        created_subset_path = Path(selection.source_path)
        assert created_subset_path != src
        assert created_subset_path.parent == work_dir
        assert created_subset_path.name.startswith("subset_")
        assert created_subset_path.suffix == ".pdf"
        assert created_subset_path.exists()

        subset_reader = PdfReader(str(created_subset_path))
        assert len(subset_reader.pages) == 2
        assert "Page 2 Marker" in (subset_reader.pages[0].extract_text() or "")
        assert "Page 4 Marker" in (subset_reader.pages[1].extract_text() or "")

    assert created_subset_path is not None
    assert not created_subset_path.exists()
    assert list(work_dir.iterdir()) == []
    assert src.exists()


def test_select_pdf_pages_cleans_up_subset_on_exception(tmp_path: Path):
    src = tmp_path / "source.pdf"
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    src.write_bytes(_make_numbered_pdf(3))

    reader = PdfReader(str(src))
    created_subset_path: Path | None = None
    with pytest.raises(RuntimeError, match="downstream boom"):
        with select_pdf_pages(reader, str(src), str(work_dir), pages="2") as selection:
            created_subset_path = Path(selection.source_path)
            assert created_subset_path.exists()
            raise RuntimeError("downstream boom")

    assert created_subset_path is not None
    assert not created_subset_path.exists()
    assert list(work_dir.iterdir()) == []
    assert src.exists()


def test_select_pdf_pages_rejects_zero_page_pdf(tmp_path: Path):
    class _EmptyReader:
        pages: list = []

    with pytest.raises(InvalidRequest, match="no pages to convert"):
        with select_pdf_pages(_EmptyReader(), str(tmp_path / "empty.pdf"), str(tmp_path)):  # type: ignore[arg-type]
            pass


def test_select_pdf_pages_corrupt_page_count_message(tmp_path: Path):
    class _BrokenReader:
        @property
        def pages(self):
            raise ValueError("corrupt xref")

    with pytest.raises(InvalidRequest, match="corrupt or truncated"):
        with select_pdf_pages(
            _BrokenReader(),  # type: ignore[arg-type]
            str(tmp_path / "bad.pdf"),
            str(tmp_path),
            corrupt_page_count_message="This file could not be read as a PDF. It may be corrupt or truncated.",
        ):
            pass

    with pytest.raises(ValueError, match="corrupt xref"):
        with select_pdf_pages(
            _BrokenReader(),  # type: ignore[arg-type]
            str(tmp_path / "bad.pdf"),
            str(tmp_path),
        ):
            pass


def test_select_pdf_pages_enforces_page_budget_dpi_only_on_selected_pages(tmp_path: Path):
    # Page 1 is normal; page 2 is huge (exceeds 100 MP at 150 DPI).
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.add_blank_page(width=10000, height=10000)
    src = tmp_path / "mixed_sizes.pdf"
    with open(src, "wb") as handle:
        writer.write(handle)

    reader = PdfReader(str(src))

    # Selecting only page 1 passes with page_budget_dpi=150.
    with select_pdf_pages(
        reader, str(src), str(tmp_path), pages="1", page_budget_dpi=150
    ) as selection:
        assert selection.selected_indices == [0]

    # Selecting page 2 fails when page_budget_dpi=150 is enabled.
    with pytest.raises(LimitExceeded):
        with select_pdf_pages(reader, str(src), str(tmp_path), pages="2", page_budget_dpi=150):
            pass

    # Without page_budget_dpi, page 2 is not pixel-budget checked here.
    with select_pdf_pages(reader, str(src), str(tmp_path), pages="2") as selection:
        assert selection.selected_indices == [1]


def test_select_pdf_pages_selection_validator_runs_before_subset_write(tmp_path: Path):
    src = tmp_path / "source.pdf"
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    src.write_bytes(_make_blank_pdf(4))
    reader = PdfReader(str(src))
    seen: list[list[int]] = []

    def reject(indices: list[int]) -> None:
        seen.append(indices)
        raise InvalidRequest("selection over budget")

    with pytest.raises(InvalidRequest, match="selection over budget"):
        with select_pdf_pages(
            reader,
            str(src),
            str(work_dir),
            pages="1, 3, 4",
            selection_validator=reject,
        ):
            pass

    assert seen == [[0, 2, 3]]
    assert list(work_dir.iterdir()) == []


def test_pdf_to_pptx_images_budget_rejected_before_subset_creation(tmp_path: Path, monkeypatch):
    from app.limits import RenderBudgetExceeded
    from app.tasks.pdf.presentation.task import pdf_to_pptx_task

    monkeypatch.setattr(settings, "max_render_pages", 2)
    src = tmp_path / "source.pdf"
    src.write_bytes(_make_blank_pdf(4))

    with pytest.raises(RenderBudgetExceeded):
        pdf_to_pptx_task(
            str(src),
            original_filename="source.pdf",
            pages="1, 3, 4",
            mode="images",
        )

    assert list(tmp_path.iterdir()) == []


def test_select_pdf_pages_over_limit_all_raises_source_budget_exceeded(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(settings, "max_source_pages", 2)
    src = tmp_path / "four.pdf"
    src.write_bytes(_make_blank_pdf(4))
    reader = PdfReader(str(src))

    with pytest.raises(SourceBudgetExceeded) as exc_info:
        with select_pdf_pages(reader, str(src), str(tmp_path), pages="all"):
            pass
    assert exc_info.value.code == "SOURCE_BUDGET_EXCEEDED"
    assert exc_info.value.http_status == 400

    # A subset within the cap still succeeds.
    with select_pdf_pages(reader, str(src), str(tmp_path), pages="1-2") as selection:
        assert selection.selected_indices == [0, 1]
        assert selection.page_count == 4


@pytest.mark.parametrize("converter", ["docx", "pptx", "xlsx"])
def test_all_office_converters_raise_source_budget_exceeded_for_over_limit_all(
    tmp_path: Path, monkeypatch, converter: str
):
    from app.tasks.pdf.presentation.task import pdf_to_pptx_task
    from app.tasks.pdf.spreadsheet import pdf_to_xlsx_task
    from app.tasks.pdf.text import pdf_to_docx_task

    monkeypatch.setattr(settings, "max_source_pages", 2)
    src = tmp_path / f"over_limit_{converter}.pdf"
    src.write_bytes(_make_blank_pdf(4))

    with pytest.raises(SourceBudgetExceeded) as exc_info:
        if converter == "docx":
            pdf_to_docx_task(str(src), original_filename="over.pdf", pages="all")
        elif converter == "pptx":
            pdf_to_pptx_task(str(src), original_filename="over.pdf", pages="all")
        else:
            pdf_to_xlsx_task(str(src), original_filename="over.pdf", pages="all")

    assert exc_info.value.code == "SOURCE_BUDGET_EXCEEDED"
    assert exc_info.value.http_status == 400
    assert not src.exists()
