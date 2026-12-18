"""pdf_info: what a PDF is made of, before anyone changes it."""

from __future__ import annotations

from typing import Any

from ..common import MM
from .loading import PDFIUM_LOCK, frame_of, open_pdfium, read_pdf

_META_KEYS = {
    "/Title": "title", "/Author": "author", "/Subject": "subject", "/Keywords": "keywords",
    "/Creator": "creator", "/Producer": "producer", "/CreationDate": "created", "/ModDate": "modified",
}
_FIELD_TYPES = {"/Tx": "text", "/Btn": "button", "/Ch": "choice", "/Sig": "signature"}


def pdf_info(data: bytes, password: str | None = None) -> dict[str, Any]:
    reader = read_pdf(data, password)
    info: dict[str, Any] = {
        "pages": len(reader.pages),
        "pdf_version": reader.pdf_header.lstrip("%PDF-") if reader.pdf_header else None,
        "encrypted": reader.is_encrypted,
    }

    sizes: dict[str, list[int]] = {}
    for index, page in enumerate(reader.pages):
        frame = frame_of(page)
        label = f"{round(frame.width / MM)} x {round(frame.height / MM)} mm" + (f", turned {frame.rotation}" if frame.rotation else "")
        sizes.setdefault(label, []).append(index + 1)
    info["page_sizes"] = {label: _ranges(pages) for label, pages in sizes.items()}

    with PDFIUM_LOCK:
        doc = open_pdfium(data, password)
        try:
            without_text = []
            for index in range(len(doc)):
                page = doc[index]
                text_page = page.get_textpage()
                if text_page.count_chars() == 0:
                    without_text.append(index + 1)
                text_page.close()
                page.close()
        finally:
            doc.close()
    info["pages_without_text"] = _ranges(without_text) if without_text else "none"
    if without_text:
        info["pages_without_text_note"] = "these pages carry no text layer (scans or drawings): text on them cannot be searched, anchored to or redacted by words"

    meta = reader.metadata or {}
    info["metadata"] = {name: str(meta[key]) for key, name in _META_KEYS.items() if meta.get(key)}

    fields = reader.get_fields() or {}
    root = reader.trailer["/Root"]
    acro = root.get("/AcroForm")
    acro = acro.get_object() if acro is not None else None
    form: dict[str, Any] = {"fields": len(fields)}
    if fields:
        kinds: dict[str, int] = {}
        for field in fields.values():
            kind = _FIELD_TYPES.get(str(field.get("/FT")), "other")
            kinds[kind] = kinds.get(kind, 0) + 1
        form["by_type"] = kinds
    if acro is not None and acro.get("/XFA") is not None:
        form["xfa"] = "yes (an XFA form: its AcroForm fields are filled, XFA-only parts are not)"
    info["form"] = form

    signatures = []
    for name, field in fields.items():
        if field.get("/FT") != "/Sig":
            continue
        value = field.get("/V")
        entry: dict[str, Any] = {"field": name, "signed": value is not None}
        if value is not None:
            value = value.get_object()
            for key, label in (("/Name", "name"), ("/M", "time"), ("/Reason", "reason"), ("/Location", "location")):
                if value.get(key):
                    entry[label] = str(value[key])
        signatures.append(entry)
    info["signatures"] = signatures or "none"

    try:
        attachments = list(reader.attachments.keys())
    except Exception:  # a broken name tree is not worth failing the whole answer for
        attachments = []
    info["attachments"] = attachments or "none"
    names = root.get("/Names")
    names = names.get_object() if names is not None else None
    has_js = bool(names is not None and names.get("/JavaScript") is not None)
    open_action = root.get("/OpenAction")
    if open_action is not None:
        action = open_action.get_object()
        has_js = has_js or (hasattr(action, "get") and action.get("/S") == "/JavaScript")
    info["javascript"] = "yes" if has_js else "no"
    return info


def _ranges(pages: list[int]) -> str:
    """[1,2,3,5] -> '1-3, 5'."""
    if not pages:
        return ""
    out, start, prev = [], pages[0], pages[0]
    for page in pages[1:] + [None]:  # type: ignore[list-item]
        if page is not None and page == prev + 1:
            prev = page
            continue
        out.append(f"{start}-{prev}" if prev != start else str(start))
        if page is not None:
            start = prev = page
    return ", ".join(out)
