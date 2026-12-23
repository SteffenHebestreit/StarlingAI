import io

import pypdf
import pytest

from conftest import PERSON
from pdf_mcp.common import PdfToolError
from pdf_mcp.ops import security, sign
from pdf_mcp.ops.sign import SigningMaterial


@pytest.fixture
def material(certificate, signature_png):
    p12, password = certificate
    return SigningMaterial(p12=p12, password=password, image=signature_png)


def _own(material):
    return [sign._load_signer(material).signing_cert.dump()]


def test_sign_above_anchor_and_verify(letter_pdf, material):
    data, note = sign.sign(letter_pdf, material, anchor_text="Unterschrift Auftraggeber", reason="Bestellung bestätigt")
    assert "page 2" in note and "PAdES B-B" in note
    results = sign.verify(data, trust=_own(material))
    assert len(results) == 1
    result = results[0]
    assert result["signer"] == PERSON
    assert result["intact"] and result["valid"] and result["trusted"]
    assert result["covers"] == "entire file"
    assert result["certificate"] == "self-signed"
    # The visible box sits above the anchor line on page 2.
    reader = pypdf.PdfReader(io.BytesIO(data))
    widget = [a.get_object() for a in reader.pages[1]["/Annots"] if a.get_object().get("/FT") == "/Sig" or a.get_object().get("/Parent")]
    rect = [float(v) for v in widget[0]["/Rect"]]
    assert rect[1] > 186


def _crowded_pdf() -> bytes:
    """A signature line right under other text, with free space below it."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setFont("Helvetica", 11)
    for i, line in enumerate(["Angebot Kräuterkontor Moosgrund", "Salbei 4,20 EUR", "Zahlbar innerhalb von 14 Tagen"]):
        c.drawString(72, 520 + (2 - i) * 16, line)
    c.drawString(72, 500, "Ort, Datum, Unterschrift")
    c.showPage()
    c.save()
    return buffer.getvalue()


def _sig_rect(data: bytes) -> list[float]:
    reader = pypdf.PdfReader(io.BytesIO(data))
    widgets = [a.get_object() for a in reader.pages[0]["/Annots"]]
    return [float(v) for v in widgets[0]["/Rect"]]


def test_a_box_next_to_a_line_with_text_above_goes_where_the_page_is_free(material):
    data, note = sign.sign(_crowded_pdf(), material, anchor_text="Unterschrift")
    assert "below 'Unterschrift' (the space above it is not empty)" in note
    assert "covers something" not in note
    x0, y0, x1, y1 = _sig_rect(data)
    assert y1 < 500  # under the signature line, clear of the text above it


def test_a_blacked_out_bar_above_the_line_counts_as_taken(material):
    """A redacted line has no text left, only a black bar: black writing on it could not be read."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.rect(150, 512, 200, 12, stroke=0, fill=1)
    c.setFont("Helvetica", 11)
    c.drawString(72, 500, "Ort, Datum, Unterschrift")
    c.showPage()
    c.save()
    data, note = sign.sign(buffer.getvalue(), material, anchor_text="Unterschrift")
    assert "below 'Unterschrift'" in note
    assert _sig_rect(data)[3] < 500


def test_a_box_over_text_is_refused_unless_covering_is_meant(material):
    """A note beside a finished signature over text was passed over, and the placement reported as
    checked: a signature cannot be moved afterwards, so nothing is signed."""
    crowded = _crowded_pdf()
    with pytest.raises(PdfToolError, match=r"nothing was signed: the box above 'Unterschrift' at \[.*\] mm on page 1 covers something"):
        sign.sign(crowded, material, anchor_text="Unterschrift", anchor_place="above")
    with pytest.raises(PdfToolError, match="nothing was signed"):
        sign.sign(crowded, material, page="1", box=[20, 98, 80, 18])  # over the lines 102-114 mm down
    data, note = sign.sign(crowded, material, anchor_text="Unterschrift", anchor_place="above", allow_covering=True)
    assert "above 'Unterschrift'" in note and "over what is on the page there, as asked" in note
    assert _sig_rect(data)[1] > 500
    # Over a placeholder is what "over" asks for.
    _, note = sign.sign(crowded, material, anchor_text="Unterschrift", anchor_place="over")
    assert "as asked" in note


