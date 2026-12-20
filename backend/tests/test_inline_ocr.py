"""Unit tests for InlineOcrTelemetryKwargs forwarding across converter result subclasses."""

import pytest

from app.routers.pdf import _doc_ocr_headers
from app.tasks.artifacts import ArtifactResultBase, ArtifactResultMixin
from app.tasks.pdf.inline_ocr import (
    InlineOcrOutcome,
    InlineOcrResultBase,
    InlineOcrTelemetryKwargs,
)
from app.tasks.pdf.presentation.task import PdfToPptxResult
from app.tasks.pdf.spreadsheet import PdfToXlsxResult
from app.tasks.pdf.text import ExtractTextResult, PdfToDocxResult

_SAMPLE_TELEMETRY: InlineOcrTelemetryKwargs = {
    "ocr_applied": True,
    "cleanup_applied": True,
    "enhance_mode": "auto",
    "pages_processed": 4,
    "pages_skipped_digital": 2,
    "max_deskew_deg": 1.75,
    "signatures_invalidated": True,
    "cleanup_skipped": False,
}

_SUBCLASS_FACTORIES = [
    pytest.param(
        ExtractTextResult,
        lambda **kw: ExtractTextResult("hello", **kw),
        id="ExtractTextResult",
    ),
    pytest.param(
        PdfToDocxResult,
        lambda **kw: PdfToDocxResult(b"docx", "out.docx", **kw),
        id="PdfToDocxResult",
    ),
    pytest.param(
        PdfToPptxResult,
        lambda **kw: PdfToPptxResult(b"pptx", "out.pptx", **kw),
        id="PdfToPptxResult",
    ),
    pytest.param(
        PdfToXlsxResult,
        lambda **kw: PdfToXlsxResult(b"xlsx", "out.xlsx", **kw),
        id="PdfToXlsxResult",
    ),
]


def test_inline_ocr_outcome_telemetry_kwargs_matches_typed_dict_keys():
    outcome = InlineOcrOutcome(source_path="/tmp/source.pdf", **_SAMPLE_TELEMETRY)
    kwargs = outcome.telemetry_kwargs()

    assert set(kwargs.keys()) == set(InlineOcrTelemetryKwargs.__annotations__.keys())
    assert "source_path" not in kwargs
    assert kwargs == _SAMPLE_TELEMETRY


@pytest.mark.parametrize(("cls", "factory"), _SUBCLASS_FACTORIES)
def test_subclass_forwards_telemetry_kwargs_and_preserves_inheritance(cls, factory):
    assert issubclass(cls, InlineOcrResultBase)
    assert issubclass(cls, ArtifactResultBase)
    assert issubclass(cls, ArtifactResultMixin)

    default_result = factory()
    assert default_result.ocr_applied is False
    assert default_result.cleanup_applied is False
    assert default_result.enhance_mode is None
    assert default_result.pages_processed == 0
    assert default_result.pages_skipped_digital == 0
    assert default_result.max_deskew_deg == 0.0
    assert default_result.signatures_invalidated is False
    assert default_result.cleanup_skipped is False

    outcome = InlineOcrOutcome(source_path="/tmp/in.pdf", **_SAMPLE_TELEMETRY)
    result = factory(**outcome.telemetry_kwargs())
    for key, expected in _SAMPLE_TELEMETRY.items():
        assert getattr(result, key) == expected

    headers = _doc_ocr_headers(result)
    assert headers["X-OCR-Applied"] == "1"
    assert headers["X-Enhance-Mode"] == "auto"
    assert headers["X-Pages-Processed"] == "4"
    assert headers["X-Pages-Skipped-Digital"] == "2"
    assert headers["X-Max-Deskew-Deg"] == "1.75"
    assert headers["X-Job-Code"] == "SIGNATURES_INVALIDATED"


@pytest.mark.parametrize(("cls", "factory"), _SUBCLASS_FACTORIES)
def test_subclass_rejects_unknown_telemetry_kwarg(cls, factory):
    with pytest.raises(TypeError, match="unexpected keyword argument"):
        factory(not_a_telemetry_field=True)


def test_pdf_to_docx_result_notice_is_keyword_only():
    with pytest.raises(TypeError):
        PdfToDocxResult(b"docx", "out.docx", "positional notice")

    result = PdfToDocxResult(b"docx", "out.docx", notice="keyword notice", ocr_applied=True)
    assert result.notice == "keyword notice"
    assert result.ocr_applied is True
