"""Test documents, made fresh for each session. Every name, firm and number in them is invented."""

from __future__ import annotations

import io
import os
import sys

import pypdf
import pypdfium2 as pdfium
import pytest
from PIL import Image, ImageDraw
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

PERSON = "Mira Lindqvist"
FIRM = "Kräuterkontor Moosgrund"
IBAN = "DE00 1234 5678 9012 3456 78"  # checksum 00: not a valid account


def text_of(data: bytes, page: int = 0, password: str | None = None) -> str:
    doc = pdfium.PdfDocument(data, password=password)
    try:
        text_page = doc[page].get_textpage()
        return text_page.get_text_range()
    finally:
        doc.close()


def char_box_of(data: bytes, needle: str, page: int = 0) -> tuple[float, float, float, float]:
    """Bounding box (left, bottom, right, top) of the first occurrence of needle."""
    doc = pdfium.PdfDocument(data)
    try:
        tp = doc[page].get_textpage()
        searcher = tp.search(needle)
        found = searcher.get_next()
        assert found, f"{needle!r} not found on page {page + 1}"
        start, count = found
        boxes = [tp.get_charbox(i) for i in range(start, start + count)]
        return min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)
    finally:
        doc.close()


@pytest.fixture(scope="session")
def letter_pdf() -> bytes:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setTitle(f"Rechnung für {PERSON}")
    c.setAuthor(FIRM)
    c.setFont("Helvetica-Bold", 16)
    c.drawString(72, 770, FIRM)
    c.setFont("Helvetica", 11)
    for i, line in enumerate(["Rechnung Nr. 2026-0042", f"Kundin: {PERSON}", f"IBAN: {IBAN}",
                              "Betrag: 128,40 EUR", "Vielen Dank für Ihren Einkauf."]):
        c.drawString(72, 730 - i * 18, line)
    c.showPage()
    c.setFont("Helvetica-Bold", 14)
    c.drawString(72, 770, "Vertragsbestätigung")
    c.setFont("Helvetica", 11)
    c.drawString(72, 740, f"{PERSON} bestätigt die Bestellung.")
    c.line(72, 200, 272, 200)
    c.drawString(72, 186, "Unterschrift Auftraggeber")
    c.showPage()
    c.save()
    return buffer.getvalue()


@pytest.fixture(scope="session")
def form_pdf() -> bytes:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setFont("Helvetica", 11)
    c.drawString(72, 770, "Anmeldung Kräuterkurs")
    form = c.acroForm
    c.drawString(72, 740, "Name:")
    form.textfield(name="kunde", x=140, y=732, width=250, height=18, borderWidth=1)
    c.drawString(72, 700, "AGB gelesen:")
    form.checkbox(name="agb", x=160, y=696, size=14, buttonStyle="check")
    c.drawString(72, 660, "Tarif:")
    form.radio(name="tarif", value="basis", x=140, y=656, size=14, selected=True)
    form.radio(name="tarif", value="pro", x=200, y=656, size=14)
    c.drawString(72, 620, "Land:")
    form.choice(name="land", options=["DE", "AT", "CH"], value="DE", x=140, y=612, width=80, height=18)
    c.drawString(72, 240, "Unterschrift Teilnehmerin")
    c.showPage()
    c.save()
    # An empty signature field, as forms that expect a signature carry one.
    from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
    from pyhanko.sign import fields

    writer = IncrementalPdfFileWriter(io.BytesIO(buffer.getvalue()))
    fields.append_signature_field(writer, fields.SigFieldSpec("unterschrift", on_page=0, box=(72, 170, 272, 230)))
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.fixture(scope="session")
def rotated_pdf() -> bytes:
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setFont("Helvetica", 11)
    c.drawString(72, 770, "Gedrehte Seite")
    c.showPage()
    c.save()
    reader = pypdf.PdfReader(io.BytesIO(buffer.getvalue()))
    writer = pypdf.PdfWriter()
    writer.add_page(reader.pages[0])
    writer.pages[0].rotate(90)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.fixture(scope="session")
def scan_pdf() -> bytes:
    """A page that is only a picture, as a scanner makes it: no text layer."""
    image = Image.new("RGB", (1240, 1754), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle([150, 150, 1090, 260], outline="black", width=6)
    draw.rectangle([150, 400, 900, 440], fill=(40, 40, 40))
    data = io.BytesIO()
    image.save(data, format="PDF", resolution=150)
    return data.getvalue()


@pytest.fixture(scope="session")
def signature_png() -> bytes:
    image = Image.new("RGBA", (600, 200), (255, 255, 255, 0))
    draw = ImageDraw.Draw(image)
    draw.line([(30, 150), (120, 40), (180, 160), (260, 60), (330, 150), (420, 50), (560, 120)], fill=(20, 40, 120, 255), width=8)
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


@pytest.fixture(scope="session")
def certificate() -> tuple[bytes, str]:
    from pdf_mcp.ops.sign import make_certificate

    password = "moosgrund-test-1"
    p12, _ = make_certificate(name=PERSON, password=password, email="mira@example.test", country="DE")
    return p12, password


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
