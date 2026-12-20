from __future__ import annotations

import io

import numpy as np
import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pypdf import PdfReader, PdfWriter
from reportlab.lib.pagesizes import A4, letter
from reportlab.pdfgen import canvas

from app.config import settings
from app.errors import DomainError, InvalidRequest
from app.tasks.pdf.compare import compare_text_task, compare_visual_task, engine, visual
from app.tasks.pdf.compare.align import (
    MAX_SNIPPET_CHARS,
    WordToken,
    align_pages,
    diff_words,
    normalize_page_text,
)
from app.tasks.pdf.compare.visual import (
    CHANGE_COLOR,
    CONTOUR_COLOR,
    _compose,
    visual_diff,
)
from app.workers.runner import WorkerTimeout

PDF = "application/pdf"


def _pdf(path, pages: list[list[str]], size=A4) -> str:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=size)
    for lines in pages:
        c.setFont("Helvetica", 12)
        y = 720
        for line in lines:
            c.drawString(72, y, line)
            y -= 20
        c.showPage()
    c.save()
    path.write_bytes(buffer.getvalue())
    return str(path)


def _blank_pdf(path, pages: int = 1) -> str:
    doc = pymupdf.open()
    for _ in range(pages):
        doc.new_page()
    doc.save(path)
    doc.close()
    return str(path)


def _sized_pdf(path, width: float, height: float, *, rotation: int = 0) -> str:
    doc = pymupdf.open()
    page = doc.new_page(width=width, height=height)
    if rotation:
        page.set_rotation(rotation)
    doc.save(path)
    doc.close()
    return str(path)


def _encrypted(path, pages: int = 1) -> str:
    source = _pdf(path, [["secret page"] for _ in range(pages)])
    reader = PdfReader(source)
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt("secret")
    buffer = io.BytesIO()
    writer.write(buffer)
    path.write_bytes(buffer.getvalue())
    return str(path)


def _words(text: str, *, line: int = 0, start: float = 0.0) -> list[WordToken]:
    tokens: list[WordToken] = []
    x = start
    for word in text.split():
        width = max(4.0, len(word) * 5.0)
        tokens.append(WordToken(word, x, 10.0, x + width, 20.0, (0, line)))
        x += width + 3.0
    return tokens


# --- pure alignment -------------------------------------------------------------------


def test_normalize_page_text_collapses_whitespace_and_unicode():
    assert normalize_page_text("  one\n\n two\tthree  ") == "one two three"
    assert normalize_page_text("ﬁle") == "file"


def test_align_identical_documents():
    pairs = align_pages(["one", "two"], ["one", "two"])

    assert [(p.page_a, p.page_b, p.status) for p in pairs] == [
        (0, 0, "same"),
        (1, 1, "same"),
    ]


def test_align_inserted_page_keeps_later_pages_aligned():
    pairs = align_pages(["one", "two"], ["one", "inserted", "two"])

    assert [(p.page_a, p.page_b, p.status) for p in pairs] == [
        (0, 0, "same"),
        (None, 1, "inserted"),
        (1, 2, "same"),
    ]


def test_align_deleted_page_keeps_later_pages_aligned():
    pairs = align_pages(["one", "gone", "two"], ["one", "two"])

    assert [(p.page_a, p.page_b, p.status) for p in pairs] == [
        (0, 0, "same"),
        (1, None, "deleted"),
        (2, 1, "same"),
    ]


def test_align_ignores_whitespace_reflow():
    pairs = align_pages(["alpha  beta\n gamma"], ["alpha beta gamma"])

    assert len(pairs) == 1
    assert pairs[0].status == "same"


# --- pure word diff -------------------------------------------------------------------


def test_word_diff_single_word_added():
    tokens_a = _words("the quick fox")
    tokens_b = _words("the quick brown fox")

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=500,
        height_a=800,
        width_b=500,
        height_b=800,
    )

    assert result["added"] == 1
    assert result["removed"] == 0
    assert result["diffs_a"] == []
    assert len(result["diffs_b"]) == 1


def test_word_diff_single_word_removed():
    tokens_a = _words("the quick brown fox")
    tokens_b = _words("the quick fox")

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=500,
        height_a=800,
        width_b=500,
        height_b=800,
    )

    assert result["removed"] == 1
    assert result["added"] == 0
    assert len(result["diffs_a"]) == 1
    assert result["diffs_b"] == []


def test_word_diff_merges_adjacent_changed_words_on_one_line():
    tokens_a = _words("alpha beta")
    tokens_b = _words("alpha changed phrase")

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=500,
        height_a=800,
        width_b=500,
        height_b=800,
    )

    assert result["added"] == 2
    assert result["removed"] == 1
    # Two adjacent words on the same line become one highlight.
    assert len(result["diffs_b"]) == 1


