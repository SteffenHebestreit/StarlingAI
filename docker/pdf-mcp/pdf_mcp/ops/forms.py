"""Form fields: list them, fill them, flatten a document so nothing in it can be edited any more."""

from __future__ import annotations

import difflib
import io
from typing import Any

import pypdf
import pypdfium2.raw as pdfium_c
from pypdf.generic import NameObject

from ..common import MM, PdfToolError
from .loading import PDFIUM_LOCK, frame_of, open_pdfium, read_pdf, save, signed_note

FF_READONLY = 1 << 0
FF_REQUIRED = 1 << 1
FF_MULTILINE = 1 << 12
FF_RADIO = 1 << 15
FF_PUSHBUTTON = 1 << 16
FF_COMBO = 1 << 17
FF_EDIT = 1 << 18
FF_MULTISELECT = 1 << 21

_TRUE = {"true", "yes", "ja", "1", "x", "on", "checked", "an"}
_FALSE = {"false", "no", "nein", "0", "off", "unchecked", "aus", ""}


def _flags(field: Any) -> int:
    try:
        return int(field.get("/Ff", 0))
    except (TypeError, ValueError):
        return 0


def _kind(field: Any) -> str:
    ft = field.get("/FT")
    flags = _flags(field)
    if ft == "/Tx":
        return "text"
    if ft == "/Btn":
        if flags & FF_PUSHBUTTON:
            return "pushbutton"
        return "radio" if flags & FF_RADIO else "checkbox"
    if ft == "/Ch":
        return "dropdown" if flags & FF_COMBO else "listbox"
    if ft == "/Sig":
        return "signature"
    return "other"


def _states(field: Any) -> list[str]:
    states = field.get("/_States_") or []
    return [str(s) for s in states if str(s) != "/Off"]


def _options(field: Any) -> list[tuple[str, str]]:
    """(export value, shown text) of a choice field."""
    out = []
    for item in field.get("/Opt") or []:
        item = item.get_object() if hasattr(item, "get_object") else item
        if isinstance(item, (list, pypdf.generic.ArrayObject)) and len(item) >= 2:
            out.append((str(item[0]), str(item[1])))
        else:
            out.append((str(item), str(item)))
    return out


def _qualified_name(annot: Any) -> str:
    parts, node, seen = [], annot, 0
    while node is not None and seen < 50:
        if node.get("/T") is not None:
            parts.append(str(node["/T"]))
        parent = node.get("/Parent")
        node = parent.get_object() if parent is not None else None
        seen += 1
    return ".".join(reversed(parts))


def _widget_places(reader: pypdf.PdfReader) -> dict[str, list[dict[str, Any]]]:
    """Field name -> where its widgets are: page and visible box in mm."""
    places: dict[str, list[dict[str, Any]]] = {}
    for index, page in enumerate(reader.pages):
        frame = frame_of(page)
        for ref in page.get("/Annots") or []:
            annot = ref.get_object()
            if annot.get("/Subtype") != "/Widget":
                continue
            rect = [float(v) for v in annot.get("/Rect", [0, 0, 0, 0])]
            u, v, w, h = frame.user_box_to_visible((min(rect[0], rect[2]), min(rect[1], rect[3]), max(rect[0], rect[2]), max(rect[1], rect[3])))
            places.setdefault(_qualified_name(annot), []).append(
                {"page": index + 1, "box_mm": [round(u / MM, 1), round(v / MM, 1), round(w / MM, 1), round(h / MM, 1)]})
    return places


def form_fields(data: bytes, password: str | None = None) -> dict[str, Any]:
    reader = read_pdf(data, password)
    fields = reader.get_fields() or {}
    places = _widget_places(reader)
    out = []
    for name, field in fields.items():
        kind = _kind(field)
        if kind == "other" and field.get("/Kids") is not None and field.get("/FT") is None:
            continue  # a pure grouping node; its children are listed by their full names
        flags = _flags(field)
        entry: dict[str, Any] = {"name": name, "type": kind}
        value = field.get("/V")
        if value is not None and kind != "signature":
            entry["value"] = str(value)
        if kind == "signature":
            entry["signed"] = value is not None
        if kind in ("checkbox", "radio"):
            entry["options"] = [s.lstrip("/") for s in _states(field)]
        if kind in ("dropdown", "listbox"):
            entry["options"] = [shown if shown == export else f"{shown} (value {export})" for export, shown in _options(field)]
            if flags & FF_EDIT:
                entry["free_text"] = True
        if kind == "text":
            if flags & FF_MULTILINE:
                entry["multiline"] = True
            if field.get("/MaxLen") is not None:
                entry["max_length"] = int(field["/MaxLen"])
        if flags & FF_READONLY:
            entry["read_only"] = True
        if flags & FF_REQUIRED:
            entry["required"] = True
        if field.get("/TU"):
            entry["tooltip"] = str(field["/TU"])
        if name in places:
            entry["where"] = places[name]
        out.append(entry)
    acro = reader.trailer["/Root"].get("/AcroForm")
    xfa = acro is not None and acro.get_object().get("/XFA") is not None
    result: dict[str, Any] = {"fields": out, "count": len(out)}
    if xfa:
        result["xfa_note"] = "the form also carries XFA; filling sets its AcroForm fields and removes the XFA part so viewers show them"
    if not out:
        result["note"] = "the PDF has no form fields; to write onto it anyway, use pdf_stamp with a position or an anchor text"
    return result