def test_on_a_scan_a_box_over_the_picture_is_refused_and_an_empty_place_signed(scan_pdf, material):
    """A scan has no text layer to find a place by: the page is checked as shown. Its dark bar lies
    25-152 mm across, 68-75 mm down."""
    with pytest.raises(PdfToolError, match="covers something"):
        sign.sign(scan_pdf, material, page="1", box=[30, 60, 80, 20])
    data, note = sign.sign(scan_pdf, material, page="1", box=[120, 240, 60, 25])
    assert "page 1" in note and "covers something" not in note and "as asked" not in note
    assert sign.verify(data, trust=_own(material))[0]["valid"]


def _turned_page(rotation: int) -> bytes:
    """An empty A4 page as a scanner stores it: landscape, turned to be read portrait (or upside down)."""
    from reportlab.lib.pagesizes import A4

    width, height = A4 if rotation in (0, 180) else (A4[1], A4[0])
    writer = pypdf.PdfWriter()
    page = writer.add_blank_page(width=width, height=height)
    if rotation:
        page.rotate(rotation)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _shown_parts(data: bytes):
    """The signed page as a reader sees it, in mm from the top-left: where the blue picture lies and
    where the dark writing (name and time) lies."""
    import pypdfium2 as pdfium
    from PIL import ImageChops, ImageFilter

    scale = 4
    doc = pdfium.PdfDocument(data)
    doc.init_forms()  # a signature box is a form field: drawn as pdf_render_page draws it
    shown = doc[0].render(scale=scale, may_draw_forms=True).to_pil().convert("RGB")
    mm = 72 / 25.4 * scale
    assert (round(shown.width / mm), round(shown.height / mm)) == (210, 297)
    r, g, b = shown.split()
    # Shrunk by a pixel all round: the text's edges come out coloured, blue among them, one pixel
    # wide; the picture's strokes are some six.
    blue = ImageChops.subtract(b, r).point(lambda v: 255 if v > 60 else 0).filter(ImageFilter.MinFilter(3))
    dark = ImageChops.lighter(ImageChops.lighter(r, g), b).point(lambda v: 255 if v < 90 else 0)
    assert blue.getbbox() and dark.getbbox()
    return tuple(e / mm for e in blue.getbbox()), tuple(e / mm for e in dark.getbbox())


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_the_signature_stands_upright_on_a_turned_page(material, rotation):
    """A scan stored landscape and turned to be read portrait: the signature lay on its side, squeezed
    into the box's short edge, because its picture was drawn for the page as stored."""
    data, note = sign.sign(_turned_page(rotation), material, page="1", box=[130, 240, 60, 25])
    assert "covers something" not in note
    (left, top, right, bottom), (_, text_top, _, text_bottom) = _shown_parts(data)
    # Upright: the zigzag is about four times as wide as it is tall, and on its side it would be tall.
    assert right - left > 2 * (bottom - top)
    # Inside the box as the reader sees it, picture above the name and the time.
    assert 130 - 0.5 <= left and right <= 190 + 0.5 and 240 - 0.5 <= top and bottom <= 265 + 0.5
    assert right - left > 25  # the zigzag spans most of the picture, some 37 mm of the box's 60
    assert text_top > bottom - 0.5 and text_bottom <= 265 + 0.5


def test_an_existing_field_on_a_turned_page_is_signed_upright(material):
    from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
    from pyhanko.sign import fields

    from pdf_mcp.ops.loading import frame_of

    blank = _turned_page(270)
    frame = frame_of(pypdf.PdfReader(io.BytesIO(blank)).pages[0])
    mm = 72 / 25.4
    rect = tuple(round(v) for v in frame.box_to_user(130 * mm, 240 * mm, 60 * mm, 25 * mm))
    writer = IncrementalPdfFileWriter(io.BytesIO(blank), strict=False)
    fields.append_signature_field(writer, fields.SigFieldSpec(sig_field_name="unterschrift", on_page=0, box=rect))
    out = io.BytesIO()
    writer.write(out)

    data, _ = sign.sign(out.getvalue(), material, field_name="unterschrift")
    (left, top, right, bottom), _ = _shown_parts(data)
    assert right - left > 2 * (bottom - top)
    assert 130 - 0.5 <= left and right <= 190 + 0.5


