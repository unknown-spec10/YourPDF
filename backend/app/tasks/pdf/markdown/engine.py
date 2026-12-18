"""PyMuPDF extraction and conversion. Imported only by the worker process and tests."""

from __future__ import annotations

import logging
from collections import Counter
from pathlib import Path

import pymupdf

from app.errors import InvalidRequest
from app.limits import MAX_EXTRACTED_BYTES, MAX_EXTRACTED_IMAGES, validate_source_pages
from app.tasks.pdf.encrypted import EncryptedPdf
from app.tasks.pdf.legacy_fonts import has_legacy_indic_font
from app.tasks.pdf.markdown import emit, margins, warnings
from app.tasks.pdf.markdown.images import ImageExtractionBudget, extract_page_images
from app.tasks.pdf.markdown.model import (
    BBox,
    Conversion,
    Line,
    PageModel,
    Span,
    TableBlock,
    TextBlock,
)
from app.tasks.pdf.markdown.order import LayoutItem, order_layout
from app.tasks.pdf.markdown.tables import table_to_gfm
from app.tasks.pdf.pages_spec import _parse_watermark_pages
from app.tasks.pdf.textlayer import page_is_scanned

logger = logging.getLogger(__name__)

__all__ = ["EncryptedPdf"]


def _as_bbox(value) -> BBox:
    return (float(value[0]), float(value[1]), float(value[2]), float(value[3]))


def _text_blocks(page: pymupdf.Page, drawings: list[dict]) -> list[TextBlock]:
    text_flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    data = page.get_text("dict", sort=True, flags=text_flags)
    blocks: list[TextBlock] = []
    for raw_block in data.get("blocks", []):
        if raw_block.get("type") != 0:
            continue
        lines: list[Line] = []
        for raw_line in raw_block.get("lines", []):
            spans: list[Span] = []
            for raw_span in raw_line.get("spans", []):
                text = raw_span.get("text", "")
                if not text:
                    continue
                spans.append(
                    Span(
                        text=text,
                        size=float(raw_span.get("size", 0.0)),
                        flags=int(raw_span.get("flags", 0)),
                        font=str(raw_span.get("font", "")),
                        bbox=_as_bbox(raw_span.get("bbox", (0, 0, 0, 0))),
                    )
                )
            if spans:
                lines.append(Line(spans=spans, bbox=_as_bbox(raw_line.get("bbox", (0, 0, 0, 0)))))
        if lines:
            blocks.append(
                TextBlock(lines=lines, bbox=_as_bbox(raw_block.get("bbox", (0, 0, 0, 0))))
            )
    _mark_vector_bullets(drawings, blocks)
    return blocks


def _is_vector_bullet(drawing: dict) -> bool:
    rect = drawing.get("rect")
    if rect is None or drawing.get("type") not in {"f", "fs"}:
        return False
    if not drawing.get("fill"):
        return False
    if not (1.0 <= rect.width <= 10.0 and 1.0 <= rect.height <= 10.0):
        return False
    items = drawing.get("items") or []
    return bool(items) and all(item and item[0] in {"c", "l", "re"} for item in items)


def _mark_vector_bullets(drawings: list[dict], blocks: list[TextBlock]) -> None:
    """Attach small filled circles/rectangles immediately left of a text line."""
    bullets = [drawing for drawing in drawings if _is_vector_bullet(drawing)]
    if not bullets:
        return

    for block in blocks:
        if not block.lines:
            continue
        first = block.lines[0]
        text = first.text.lstrip()
        if text[:1] in set("•◦▪●○\uf0a7\uf0a8\uf0b7\uf0d8"):
            continue
        y0, y1 = first.bbox[1], first.bbox[3]
        for drawing in bullets:
            rect = drawing["rect"]
            center_y = (rect.y0 + rect.y1) / 2.0
            gap = block.bbox[0] - rect.x1
            if y0 - 3.0 <= center_y <= y1 + 3.0 and 0.0 <= gap <= 24.0:
                block.vector_bullet = True
                block.bullet_x0 = rect.x0
                break


def _tables(page: pymupdf.Page, drawings: list[dict]) -> tuple[list[TableBlock], list[str]]:
    found: list[TableBlock] = []
    page_warnings: list[str] = []
    try:
        # Do not pay table detection cost on pure-text pages. The default strategy is
        # line-based on purpose; borderless tables are out of scope for v1. The caller
        # already fetched the drawings for bullet detection, so reuse them.
        if not drawings:
            return [], page_warnings
        finder = page.find_tables()
        for table in finder.tables:
            rows = table.extract() or []
            markdown = table_to_gfm(rows)
            if markdown is None:
                continue
            found.append(TableBlock(rows=rows, bbox=_as_bbox(table.bbox), markdown=markdown))
    except Exception as exc:
        logger.warning("Table detection failed on page %s: %s", page.number + 1, exc)
        page_warnings.append(warnings.TABLE_PARSE_FAILED)
    return found, page_warnings