def test_word_diff_keeps_separate_lines_separate():
    tokens_a = _words("same")
    tokens_b = _words("left", line=0) + _words("right", line=1)

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=500,
        height_a=800,
        width_b=500,
        height_b=800,
    )

    assert result["added"] == 2
    assert len(result["diffs_b"]) == 2


def test_word_diff_returns_normalized_boxes():
    tokens_a: list[WordToken] = []
    tokens_b = [WordToken("word", 50.0, 100.0, 150.0, 120.0, (0, 0))]

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=500,
        height_a=800,
        width_b=500,
        height_b=800,
    )

    assert result["diffs_b"] == [[0.1, 0.125, 0.3, 0.15]]


def test_word_diff_emits_changes_matching_rect_indices_and_normalized_text():
    tokens_a = _words("pay within Net 30 days", line=0) + _words("ﬁle rate 1.5%", line=1)
    tokens_b = _words("pay within Net 45 days", line=0) + _words("file rate 1.0%", line=1)

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=500,
        height_a=800,
        width_b=500,
        height_b=800,
        page_a=1,
        page_b=2,
    )

    removed_changes = [c for c in result["changes"] if c["kind"] == "removed"]
    added_changes = [c for c in result["changes"] if c["kind"] == "added"]

    assert [c["rect_index"] for c in removed_changes] == list(range(len(result["diffs_a"])))
    assert [c["rect_index"] for c in added_changes] == list(range(len(result["diffs_b"])))
    assert all(c["page_a"] == 1 and c["page_b"] == 2 for c in result["changes"])
    assert [c["text"] for c in removed_changes] == ["30", "1.5%"]
    assert [c["text"] for c in added_changes] == ["45", "1.0%"]


def test_word_diff_merges_adjacent_snippet_and_caps_at_160_chars():
    long_phrase = " ".join(f"clause{i:02d}" for i in range(40))
    tokens_a = _words("intro")
    tokens_b = _words(f"intro {long_phrase}")

    result = diff_words(
        tokens_a,
        tokens_b,
        width_a=5000,
        height_a=800,
        width_b=5000,
        height_b=800,
        page_a=0,
        page_b=0,
    )

    assert len(result["diffs_b"]) == 1
    assert len(result["changes"]) == 1
    change = result["changes"][0]
    assert change["kind"] == "added"
    assert change["rect_index"] == 0
    assert len(change["text"]) <= MAX_SNIPPET_CHARS
    assert change["text"].endswith("…")
    assert change["text"].startswith("clause00 clause01")


# --- engine ---------------------------------------------------------------------------


def test_compare_text_reports_word_change(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["The quick fox", "Second line"]])
    source_b = _pdf(tmp_path / "b.pdf", [["The quick brown fox", "Second line"]])

    body = engine.compare_text(source_a, source_b)

    assert body["recommended_mode"] == "text"
    assert body["summary"]["added"] == 1
    assert body["summary"]["removed"] == 0
    pair = body["pairs"][0]
    assert pair["status"] == "changed"
    assert pair["diffs_a"] == []
    assert len(pair["diffs_b"]) == 1


