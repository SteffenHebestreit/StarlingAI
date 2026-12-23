import io

import pypdf
import pytest
from pypdf.generic import IndirectObject

from conftest import FIRM, IBAN, PERSON, text_of
from pdf_mcp.common import PdfToolError
from pdf_mcp.ops import redact


def _all_stream_bytes(data: bytes) -> bytes:
    """Every object of the file, streams decompressed: the place hidden text would survive."""
    reader = pypdf.PdfReader(io.BytesIO(data))
    numbers = {(num, gen) for gen, objs in reader.xref.items() for num in objs}
    numbers |= {(num, 0) for num in reader.xref_objStm}
    out = []
    for num, gen in sorted(numbers):
        try:
            obj = reader.get_object(IndirectObject(num, gen, reader))
        except Exception:
            continue
        if hasattr(obj, "get_data"):
            try:
                out.append(obj.get_data())
            except Exception:
                continue
        else:
            out.append(repr(obj).encode("utf-8", "replace"))
    return b"\n".join(out)


def test_redact_name_and_iban(letter_pdf):
    data, note = redact.redact(letter_pdf, texts=[PERSON], patterns=[r"DE\d{2}(\s?\d{4}){4}\s?\d{2}"])
    assert "searched again" in note
    for page in (0, 1):
        assert PERSON not in text_of(data, page)
    assert IBAN not in text_of(data, 0)
    # The rest stays searchable.
    assert "Rechnung Nr. 2026-0042" in text_of(data, 0)
    assert "bestätigt die Bestellung" in text_of(data, 1)
    # The removed words are nowhere in the file, not even in a stream or the properties.
    raw = _all_stream_bytes(data) + data
    assert b"Lindqvist" not in raw
    meta = pypdf.PdfReader(io.BytesIO(data)).metadata or {}
    assert "Title" in note and "/Title" not in meta  # the title named the person
    assert meta.get("/Author") == FIRM


def test_page_without_hits_is_kept_as_is(letter_pdf):
    data, note = redact.redact(letter_pdf, texts=["Betrag: 128,40 EUR"])
    assert "on page 1;" in note
    reader = pypdf.PdfReader(io.BytesIO(data))
    # Page 1 is rebuilt as a picture; page 2 had nothing to remove and is the original page.
    assert "/XObject" in reader.pages[0]["/Resources"]
    assert "/XObject" not in reader.pages[1]["/Resources"]
    assert "Vertragsbestätigung" in text_of(data, 1)
    assert "Betrag" not in text_of(data, 0)


def test_area_on_a_scan(scan_pdf):
    with pytest.raises(PdfToolError, match="no text layer"):
        redact.redact(scan_pdf, texts=["irgendwas"])
    data, note = redact.redact(scan_pdf, areas=[{"page": 1, "x": 20, "y": 60, "width": 140, "height": 15}])
    assert "given areas" in note
    from pdf_mcp.ops.render import render_page
    from PIL import Image

    png, _ = render_page(data, dpi=72)
    image = Image.open(io.BytesIO(png)).convert("L")
    # The middle of the area is black now (it was white paper before).
    x, y = int(90 / 25.4 * 72), int(67 / 25.4 * 72)
    assert image.getpixel((x, y)) < 40


def test_final_search_refuses_a_leak(letter_pdf):
    import re

    with pytest.raises(PdfToolError, match="still readable on page 1"):
        redact._check_gone(letter_pdf, [re.compile("Lindqvist", re.IGNORECASE)])


def test_nothing_found(letter_pdf):
    with pytest.raises(PdfToolError, match="nothing to remove"):
        redact.redact(letter_pdf, texts=["Zitronenmelisse"])
    with pytest.raises(PdfToolError, match="not a valid regular expression"):
        redact.redact(letter_pdf, patterns=["("])


def test_form_values_are_reached(form_pdf):
    from pdf_mcp.ops import forms

    filled, _ = forms.form_fill(form_pdf, {"kunde": PERSON})
    data, _ = redact.redact(filled, texts=[PERSON])
    assert PERSON not in text_of(data)
    assert not pypdf.PdfReader(io.BytesIO(data)).get_fields()