def _page_font_names(page: pymupdf.Page) -> list[str]:
    """BaseFont names are enough to spot the known legacy ASCII-mapped Indic fonts."""
    try:
        return [str(font[3]) for font in page.get_fonts(full=True) if len(font) > 3]
    except Exception:
        return []


def _intersection_ratio(block: BBox, table: BBox) -> float:
    x0 = max(block[0], table[0])
    y0 = max(block[1], table[1])
    x1 = min(block[2], table[2])
    y1 = min(block[3], table[3])
    if x1 <= x0 or y1 <= y0:
        return 0.0
    area = (block[2] - block[0]) * (block[3] - block[1])
    if area <= 0:
        return 0.0
    return ((x1 - x0) * (y1 - y0)) / area


def _drop_table_text(blocks: list[TextBlock], tables: list[TableBlock]) -> list[TextBlock]:
    if not tables:
        return blocks
    kept: list[TextBlock] = []
    for block in blocks:
        ratios = [_intersection_ratio(block.bbox, table.bbox) for table in tables]
        if ratios and max(ratios) >= 0.60:
            continue
        kept.append(block)
    return kept


def _median_body_size(models: list[PageModel]) -> float:
    """Character-weighted median span size.

    A per-character float list was the old shape: a 300-page document allocates ~500k floats
    just to read one number. A Counter of sizes weighted by character count answers the same
    question in one pass over the spans.
    """
    counts: Counter[float] = Counter()
    total = 0
    for model in models:
        table_boxes = [table.bbox for table in model.tables]
        for block in model.text_blocks:
            if any(_intersection_ratio(block.bbox, box) > 0.0 for box in table_boxes):
                continue
            for line in block.lines:
                for span in line.spans:
                    text = span.text.strip()
                    if not text or span.size < 4:
                        continue
                    size = round(span.size, 1)
                    counts[size] += len(text)
                    total += len(text)

    if not total:
        return 12.0

    half = total // 2
    seen = 0
    for size in sorted(counts):
        seen += counts[size]
        if seen > half:
            return size
    return sorted(counts)[-1]


def _page_markdown(
    page: pymupdf.Page,
    model: PageModel,
    median: float,
    include_images: bool,
    images_dir: Path,
    seen_xrefs: set[int],
    max_images: int,
    image_budget: ImageExtractionBudget | None = None,
) -> tuple[str, list[str], bool]:
    warnings_for_page: list[str] = []
    image_links = []
    truncated = False

    if include_images:
        image_links, truncated, image_warnings = extract_page_images(
            page.parent,
            page,
            model.index,
            images_dir,
            seen_xrefs,
            max_images,
            budget=image_budget,
        )
        warnings_for_page.extend(image_warnings)

    layout: list[LayoutItem] = [
        LayoutItem(id=f"t{index}", bbox=block.bbox, kind="text", payload=block)
        for index, block in enumerate(model.text_blocks)
    ]
    layout.extend(
        LayoutItem(id=f"b{index}", bbox=table.bbox, kind="table", payload=table)
        for index, table in enumerate(model.tables)
    )
    # Images with a placement rect join the layout so a full-width figure acts as a barrier;
    # images without a rect keep the old "append after the page body" behaviour.
    trailing_images = []
    for index, link in enumerate(image_links):
        if link.bbox is None:
            trailing_images.append(link)
        else:
            layout.append(LayoutItem(id=f"i{index}", bbox=link.bbox, kind="image", payload=link))

    base_x0 = min((item.bbox[0] for item in layout), default=0.0)
    parts: list[str] = []
    for item in order_layout(layout):
        if item.kind == "table":
            # Rendered once when the table was detected; re-rendering it here doubled the
            # escaping/alignment work for every table on every page.
            table = item.payload
            markdown = table.markdown or table_to_gfm(table.rows)
            if markdown:
                parts.append(markdown)
        elif item.kind == "image":
            link = item.payload
            parts.append(f"![{link.alt}](./{link.arcname})")
        else:
            text = emit.emit_text_block(item.payload, median, base_x0)
            if text:
                parts.append(text)

    for link in trailing_images:
        parts.append(f"![{link.alt}](./{link.arcname})")

    return "\n\n".join(parts), warnings_for_page, truncated


