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


def test_a_stated_side_is_kept_and_a_box_over_text_is_reported(material):
    data, note = sign.sign(_crowded_pdf(), material, anchor_text="Unterschrift", anchor_place="above")
    assert "above 'Unterschrift'" in note
    assert "the box covers something on the page" in note
    assert _sig_rect(data)[1] > 500


def test_the_box_shows_the_time_in_the_signers_zone_and_names_it(letter_pdf, material, monkeypatch):
    seen = []
    real = sign._appearance
    monkeypatch.setattr(sign, "_appearance", lambda path, w, h, name, when, image, reason: (seen.append(when), real(path, w, h, name, when, image, reason)))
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
