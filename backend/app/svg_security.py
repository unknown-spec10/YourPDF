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
SVG_DTD_DETAIL = "This SVG declares a document type definition (DTD), which is not allowed."

# Elements whose href resvg actually resolves as a resource. Hyperlink <a href> and
# animation references are inert in the renderer and remain allowed.
_RESOURCE_HREF_ELEMENTS = frozenset({"image", "feimage", "use", "script", "link"})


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


def validate_svg_security(svg_data: bytes | str) -> etree._Element:
    """Parse SVG XML safely and reject internal DTD subsets and external href references.

    Returns the parsed root ``<svg>`` element so callers can inspect its attributes without
    parsing the document a second time.

    Raises ``InvalidRequest`` (HTTP 400) if the SVG is malformed XML, declares a DTD
    internal subset (``<!ENTITY`` surface; a bare ``PUBLIC``/``SYSTEM`` doctype with no
    subset — as Illustrator/Inkscape emit — is allowed), does not have an ``<svg>`` root
    element, or a resource-loading element (``image``, ``feImage``, ``use``, ``script``,
    ``link``) carries an ``href`` / ``xlink:href`` whose value does not start with ``#``
    or ``data:`` (case-insensitive after stripping whitespace). Hyperlink ``<a href>``
    is inert in the renderer and allowed.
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
    # lxml's docinfo.doctype excludes any internal subset; declared entities live on
    # internalDTD. A bare PUBLIC/SYSTEM doctype (no subset) has no entity declarations.
    internal_dtd = docinfo.internalDTD
    if internal_dtd is not None and internal_dtd.entities():
        raise InvalidRequest(SVG_DTD_DETAIL)

    if not isinstance(root.tag, str) or _xml_localname(root.tag).lower() != "svg":
        raise InvalidRequest(SVG_PARSE_DETAIL)

    for elem in root.iter():
        if not isinstance(elem.tag, str):
            continue
        if _xml_localname(elem.tag).lower() not in _RESOURCE_HREF_ELEMENTS:
            continue
        for attr_name, attr_val in elem.attrib.items():
            if _xml_localname(attr_name).lower() == "href":
                if not _is_safe_svg_href(attr_val or ""):
                    raise InvalidRequest(SVG_EXTERNAL_REF_DETAIL)

    return root
