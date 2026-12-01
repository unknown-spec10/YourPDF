"""Small, framework-free models shared by extraction and the Markdown emitter."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Union


BBox = tuple[float, float, float, float]


@dataclass
class Span:
    text: str
    size: float
    flags: int
    font: str
    bbox: BBox


@dataclass
class Line:
    spans: list[Span]
    bbox: BBox

    @property
    def text(self) -> str:
        return "".join(span.text for span in self.spans)


@dataclass
class TextBlock:
    lines: list[Line]
    bbox: BBox
    # A PDF may draw list bullets as vector circles instead of text glyphs. The engine
    # sets this flag when a small filled shape sits immediately left of the first line.
    vector_bullet: bool = False
    bullet_x0: float | None = None

    @property
    def text(self) -> str:
        return " ".join(line.text.strip() for line in self.lines if line.text.strip())


@dataclass
class TableBlock:
    rows: list[list[str | None]]
    bbox: BBox
    # GFM rendered once at detection time; the emitter reuses it instead of re-rendering.
    markdown: str | None = None


Block = Union[TextBlock, TableBlock]


@dataclass
class ImageLink:
    arcname: str
    alt: str
    # Placement rect on the page, when PyMuPDF can resolve it. None keeps the legacy
    # "append after the page body" behaviour.
    bbox: BBox | None = None


@dataclass
class PageModel:
    index: int
    text_blocks: list[TextBlock] = field(default_factory=list)
    tables: list[TableBlock] = field(default_factory=list)
    images: list[ImageLink] = field(default_factory=list)
    scanned: bool = False
    # Page height in PDF points; used by cross-page margin detection. 0 disables it.
    height: float = 0.0


@dataclass
class Conversion:
    markdown: str
    page_count: int
    word_count: int
    scanned_pages: list[int]
    warnings: list[str]
    images_truncated: bool = False
    image_files: list[tuple[str, Path]] = field(default_factory=list)
