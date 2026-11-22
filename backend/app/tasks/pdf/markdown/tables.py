"""GFM table emission.

`Table.to_markdown()` does not escape pipes, so a cell containing `A|B` produces invalid GFM.
Use `Table.extract()`, coerce None to "", and build the table here.
"""

from __future__ import annotations

import re

_WHITESPACE = re.compile(r"\s+")


def _cell(value: str | None) -> str:
    return "" if value is None else str(value)


def escape_table_cell(value: str | None) -> str:
    text = _cell(value).replace("\r\n", "\n").replace("\r", "\n")
    text = "\n".join(_WHITESPACE.sub(" ", part).strip() for part in text.split("\n"))
    text = text.replace("\\", "\\\\")
    text = text.replace("|", "\\|")
    return text.replace("\n", "<br>")


def table_to_gfm(rows: list[list[str | None]]) -> str | None:
    """Return a GFM table, or None when the extraction is too small to be a table."""
    cleaned = [[_cell(cell).strip() for cell in row] for row in rows]
    cleaned = [row for row in cleaned if any(cell for cell in row)]
    if len(cleaned) < 2:
        return None

    width = max(len(row) for row in cleaned)
    if width < 2:
        return None
    for row in cleaned:
        row.extend([""] * (width - len(row)))

    header = cleaned[0]
    lines = [
        "| " + " | ".join(escape_table_cell(cell) for cell in header) + " |",
        "| " + " | ".join("---" for _ in header) + " |",
    ]
    for row in cleaned[1:]:
        lines.append("| " + " | ".join(escape_table_cell(cell) for cell in row) + " |")
    return "\n".join(lines)