def test_compare_text_inserted_page(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["one"], ["two"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"], ["inserted"], ["two"]])

    body = engine.compare_text(source_a, source_b)

    assert body["summary"]["inserted_pages"] == 1
    assert body["total_pairs"] == 3
    assert [pair["status"] for pair in body["pairs"]] == [
        "same",
        "inserted",
        "same",
    ]


def test_compare_text_recommends_visual_for_scanned_documents(tmp_path):
    source_a = _blank_pdf(tmp_path / "scan-a.pdf", pages=2)
    source_b = _blank_pdf(tmp_path / "scan-b.pdf", pages=2)

    body = engine.compare_text(source_a, source_b)

    assert body["recommended_mode"] == "visual"


def test_compare_text_time_budget_returns_partial(tmp_path, monkeypatch):
    source_a = _pdf(tmp_path / "a.pdf", [["one"], ["two"], ["three"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"], ["two"], ["three"]])
    ticks = iter([0.0, 10.0, 10.0, 10.0, 10.0, 10.0])
    monkeypatch.setattr(engine.time, "monotonic", lambda: next(ticks, 10.0))

    body = engine.compare_text(source_a, source_b, time_budget_sec=1)

    assert body["timed_out"] is True
    assert body["pairs"] == []


def test_compare_text_page_window(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["one"], ["two"], ["three"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"], ["two changed"], ["three"]])

    body = engine.compare_text(source_a, source_b, page_offset=1, page_limit=1)

    assert body["page_offset"] == 1
    assert body["page_limit"] == 1
    assert body["total_pairs"] == 3
    assert body["has_more"] is True
    assert body["pairs"][0]["page_a"] == 1
    assert body["pairs"][0]["status"] == "changed"
    assert body["summary"]["added"] == 1


def test_compare_text_offset_past_the_end_is_empty(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["one"]])
    source_b = _pdf(tmp_path / "b.pdf", [["two"]])

    body = engine.compare_text(source_a, source_b, page_offset=99)

    assert body["pairs"] == []
    assert body["has_more"] is False


def test_compare_text_rotated_page_boxes_stay_normalized(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["alpha"]])
    source_b = _pdf(tmp_path / "b.pdf", [["beta"]])
    for path in (source_a, source_b):
        doc = pymupdf.open(path)
        doc[0].set_rotation(90)
        doc.saveIncr()
        doc.close()

    body = engine.compare_text(source_a, source_b)
    pair = body["pairs"][0]

    assert pair["status"] == "changed"
    rects = pair["diffs_a"] + pair["diffs_b"]
    assert rects
    assert all(0.0 <= value <= 1.0 for rect in rects for value in rect)


def test_compare_text_skips_word_diff_for_unchanged_pages(tmp_path, monkeypatch):
    source_a = _pdf(
        tmp_path / "a.pdf",
        [
            ["Unchanged page zero"],
            ["The quick fox"],
            ["Unchanged page two"],
            ["Unchanged page three"],
        ],
    )
    source_b = _pdf(
        tmp_path / "b.pdf",
        [
            ["Unchanged page zero"],
            ["The quick brown fox"],
            ["Unchanged page two"],
            ["Unchanged page three"],
        ],
    )

    real_page_words = engine._page_words
    real_diff_words = engine.align.diff_words
    word_pages: list[int] = []
    diff_pairs: list[tuple[int | None, int | None]] = []

    def spy_page_words(page):
        word_pages.append(page.number)
        return real_page_words(page)

    def spy_diff_words(*args, **kwargs):
        diff_pairs.append((kwargs.get("page_a"), kwargs.get("page_b")))
        return real_diff_words(*args, **kwargs)

    monkeypatch.setattr(engine, "_page_words", spy_page_words)
    monkeypatch.setattr(engine.align, "diff_words", spy_diff_words)

    body = engine.compare_text(source_a, source_b)

    assert word_pages == [1, 1]
    assert diff_pairs == [(1, 1)]
    assert [pair["status"] for pair in body["pairs"]] == [
        "same",
        "changed",
        "same",
        "same",
    ]
    for index in (0, 2, 3):
        pair = body["pairs"][index]
        assert pair["page_a"] == index
        assert pair["page_b"] == index
        assert pair["diffs_a"] == []
        assert pair["diffs_b"] == []
        assert pair["changes"] == []
    assert body["summary"] == {
        "added": 1,
        "removed": 0,
        "inserted_pages": 0,
        "deleted_pages": 0,
    }
    assert body["pairs"][1]["diffs_a"] == []
    assert len(body["pairs"][1]["diffs_b"]) == 1
    assert body["pairs"][1]["changes"] == [
        {
            "kind": "added",
            "text": "brown",
            "page_a": 1,
            "page_b": 1,
            "rect_index": 0,
        }
    ]


def test_compare_text_mixed_page_statuses_payload_and_summary(tmp_path):
    source_a = _pdf(
        tmp_path / "a.pdf",
        [
            ["Unchanged intro"],
            ["Alpha  beta", "gamma"],
            ["Deleted middle page"],
            ["Anchor before edit"],
            ["Pay within 30 days"],
            ["Anchor after edit"],
            [],
        ],
    )
    source_b = _pdf(
        tmp_path / "b.pdf",
        [
            ["Unchanged intro"],
            ["Alpha beta gamma"],
            ["Anchor before edit"],
            ["Pay within 45 days"],
            ["Anchor after edit"],
            ["Inserted appendix page"],
            [],
        ],
    )

    body = engine.compare_text(source_a, source_b)

    assert body["page_count_a"] == 7
    assert body["page_count_b"] == 7
    assert body["total_pairs"] == 8
    assert body["page_offset"] == 0
    assert body["page_limit"] == 50
    assert body["has_more"] is False
    assert body["timed_out"] is False
    assert body["truncated"] is False
    assert body["recommended_mode"] == "text"
    assert [(p["page_a"], p["page_b"], p["status"]) for p in body["pairs"]] == [
        (0, 0, "same"),
        (1, 1, "same"),
        (2, None, "deleted"),
        (3, 2, "same"),
        (4, 3, "changed"),
        (5, 4, "same"),
        (None, 5, "inserted"),
        (6, 6, "same"),
    ]
    for pair in body["pairs"]:
        if pair["status"] != "changed":
            assert pair["diffs_a"] == []
            assert pair["diffs_b"] == []
            assert pair["changes"] == []
    changed_pair = body["pairs"][4]
    assert len(changed_pair["diffs_a"]) == 1
    assert len(changed_pair["diffs_b"]) == 1
    assert [(c["kind"], c["text"]) for c in changed_pair["changes"]] == [
        ("removed", "30"),
        ("added", "45"),
    ]
    assert body["summary"] == {
        "added": 1,
        "removed": 1,
        "inserted_pages": 1,
        "deleted_pages": 1,
    }


def test_compare_text_window_timeout_before_same_page_breaks(tmp_path, monkeypatch):
    source_a = _pdf(tmp_path / "a.pdf", [["one"], ["two"], ["three"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"], ["two"], ["three"]])
    # 1 started + 3 pages in doc_a + 3 pages in doc_b + 1st window pair = 8 ticks under budget;
    # 2nd window pair hits the deadline before appending the second STATUS_SAME pair.
    ticks = iter([0.0] * 8 + [10.0])
    monkeypatch.setattr(engine.time, "monotonic", lambda: next(ticks, 10.0))

    body = engine.compare_text(source_a, source_b, time_budget_sec=1)

    assert body["timed_out"] is True
    assert body["total_pairs"] == 3
    assert body["page_limit"] == 1
    assert body["has_more"] is True
    assert body["pairs"] == [
        {
            "page_a": 0,
            "page_b": 0,
            "status": "same",
            "diffs_a": [],
            "diffs_b": [],
            "changes": [],
        }
    ]


def test_compare_text_encrypted_is_422(tmp_path):
    source = _encrypted(tmp_path / "locked.pdf")
    other = _pdf(tmp_path / "other.pdf", [["page"]])

    with pytest.raises(InvalidRequest) as excinfo:
        compare_text_task(source, other)

    assert excinfo.value.http_status == 422
    assert excinfo.value.code == "ENCRYPTED_PDF"


def test_compare_text_source_page_cap(tmp_path, monkeypatch):
    source_a = _pdf(tmp_path / "a.pdf", [["one"], ["two"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"], ["two"]])
    monkeypatch.setattr(settings, "max_source_pages", 1)

    with pytest.raises(InvalidRequest) as excinfo:
        compare_text_task(source_a, source_b)

    assert excinfo.value.http_status == 400
    assert "2 pages" in excinfo.value.detail


# --- visual diff ----------------------------------------------------------------------


def test_visual_diff_identical_pages_is_zero(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["same page"]])
    source_b = _pdf(tmp_path / "b.pdf", [["same page"]])

    data, percent = visual_diff(source_a, source_b, page_a=0, page_b=0)

    assert data.startswith(b"\x89PNG")
    assert percent == 0.0


def test_visual_diff_changed_page_is_positive(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["same page"]])
    source_b = _pdf(tmp_path / "b.pdf", [["different page"]])

    _, percent = visual_diff(source_a, source_b, page_a=0, page_b=0)

    assert percent > 0


def test_visual_diff_mismatched_page_sizes_pads_with_white(tmp_path):
    source_a = _pdf(tmp_path / "a4.pdf", [["same page"]], size=A4)
    source_b = _pdf(tmp_path / "letter.pdf", [["same page"]], size=letter)

    data, percent = visual_diff(source_a, source_b, page_a=0, page_b=0)

    assert data.startswith(b"\x89PNG")
    assert percent >= 0


def test_visual_diff_page_out_of_range(tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["one"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"]])

    with pytest.raises(InvalidRequest):
        compare_visual_task(source_a, source_b, page_a=5, page_b=0)


def test_visual_compose_draws_dark_contour_around_changed_pixels():
    white = np.full((9, 9, 3), 255, dtype=np.uint8)
    changed = np.zeros((9, 9), dtype=bool)
    changed[3:6, 3:6] = True

    composite = _compose(white, white, changed)

    # Interior changed pixels stay terracotta.
    assert np.all(composite[3:6, 3:6] == CHANGE_COLOR)
    # 4-connected 1px border around the changed block is painted dark charcoal.
    assert tuple(composite[2, 4]) == CONTOUR_COLOR
    assert tuple(composite[6, 4]) == CONTOUR_COLOR
    assert tuple(composite[4, 2]) == CONTOUR_COLOR
    assert tuple(composite[4, 6]) == CONTOUR_COLOR
    # Distant background pixels remain dimmed grayscale, not contour or terracotta.
    assert tuple(composite[0, 0]) != CONTOUR_COLOR
    assert tuple(composite[0, 0]) != CHANGE_COLOR
    assert composite[0, 0, 0] == composite[0, 0, 1] == composite[0, 0, 2]


def test_visual_compose_skips_contour_when_mask_is_empty():
    white = np.full((6, 6, 3), 255, dtype=np.uint8)
    changed = np.zeros((6, 6), dtype=bool)

    composite = _compose(white, white, changed)

    assert not np.any(np.all(composite == CHANGE_COLOR, axis=2))
    assert not np.any(np.all(composite == CONTOUR_COLOR, axis=2))
    assert np.all(composite[:, :, 0] == composite[:, :, 1])


def test_visual_diff_rejects_oversized_combined_canvas_before_render(tmp_path, monkeypatch):
    # Each page alone is 6000x10 = 60,000 px (well below MAX_VISUAL_PIXELS),
    # but their padded canvas is 6000x6000 = 36,000,000 px (> 25,000,000).
    wide = _sized_pdf(tmp_path / "wide.pdf", width=2880.0, height=4.8)
    tall = _sized_pdf(tmp_path / "tall.pdf", width=4.8, height=2880.0)

    def fail_if_rendered(_page):
        raise AssertionError("_render should not be called for an oversized page pair")

    monkeypatch.setattr(visual, "_render", fail_if_rendered)

    with pytest.raises(DomainError) as excinfo:
        visual_diff(wide, tall, page_a=0, page_b=0)

    assert excinfo.value.http_status == 400
    assert "too large to compare visually" in excinfo.value.detail


def test_visual_diff_rejects_single_side_exceeding_dimension_cap(tmp_path, monkeypatch):
    # 9000 pt at 150 DPI is 18,750 px (> MAX_VISUAL_DIMENSION = 16,384) even though
    # total pixels (18,750 x 3 = 56,250) is well under MAX_VISUAL_PIXELS.
    extreme = _sized_pdf(tmp_path / "extreme.pdf", width=9000.0, height=1.0)
    normal = _sized_pdf(tmp_path / "normal.pdf", width=100.0, height=100.0)

    def fail_if_rendered(_page):
        raise AssertionError(
            "_render should not be called when a side exceeds MAX_VISUAL_DIMENSION"
        )

    monkeypatch.setattr(visual, "_render", fail_if_rendered)

    with pytest.raises(DomainError) as excinfo:
        visual_diff(extreme, normal, page_a=0, page_b=0)

    assert excinfo.value.http_status == 400
    assert "too large to compare visually" in excinfo.value.detail


def test_visual_diff_rechecks_rendered_dimensions_before_padding(tmp_path, monkeypatch):
    small_a = _sized_pdf(tmp_path / "small_a.pdf", width=10.0, height=10.0)
    small_b = _sized_pdf(tmp_path / "small_b.pdf", width=10.0, height=10.0)
    rendered = iter(
        [
            np.zeros((10, 6000, 3), dtype=np.uint8),
            np.zeros((6000, 10, 3), dtype=np.uint8),
        ]
    )

    monkeypatch.setattr(visual, "_render", lambda _page: next(rendered))

    def fail_if_padded(*args, **kwargs):
        raise AssertionError("_pad_to should not be called for an oversized rendered canvas")

    monkeypatch.setattr(visual, "_pad_to", fail_if_padded)

    with pytest.raises(DomainError) as excinfo:
        visual_diff(small_a, small_b, page_a=0, page_b=0)

    assert excinfo.value.http_status == 400
    assert "too large to compare visually" in excinfo.value.detail


def test_visual_diff_canvas_size_exact_boundaries():
    # Exact MAX_VISUAL_PIXELS (5000 * 5000 = 25,000,000) is allowed.
    visual._check_canvas_size(5000, 5000)
    visual._check_canvas_size(5000, 5000, combined=True)
    with pytest.raises(DomainError) as excinfo:
        visual._check_canvas_size(5000, 5001, combined=True)
    assert excinfo.value.http_status == 400

    # Exact MAX_VISUAL_DIMENSION (16,384) is allowed on either axis; 16,385 is rejected.
    visual._check_canvas_size(visual.MAX_VISUAL_DIMENSION, 1)
    visual._check_canvas_size(1, visual.MAX_VISUAL_DIMENSION)
    for dims in ((visual.MAX_VISUAL_DIMENSION + 1, 1), (1, visual.MAX_VISUAL_DIMENSION + 1)):
        with pytest.raises(DomainError) as excinfo:
            visual._check_canvas_size(*dims)
        assert excinfo.value.http_status == 400


def test_visual_diff_dimension_cap_exact_boundary_real_pdf(tmp_path, monkeypatch):
    # 7864.32 pt at 150 DPI is exactly 16,384 px (MAX_VISUAL_DIMENSION).
    at_limit = _sized_pdf(tmp_path / "at_limit.pdf", width=7864.32, height=4.8)
    data, percent = visual_diff(at_limit, at_limit, page_a=0, page_b=0)
    assert data.startswith(b"\x89PNG")
    assert percent == 0.0
    with Image.open(io.BytesIO(data)) as img:
        assert img.width == visual.MAX_VISUAL_DIMENSION

    # 7864.8 pt at 150 DPI is 16,385 px (MAX_VISUAL_DIMENSION + 1) and must fail before render.
    over_limit = _sized_pdf(tmp_path / "over_limit.pdf", width=7864.8, height=4.8)

    def fail_if_rendered(_page):
        raise AssertionError("_render should not be called at MAX_VISUAL_DIMENSION + 1")

    monkeypatch.setattr(visual, "_render", fail_if_rendered)
    with pytest.raises(DomainError) as excinfo:
        visual_diff(over_limit, at_limit, page_a=0, page_b=0)
    assert excinfo.value.http_status == 400


def test_visual_diff_pixel_budget_exact_boundary_real_pdf(tmp_path, monkeypatch):
    # 2400.0 pt at 150 DPI is exactly 5000 px; combined canvas is 5000x5000 = 25,000,000 px.
    wide_ok = _sized_pdf(tmp_path / "wide_ok.pdf", width=2400.0, height=4.8)
    tall_ok = _sized_pdf(tmp_path / "tall_ok.pdf", width=4.8, height=2400.0)
    with pymupdf.open(wide_ok) as doc_a, pymupdf.open(tall_ok) as doc_b:
        visual._check_page_pair_size(doc_a[0], doc_b[0])

    # 2400.48 pt at 150 DPI is 5001 px; combined canvas is 5001x5000 = 25,005,000 px (> 25M).
    wide_over = _sized_pdf(tmp_path / "wide_over.pdf", width=2400.48, height=4.8)

    def fail_if_rendered(_page):
        raise AssertionError("_render should not be called when combined canvas exceeds 25M px")

    monkeypatch.setattr(visual, "_render", fail_if_rendered)
    with pytest.raises(DomainError) as excinfo:
        visual_diff(wide_over, tall_ok, page_a=0, page_b=0)
    assert excinfo.value.http_status == 400


def test_visual_diff_rotated_page_renders_with_rotated_dimensions(tmp_path):
    landscape = _sized_pdf(tmp_path / "landscape.pdf", width=200.0, height=100.0)
    rotated = _sized_pdf(tmp_path / "rotated.pdf", width=200.0, height=100.0, rotation=90)

    data, percent = visual_diff(landscape, rotated, page_a=0, page_b=0)

    assert data.startswith(b"\x89PNG")
    assert percent == 0.0
    with Image.open(io.BytesIO(data)) as img:
        # 200 pt at 150 DPI is 417 px; padding 417x209 against rotated 209x417 yields 417x417.
        assert img.size == (417, 417)


def test_visual_diff_rejects_rotated_oversized_combined_canvas_before_render(tmp_path, monkeypatch):
    # Both pages have the same unrotated 2880.0x4.8 pt mediabox, but rotating one by 90 deg
    # turns it into 4.8x2880.0 pt so their padded canvas is 6000x6000 = 36,000,000 px.
    unrotated = _sized_pdf(tmp_path / "unrotated.pdf", width=2880.0, height=4.8)
    rotated = _sized_pdf(tmp_path / "rotated_over.pdf", width=2880.0, height=4.8, rotation=90)

    def fail_if_rendered(_page):
        raise AssertionError("_render should not be called for a rotated oversized page pair")

    monkeypatch.setattr(visual, "_render", fail_if_rendered)
    with pytest.raises(DomainError) as excinfo:
        visual_diff(unrotated, rotated, page_a=0, page_b=0)

    assert excinfo.value.http_status == 400
    assert "too large to compare visually" in excinfo.value.detail


# --- endpoints ------------------------------------------------------------------------


def _upload(path, name: str):
    return (name, open(path, "rb").read(), PDF)


def test_compare_text_endpoint(client: TestClient, tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["one"], ["two"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"], ["two changed"]])

    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": _upload(source_a, "a.pdf"),
            "file_b": _upload(source_b, "b.pdf"),
        },
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["page_count_a"] == 2
    assert body["page_count_b"] == 2
    assert body["summary"]["added"] == 1
    assert body["pairs"][1]["status"] == "changed"
    assert body["pairs"][0]["changes"] == []
    assert body["pairs"][1]["changes"] == [
        {
            "kind": "added",
            "text": "changed",
            "page_a": 1,
            "page_b": 1,
            "rect_index": 0,
        }
    ]


def test_compare_text_truncates_when_snippet_cap_exceeded(tmp_path, monkeypatch):
    source_a = _pdf(tmp_path / "a.pdf", [["alpha", "beta", "gamma"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one", "two", "three"]])
    monkeypatch.setattr(engine, "MAX_DIFF_CHANGES", 2)

    body = engine.compare_text(source_a, source_b)

    assert body["truncated"] is True
    assert len(body["pairs"][0]["changes"]) == 2


def test_compare_text_endpoint_sets_truncated_notice_header(
    client: TestClient, tmp_path, monkeypatch
):
    import app.routers.pdf as pdf_router
    from app.tasks.pdf.compare.task import CompareTextResult

    source_a = _pdf(tmp_path / "a.pdf", [["alpha"]])
    source_b = _pdf(tmp_path / "b.pdf", [["beta"]])

    def truncated_result(*args, **kwargs):
        return CompareTextResult(
            body={
                "recommended_mode": "text",
                "page_count_a": 1,
                "page_count_b": 1,
                "total_pairs": 1,
                "page_offset": 0,
                "page_limit": 50,
                "has_more": False,
                "timed_out": False,
                "truncated": True,
                "summary": {"added": 1, "removed": 1, "inserted_pages": 0, "deleted_pages": 0},
                "pairs": [
                    {
                        "page_a": 0,
                        "page_b": 0,
                        "status": "changed",
                        "diffs_a": [[0.1, 0.1, 0.2, 0.2]],
                        "diffs_b": [[0.1, 0.1, 0.2, 0.2]],
                        "changes": [
                            {
                                "kind": "removed",
                                "text": "alpha",
                                "page_a": 0,
                                "page_b": 0,
                                "rect_index": 0,
                            }
                        ],
                    }
                ],
            },
            timed_out=False,
        )

    monkeypatch.setattr(pdf_router, "compare_text_task", truncated_result)

    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": _upload(source_a, "a.pdf"),
            "file_b": _upload(source_b, "b.pdf"),
        },
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 200, response.text
    assert response.json()["truncated"] is True
    assert response.headers["x-job-code"] == "COMPARE_TRUNCATED"


def test_compare_visual_endpoint(client: TestClient, tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["same page"]])
    source_b = _pdf(tmp_path / "b.pdf", [["same page"]])

    response = client.post(
        "/api/v1/compare/visual",
        files={
            "file_a": _upload(source_a, "a.pdf"),
            "file_b": _upload(source_b, "b.pdf"),
        },
        data={"page_a": "0", "page_b": "0"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "image/png"
    assert response.headers["x-changed-percent"] == "0.00"
    assert "content-length" not in response.headers
    assert response.content.startswith(b"\x89PNG")


def test_compare_visual_out_of_range_is_400(client: TestClient, tmp_path):
    source_a = _pdf(tmp_path / "a.pdf", [["one"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"]])

    response = client.post(
        "/api/v1/compare/visual",
        files={
            "file_a": _upload(source_a, "a.pdf"),
            "file_b": _upload(source_b, "b.pdf"),
        },
        data={"page_a": "5", "page_b": "0"},
    )

    assert response.status_code == 400
    assert "outside this document" in response.json()["detail"]


def test_compare_visual_swapped_aspect_ratio_oversized_canvas_is_400(client: TestClient, tmp_path):
    wide = _sized_pdf(tmp_path / "wide.pdf", width=2880.0, height=4.8)
    tall = _sized_pdf(tmp_path / "tall.pdf", width=4.8, height=2880.0)

    response = client.post(
        "/api/v1/compare/visual",
        files={
            "file_a": _upload(wide, "wide.pdf"),
            "file_b": _upload(tall, "tall.pdf"),
        },
        data={"page_a": "0", "page_b": "0"},
    )

    assert response.status_code == 400
    assert "too large to compare visually" in response.json()["detail"]


def test_compare_total_size_is_413(client: TestClient, monkeypatch):
    monkeypatch.setattr(settings, "max_total_upload_mb", 1)
    payload = b"%PDF-1.4" + b"x" * (700 * 1024)

    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": ("a.pdf", payload, PDF),
            "file_b": ("b.pdf", payload, PDF),
        },
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 413
    assert "over the 1 MB limit" in response.json()["detail"]


def test_compare_bad_magic_is_400(client: TestClient):
    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": ("a.pdf", b"not a pdf", PDF),
            "file_b": ("b.pdf", b"not a pdf", PDF),
        },
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 400
    assert "valid PDF" in response.json()["detail"]


def test_compare_encrypted_endpoint_is_422(client: TestClient, tmp_path):
    source = _encrypted(tmp_path / "locked.pdf")
    other = _pdf(tmp_path / "other.pdf", [["page"]])

    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": _upload(source, "locked.pdf"),
            "file_b": _upload(other, "other.pdf"),
        },
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "ENCRYPTED_PDF"
    assert body["field"] == "file_a"
    assert "Original PDF" in body["detail"]


def test_compare_visual_encrypted_endpoint_is_422(client: TestClient, tmp_path):
    source = _encrypted(tmp_path / "locked.pdf")
    other = _pdf(tmp_path / "other.pdf", [["page"]])

    response = client.post(
        "/api/v1/compare/visual",
        files={
            "file_a": _upload(source, "locked.pdf"),
            "file_b": _upload(other, "other.pdf"),
        },
        data={"page_a": "0", "page_b": "0"},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "ENCRYPTED_PDF"
    assert body["field"] == "file_a"
    assert "Original PDF" in body["detail"]


@pytest.mark.parametrize("slot,label", [("file_a", "Original PDF"), ("file_b", "Modified PDF")])
def test_compare_text_corrupt_endpoint_is_422_with_slot(client: TestClient, tmp_path, slot, label):
    valid = _pdf(tmp_path / "valid.pdf", [["page"]])
    corrupt_bytes = b"%PDF-1.4\n\x00\xffcorrupt-body-without-xref-or-objects"
    files = {
        "file_a": ("corrupt.pdf", corrupt_bytes, PDF)
        if slot == "file_a"
        else _upload(valid, "valid.pdf"),
        "file_b": ("corrupt.pdf", corrupt_bytes, PDF)
        if slot == "file_b"
        else _upload(valid, "valid.pdf"),
    }

    response = client.post(
        "/api/v1/compare/text",
        files=files,
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "CORRUPT_PDF"
    assert body["field"] == slot
    assert label in body["detail"]


@pytest.mark.parametrize("slot,label", [("file_a", "Original PDF"), ("file_b", "Modified PDF")])
def test_compare_visual_corrupt_endpoint_is_422_with_slot(
    client: TestClient, tmp_path, slot, label
):
    valid = _pdf(tmp_path / "valid.pdf", [["page"]])
    corrupt_bytes = b"%PDF-1.4\n\x00\xffcorrupt-body-without-xref-or-objects"
    files = {
        "file_a": ("corrupt.pdf", corrupt_bytes, PDF)
        if slot == "file_a"
        else _upload(valid, "valid.pdf"),
        "file_b": ("corrupt.pdf", corrupt_bytes, PDF)
        if slot == "file_b"
        else _upload(valid, "valid.pdf"),
    }

    response = client.post(
        "/api/v1/compare/visual",
        files=files,
        data={"page_a": "0", "page_b": "0"},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "CORRUPT_PDF"
    assert body["field"] == slot
    assert label in body["detail"]


@pytest.mark.parametrize("slot,label", [("file_a", "Original PDF"), ("file_b", "Modified PDF")])
def test_compare_encrypted_slots_for_text_and_visual(client: TestClient, tmp_path, slot, label):
    locked = _encrypted(tmp_path / f"locked-{slot}.pdf")
    valid = _pdf(tmp_path / f"valid-{slot}.pdf", [["page"]])
    files = {
        "file_a": _upload(locked, "locked.pdf")
        if slot == "file_a"
        else _upload(valid, "valid.pdf"),
        "file_b": _upload(locked, "locked.pdf")
        if slot == "file_b"
        else _upload(valid, "valid.pdf"),
    }

    text_response = client.post(
        "/api/v1/compare/text",
        files=files,
        data={"page_offset": "0", "page_limit": "50"},
    )
    assert text_response.status_code == 422
    text_body = text_response.json()
    assert text_body["code"] == "ENCRYPTED_PDF"
    assert text_body["field"] == slot
    assert label in text_body["detail"]

    visual_response = client.post(
        "/api/v1/compare/visual",
        files=files,
        data={"page_a": "0", "page_b": "0"},
    )
    assert visual_response.status_code == 422
    visual_body = visual_response.json()
    assert visual_body["code"] == "ENCRYPTED_PDF"
    assert visual_body["field"] == slot
    assert label in visual_body["detail"]


@pytest.mark.parametrize(
    "data",
    [
        {"page_offset": "-1", "page_limit": "50"},
        {"page_offset": "0", "page_limit": "51"},
        {"page_offset": "0", "page_limit": "0"},
    ],
)
def test_compare_invalid_window_is_400(client: TestClient, tmp_path, data):
    source_a = _pdf(tmp_path / "a.pdf", [["one"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"]])

    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": _upload(source_a, "a.pdf"),
            "file_b": _upload(source_b, "b.pdf"),
        },
        data=data,
    )

    assert response.status_code == 400


def test_compare_timeout_is_504(client: TestClient, tmp_path, monkeypatch):
    import app.routers.pdf as pdf_router

    source_a = _pdf(tmp_path / "a.pdf", [["one"]])
    source_b = _pdf(tmp_path / "b.pdf", [["one"]])

    def timeout(*args, **kwargs):
        raise WorkerTimeout(
            "Processing timed out, the file may be too complex.", code="PROCESSING_TIMEOUT"
        )

    monkeypatch.setattr(pdf_router, "compare_text_task", timeout)

    response = client.post(
        "/api/v1/compare/text",
        files={
            "file_a": _upload(source_a, "a.pdf"),
            "file_b": _upload(source_b, "b.pdf"),
        },
        data={"page_offset": "0", "page_limit": "50"},
    )

    assert response.status_code == 504
    assert response.json()["code"] == "PROCESSING_TIMEOUT"