def convert(request: dict) -> Conversion:
    input_path = Path(str(request["input_path"]))
    output_dir = Path(str(request["output_dir"]))
    include_images = bool(request.get("include_images"))
    page_separators = bool(request.get("page_separators", True))
    max_pages = int(request.get("max_pages", 0) or 0)
    max_images = int(request.get("max_images", MAX_EXTRACTED_IMAGES) or 0)
    max_bytes = int(request.get("max_bytes", MAX_EXTRACTED_BYTES) or 0)
    raw_pages = str(request.get("pages", "all"))

    try:
        doc = pymupdf.open(input_path)
    except Exception:
        # Corrupt/truncated bytes reached the worker as an unhandled FileDataError and came
        # back a 500; the in-request siblings (pdf-info, extract-text) answer 400, so match
        # them. The worker envelope preserves InvalidRequest's status and code.
        raise InvalidRequest(
            "This file could not be read as a PDF. It may be corrupt or truncated."
        )
    try:
        if doc.needs_pass and not doc.authenticate(""):
            raise EncryptedPdf("Unlock this PDF before processing.")

        pages = _parse_watermark_pages(raw_pages, doc.page_count)
        validate_source_pages(len(pages), limit=max_pages)
        if max_images <= 0:
            max_images = MAX_EXTRACTED_IMAGES
        if max_bytes <= 0:
            max_bytes = MAX_EXTRACTED_BYTES

        models: list[PageModel] = []
        emitted_warnings: list[str] = []
        legacy_indic_font = False
        for index in pages:
            page = doc[index]
            if not legacy_indic_font and has_legacy_indic_font(_page_font_names(page)):
                legacy_indic_font = True
            # `get_drawings()` is one of MuPDF's most expensive calls on vector-heavy
            # pages; bullet detection and the table gate both need it, so fetch it once.
            try:
                drawings = page.get_drawings()
            except Exception:
                drawings = []
            tables, table_warnings = _tables(page, drawings)
            for warning in table_warnings:
                warnings.add(emitted_warnings, warning)
            blocks = _text_blocks(page, drawings)
            blocks = _drop_table_text(blocks, tables)
            has_extracted_text = bool(tables) or any(block.text.strip() for block in blocks)
            model = PageModel(
                index=index,
                text_blocks=blocks,
                tables=tables,
                scanned=False if has_extracted_text else page_is_scanned(page),
                height=float(page.rect.height),
            )
            models.append(model)

        if bool(request.get("strip_headers_footers", True)):
            page_lines = margins.collect_page_lines(models)
            suppressed = margins.detect_repeating_margins(page_lines)
            if suppressed:
                models = margins.suppress_margins(models, suppressed)

        scanned_pages = [model.index for model in models if model.scanned]
        all_scanned = bool(models) and len(scanned_pages) == len(models)
        median = _median_body_size(models)

        if all_scanned:
            early_warnings = [warnings.SCANNED_PAGES]
            if legacy_indic_font:
                warnings.add(early_warnings, warnings.LEGACY_INDIC_FONT)
            return Conversion(
                markdown="",
                page_count=len(pages),
                word_count=0,
                scanned_pages=scanned_pages,
                warnings=early_warnings,
            )

        images_dir = output_dir / "images"
        seen_xrefs: set[int] = set()
        image_budget = ImageExtractionBudget(max_bytes=max_bytes)
        images_truncated = False
        page_texts: list[str] = []
        plain_parts: list[str] = []

        for model in models:
            page = doc[model.index]
            text, page_warnings, truncated = _page_markdown(
                page,
                model,
                median,
                include_images=include_images
                and not images_truncated
                and not image_budget.size_truncated,
                images_dir=images_dir,
                seen_xrefs=seen_xrefs,
                max_images=max_images,
                image_budget=image_budget,
            )
            page_texts.append(text)
            images_truncated = images_truncated or truncated
            for warning in page_warnings:
                if warning not in emitted_warnings:
                    emitted_warnings.append(warning)

            for block in model.text_blocks:
                plain_parts.append(block.text)
            for table in model.tables:
                for row in table.rows:
                    plain_parts.extend(cell or "" for cell in row)

        markdown = emit.normalize_markdown(emit.join_pages(page_texts, separators=page_separators))

        if scanned_pages:
            warnings.add(emitted_warnings, warnings.SCANNED_PAGES)
        if legacy_indic_font:
            warnings.add(emitted_warnings, warnings.LEGACY_INDIC_FONT)
        if images_truncated:
            warnings.add(emitted_warnings, warnings.IMAGE_LIMIT)
        if image_budget.size_truncated:
            warnings.add(emitted_warnings, warnings.IMAGE_SIZE_LIMIT)
        if not markdown:
            warnings.add(emitted_warnings, warnings.NO_TEXT)

        image_files: list[tuple[str, Path]] = []
        if include_images and images_dir.is_dir():
            for path in sorted(images_dir.iterdir()):
                if path.is_file():
                    image_files.append((f"images/{path.name}", path))

        return Conversion(
            markdown=markdown,
            page_count=len(pages),
            word_count=emit.word_count(plain_parts),
            scanned_pages=scanned_pages,
            warnings=emitted_warnings,
            images_truncated=images_truncated or image_budget.size_truncated,
            image_files=image_files,
        )
    finally:
        doc.close()