def _value_for(name: str, field: Any, value: Any) -> str | list[str]:
    kind = _kind(field)
    flags = _flags(field)
    if kind == "signature":
        raise PdfToolError(f"'{name}' is a signature field: sign it with pdf_sign")
    if kind == "pushbutton":
        raise PdfToolError(f"'{name}' is a push button and holds no value")
    if flags & FF_READONLY:
        raise PdfToolError(f"'{name}' is read-only in this form")
    if kind == "checkbox":
        states = _states(field) or ["/Yes"]
        text = str(value).strip().lower() if not isinstance(value, bool) else ("true" if value else "false")
        if text in _TRUE:
            return states[0]
        if text in _FALSE:
            return "/Off"
        match = [s for s in states if s.lstrip("/").lower() == text.lstrip("/")]
        if match:
            return match[0]
        raise PdfToolError(f"'{name}' is a checkbox: pass true or false")
    if kind == "radio":
        states = _states(field)
        text = str(value).strip().lstrip("/").lower()
        match = [s for s in states if s.lstrip("/").lower() == text]
        if not match:
            raise PdfToolError(f"'{name}' takes one of: {', '.join(s.lstrip('/') for s in states)}")
        return match[0]
    if kind in ("dropdown", "listbox"):
        options = _options(field)
        wanted = value if isinstance(value, list) else [value]
        chosen = []
        for item in wanted:
            text = str(item).strip()
            match = [export for export, shown in options if text.lower() in (export.lower(), shown.lower())]
            if match:
                chosen.append(match[0])
            elif not options or flags & FF_EDIT:
                chosen.append(text)
            else:
                raise PdfToolError(f"'{name}' takes one of: {', '.join(shown for _, shown in options)}")
        if len(chosen) > 1 and not flags & FF_MULTISELECT:
            raise PdfToolError(f"'{name}' takes a single option")
        return chosen if len(chosen) > 1 else chosen[0]
    if isinstance(value, bool):
        return "Ja" if value else "Nein"
    text = "" if value is None else str(value)
    if field.get("/MaxLen") is not None and len(text) > int(field["/MaxLen"]):
        raise PdfToolError(f"'{name}' takes at most {int(field['/MaxLen'])} characters, got {len(text)}")
    return text


def form_fill(data: bytes, values: dict[str, Any], *, flatten_after: bool = False, password: str | None = None) -> tuple[bytes, str]:
    if not values:
        raise PdfToolError("values is empty: pass the field names and what goes into them (pdf_form_fields lists them)")
    reader = read_pdf(data, password)
    fields = reader.get_fields() or {}
    if not fields:
        raise PdfToolError("the PDF has no form fields; to write onto it anyway, use pdf_stamp")
    unknown = [n for n in values if n not in fields]
    if unknown:
        hints = []
        for name in unknown[:5]:
            close = difflib.get_close_matches(name, list(fields), n=3, cutoff=0.5)
            hints.append(f"'{name}'" + (f" (did you mean {', '.join(repr(c) for c in close)}?)" if close else ""))
        raise PdfToolError("no such field: " + "; ".join(hints) + ". pdf_form_fields lists the field names.")
    prepared = {name: _value_for(name, fields[name], value) for name, value in values.items()}

    writer = pypdf.PdfWriter(clone_from=reader)
    acro = writer._root_object.get("/AcroForm")
    if acro is not None and acro.get_object().get("/XFA") is not None:
        del acro.get_object()[NameObject("/XFA")]
    writer.update_page_form_field_values(None, prepared, auto_regenerate=False)
    writer.set_need_appearances_writer(True)
    filled = save(writer)

    check = read_pdf(filled, password).get_fields() or {}
    missing = []
    for name, wanted in prepared.items():
        got = check.get(name, {}).get("/V")
        got_values = [str(v) for v in got] if isinstance(got, (list, pypdf.generic.ArrayObject)) else [str(got)]
        wanted_values = wanted if isinstance(wanted, list) else [wanted]
        if [str(w) for w in wanted_values] != got_values:
            missing.append(name)
    if missing:
        raise PdfToolError(f"these fields did not take their value: {', '.join(missing)}")

    note = f"Filled {len(prepared)} field{'s' if len(prepared) != 1 else ''}."
    if flatten_after:
        filled = flatten(filled, password)
        note += " The form is flattened: the values are part of the page and can no longer be edited."
    return filled, note + signed_note(reader)


def flatten(data: bytes, password: str | None = None) -> bytes:
    """Form fields and annotations drawn into the page content, then the form itself removed."""
    read_pdf(data, password)  # the clear error for a wrong password or a non-PDF
    with PDFIUM_LOCK:
        doc = open_pdfium(data, password)
        try:
            doc.init_forms()
            for index in range(len(doc)):
                page = doc[index]
                if doc.formenv is not None:
                    page.flatten()
                else:  # no form: pypdfium2 wants a form environment, PDFium itself flattens annotations without one
                    pdfium_c.FPDFPage_Flatten(page.raw, pdfium_c.FLAT_NORMALDISPLAY)
                page.close()
            buffer = io.BytesIO()
            doc.save(buffer)
        finally:
            doc.close()
    reader = read_pdf(buffer.getvalue(), password)
    writer = pypdf.PdfWriter(clone_from=reader)
    if "/AcroForm" in writer._root_object:
        del writer._root_object[NameObject("/AcroForm")]
    for page in writer.pages:
        annots = page.get("/Annots")
        if annots is None:
            continue
        kept = [a for a in annots if a.get_object().get("/Subtype") in ("/Link",)]
        if kept:
            page[NameObject("/Annots")] = pypdf.generic.ArrayObject(kept)
        else:
            del page[NameObject("/Annots")]
    writer.compress_identical_objects(remove_duplicates=False, remove_unreferenced=True)
    return save(writer)