def test_the_box_shows_the_time_in_the_signers_zone_and_names_it(letter_pdf, material, monkeypatch):
    seen = []
    real = sign._appearance
    monkeypatch.setattr(sign, "_appearance", lambda path, w, h, name, when, image, reason, **kw: (seen.append(when), real(path, w, h, name, when, image, reason, **kw)))
    sign.sign(letter_pdf, material, time_zone="Europe/Berlin")
    sign.sign(letter_pdf, material, time_zone="Not/AZone")
    assert seen[0].tzinfo.key == "Europe/Berlin"
    assert seen[1].utcoffset() is not None  # an unknown zone falls back to the server's, still named
    import datetime as dt
    from zoneinfo import ZoneInfo
    assert sign.time_line(dt.datetime(2026, 12, 18, 10, 48, tzinfo=ZoneInfo("Europe/Berlin"))) == "18.12.2026 10:48 CET"
    assert sign.time_line(dt.datetime(2026, 7, 1, 9, 5, tzinfo=ZoneInfo("Europe/Berlin"))) == "01.07.2026 09:05 CEST"


def test_untrusted_without_own_certificate(letter_pdf, material):
    data, _ = sign.sign(letter_pdf, material)
    result = sign.verify(data)[0]
    assert result["intact"] and result["valid"] and not result["trusted"]
    assert "trust_note" in result


def test_change_after_signing_is_detected(letter_pdf, material):
    data, _ = sign.sign(letter_pdf, material)
    # Change the signed bytes themselves: the signature must no longer hold.
    tampered = data.replace(b"Rechnung Nr. 2026-0042", b"Rechnung Nr. 2026-0043", 1)
    if tampered == data:  # the text sits in a compressed stream: flip a byte inside the signed range instead
        tampered = bytearray(data)
        tampered[200] ^= 0x01
        tampered = bytes(tampered)
    results = sign.verify(tampered, trust=_own(material))
    assert results and not (results[0].get("intact") and results[0].get("valid"))


def test_second_signature_keeps_the_first(letter_pdf, material):
    once, _ = sign.sign(letter_pdf, material, page="1", position="bottom-left")
    twice, note = sign.sign(once, material, page="2")
    assert "Signature2" in note
    results = {r["field"]: r for r in sign.verify(twice, trust=_own(material))}
    assert set(results) == {"Signature1", "Signature2"}
    assert results["Signature1"]["intact"] and results["Signature1"]["valid"]
    assert results["Signature2"]["covers"] == "entire file"
    assert results["Signature1"]["covers"] != "entire file"  # the later revision follows it, allowed


def test_sign_existing_field(form_pdf, material):
    data, note = sign.sign(form_pdf, material, field_name="unterschrift")
    assert "'unterschrift'" in note
    result = sign.verify(data, trust=_own(material))[0]
    assert result["field"] == "unterschrift" and result["valid"]
    with pytest.raises(PdfToolError, match="already signed"):
        sign.sign(data, material, field_name="unterschrift")


def test_invisible_and_certify(letter_pdf, material):
    data, note = sign.sign(letter_pdf, material, visible=False, certify=True)
    assert "invisible" in note and "certifies" in note
    assert sign.verify(data, trust=_own(material))[0]["valid"]


def test_refusals(letter_pdf, form_pdf, material, certificate):
    locked, _ = security.protect(letter_pdf, open_password="geheim-42")
    with pytest.raises(PdfToolError, match="password-protected"):
        sign.sign(locked, material)
    with pytest.raises(PdfToolError, match="could not be opened"):
        sign.sign(letter_pdf, SigningMaterial(p12=certificate[0], password="falsch"))
    with pytest.raises(PdfToolError, match="not a signature field"):
        sign.sign(form_pdf, material, field_name="kunde")


def test_a_signature_that_does_not_check_out_is_not_handed_out(letter_pdf, material, monkeypatch):
    monkeypatch.setattr(sign, "verify", lambda data, trust=None: [{"field": "Signature1", "intact": False, "valid": False}])
    with pytest.raises(PdfToolError, match="did not verify"):
        sign.sign(letter_pdf, material)


def test_make_certificate_rules():
    with pytest.raises(PdfToolError, match="8 characters"):
        sign.make_certificate(name="A", password="kurz")
    with pytest.raises(PdfToolError, match="two-letter"):
        sign.make_certificate(name="A", password="lang-genug", country="DEU")
