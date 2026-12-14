"""SVG XML and external-reference validation, shared by the upload gate and tasks.

Pure Python + lxml (no FastAPI): ``app.validation`` imports ``UploadFile``, so tasks cannot
import the gate module itself. Both layers run the same check before an SVG can be passed
through or rasterised by ``resvg_py``, which otherwise resolves local filesystem paths in
``<image href>``, ``<image xlink:href>``, and ``<feImage href>``.
"""

from __future__ import annotations

from lxml import etree

from app.errors import InvalidRequest

SVG_PARSE_DETAIL = "This SVG could not be parsed — upload a valid SVG file."
SVG_EXTERNAL_REF_DETAIL = "This SVG contains external resource references, which are not allowed."


def _xml_localname(name: str) -> str:
    if name.startswith("{"):
        return name.rsplit("}", 1)[1]
    return name


def _is_safe_svg_href(value: str) -> bool:
    """Allow only in-document fragment references (#...) and inline data: URIs."""
    stripped = value.strip()
    if not stripped:
        return False
    return stripped.startswith("#") or stripped.lower().startswith("data:")


def validate_svg_security(svg_data: bytes | str) -> None:
    """Parse SVG XML safely and reject DTDs, entities, and external href references.

    Raises ``InvalidRequest`` (HTTP 400) if the SVG is malformed XML, declares a DTD/entity,
    does not have an ``<svg>`` root element, or contains any ``href`` / ``xlink:href``
    attribute whose value does not start with ``#`` or ``data:`` (case-insensitive after
    stripping whitespace).
    """
    raw = svg_data.encode("utf-8") if isinstance(svg_data, str) else svg_data
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        huge_tree=False,
    )
    try:
        root = etree.fromstring(raw, parser=parser)
    except (etree.XMLSyntaxError, ValueError):
        raise InvalidRequest(SVG_PARSE_DETAIL)

    docinfo = root.getroottree().docinfo
    if docinfo.doctype:
        raise InvalidRequest(SVG_PARSE_DETAIL)

    if not isinstance(root.tag, str) or _xml_localname(root.tag).lower() != "svg":
        raise InvalidRequest(SVG_PARSE_DETAIL)

    for elem in root.iter():
        if not isinstance(elem.tag, str):
            continue
        for attr_name, attr_val in elem.attrib.items():
            if _xml_localname(attr_name).lower() == "href":
                if not _is_safe_svg_href(attr_val or ""):
                    raise InvalidRequest(SVG_EXTERNAL_REF_DETAIL)
