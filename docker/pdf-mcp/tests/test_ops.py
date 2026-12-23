import io

import pypdf
import pytest

from conftest import FIRM, PERSON, char_box_of, text_of
from pdf_mcp.common import PdfToolError
from pdf_mcp.ops import create, forms, info, pages, render, security, stamp


def test_info(letter_pdf, form_pdf, scan_pdf):
    about = info.pdf_info(letter_pdf)
    assert about["pages"] == 2
    assert about["metadata"]["author"] == FIRM
    assert about["pages_without_text"] == "none"
    assert about["signatures"] == "none"
    about = info.pdf_info(form_pdf)
    assert about["form"]["fields"] >= 5
    assert about["signatures"] == [{"field": "unterschrift", "signed": False}]
    assert info.pdf_info(scan_pdf)["pages_without_text"] == "1"


def test_form_fields_and_fill(form_pdf):
    listed = {f["name"]: f for f in forms.form_fields(form_pdf)["fields"]}
    assert listed["kunde"]["type"] == "text"
    assert listed["agb"]["type"] == "checkbox"
    assert sorted(listed["tarif"]["options"]) == ["basis", "pro"]
    assert listed["land"]["type"] in ("listbox", "dropdown")
    assert listed["unterschrift"] == {**listed["unterschrift"], "type": "signature", "signed": False}
    assert listed["kunde"]["where"][0]["page"] == 1

    data, note = forms.form_fill(form_pdf, {"kunde": PERSON, "agb": True, "tarif": "pro", "land": "AT"})
    assert "Filled 4 fields" in note
    filled = pypdf.PdfReader(io.BytesIO(data)).get_fields()
    assert filled["kunde"]["/V"] == PERSON
    assert filled["agb"]["/V"] != "/Off"
    assert filled["tarif"]["/V"] == "/pro"
    assert filled["land"]["/V"] == "AT"


def test_form_fill_refuses_what_does_not_fit(form_pdf):
    with pytest.raises(PdfToolError, match="did you mean 'kunde'"):
        forms.form_fill(form_pdf, {"kunden": "x"})
    with pytest.raises(PdfToolError, match="takes one of: basis, pro"):
        forms.form_fill(form_pdf, {"tarif": "gold"})
    with pytest.raises(PdfToolError, match="signature field"):
        forms.form_fill(form_pdf, {"unterschrift": "x"})


def test_fill_and_flatten(form_pdf):
    data, note = forms.form_fill(form_pdf, {"kunde": PERSON}, flatten_after=True)
    assert "flattened" in note
    reader = pypdf.PdfReader(io.BytesIO(data))
    assert not reader.get_fields()
    assert PERSON in text_of(data)


def test_pages_delete_order_rotate(letter_pdf):
    data, _ = pages.edit_pages(letter_pdf, pages="2,1")
    assert "Vertragsbestätigung" in text_of(data, 0) and FIRM in text_of(data, 1)
    data, _ = pages.edit_pages(letter_pdf, delete="1")
    assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 1
    data, _ = pages.edit_pages(letter_pdf, rotate=90, rotate_pages="2")
    reader = pypdf.PdfReader(io.BytesIO(data))
    assert [p.rotation for p in reader.pages] == [0, 90]
    with pytest.raises(PdfToolError, match="every page"):
        pages.edit_pages(letter_pdf, delete="1-2")
    with pytest.raises(PdfToolError, match="nothing to do"):
        pages.edit_pages(letter_pdf)


def test_merge_and_split(letter_pdf, form_pdf):
    data, note = pages.merge([("a/letter.pdf", letter_pdf), ("form.pdf", form_pdf)])
    reader = pypdf.PdfReader(io.BytesIO(data))
    assert len(reader.pages) == 3
    assert [o.title for o in reader.outline] == ["letter", "form"]
    parts = pages.split(data, ranges=["1-2", "3"])
    assert [label for label, _ in parts] == ["p1-2", "p3"]
    assert [len(pypdf.PdfReader(io.BytesIO(d)).pages) for _, d in parts] == [2, 1]
    assert len(pages.split(data, every=1)) == 3


def test_page_numbers_land_bottom_center(letter_pdf):
    data, _ = stamp.stamp(letter_pdf, text="Seite {page} von {pages}", font_size=9)
    left, bottom, right, top = char_box_of(data, "Seite 2 von 2", page=1)
    assert bottom < 60  # near the bottom edge (15 mm margin)
    assert abs((left + right) / 2 - 595.28 / 2) < 5  # centred


def test_stamp_above_anchor(letter_pdf):
    data, note = stamp.stamp(letter_pdf, text="Freigegeben", anchor_text="Unterschrift Auftraggeber")
    assert "page 2" in note
    anchor = char_box_of(data, "Unterschrift Auftraggeber", page=1)
    mark = char_box_of(data, "Freigegeben", page=1)
    assert mark[1] > anchor[3]  # above
    assert mark[0] == pytest.approx(anchor[0], abs=2)


def test_stamp_date_is_the_callers_day(letter_pdf):
    """Kiritimati (UTC+14) and Pago Pago (UTC-11) are always on different days."""
    from pdf_mcp.common import now_in

    for zone in ("Pacific/Kiritimati", "Pacific/Pago_Pago"):
        data, _ = stamp.stamp(letter_pdf, text="Eingang {date}", pages="1", time_zone=zone)
        assert f"Eingang {now_in(zone):%d.%m.%Y}" in text_of(data, 0)


def test_stamp_upright_on_turned_page(rotated_pdf):
    data, _ = stamp.stamp(rotated_pdf, text="KOPIE", position="top-left", font_size=20)
    page = pypdf.PdfReader(io.BytesIO(data)).pages[0]
    assert page.rotation == 90
    # On a page turned by 90 degrees the visible top-left is the unturned bottom-left corner.
    left, bottom, right, top = char_box_of(data, "KOPIE")
    assert left < 120 and bottom < 120
    # Upright as seen: the word runs up the unturned page (taller than wide in user space).
    assert (top - bottom) > (right - left)


def test_stamp_needs_something(letter_pdf):
    with pytest.raises(PdfToolError, match="text, an image"):
        stamp.stamp(letter_pdf)
    with pytest.raises(PdfToolError, match="was not found"):
        stamp.stamp(letter_pdf, text="x", anchor_text="gibt es nicht")


def test_image_stamp(letter_pdf, signature_png):
    data, _ = stamp.stamp(letter_pdf, image=signature_png, pages="1", position="top-right", width_mm=30)
    page = pypdf.PdfReader(io.BytesIO(data)).pages[0]
    assert "/XObject" in page["/Resources"]


@pytest.mark.parametrize("rotation", [0, 90, 270])
def test_image_fills_its_box_on_any_turned_page(rotation):
    """A scanner stores a page landscape and turns it to be read portrait. A picture put into a box
    on such a page fills that box as the reader sees it, resting on its lower edge (a signature on
    its line), whatever the turn."""
    import pypdfium2 as pdfium
    from PIL import Image, ImageOps
    from reportlab.lib.pagesizes import A4

    width, height = A4 if rotation in (0, 180) else (A4[1], A4[0])
    writer = pypdf.PdfWriter()
    page = writer.add_blank_page(width=width, height=height)
    if rotation:
        page.rotate(rotation)
    scan = io.BytesIO()
    writer.write(scan)
    picture = io.BytesIO()
    Image.new("RGB", (600, 200), (20, 30, 120)).save(picture, format="PNG")  # 3:1, wider than the box

    data, _ = stamp.stamp(scan.getvalue(), image=picture.getvalue(), pages="1", box=[140, 261, 47, 22])

    scale = 4
    shown = pdfium.PdfDocument(data)[0].render(scale=scale).to_pil().convert("L")
    mm = 72 / 25.4 * scale
    assert (round(shown.width / mm), round(shown.height / mm)) == (210, 297)
    left, top, right, bottom = (edge / mm for edge in ImageOps.invert(shown).point(lambda v: 255 if v > 60 else 0).getbbox())
    # The box's whole width; 47 / 3 mm tall, so on the box's lower edge it starts 22 - 15.7 mm down.
    assert left == pytest.approx(140, abs=0.5) and right == pytest.approx(187, abs=0.5)
    assert bottom == pytest.approx(283, abs=0.5) and top == pytest.approx(283 - 47 / 3, abs=0.5)


def test_image_and_text_share_a_box(letter_pdf, signature_png):
    data, _ = stamp.stamp(letter_pdf, image=signature_png, text="Mira Lindqvist", pages="1", box=[20, 20, 60, 30])
    assert "Mira Lindqvist" in text_of(data, 0)
    with pytest.raises(PdfToolError, match="no room for the picture"):
        stamp.stamp(letter_pdf, image=signature_png, text="Eins\nZwei\nDrei", font_size=24, pages="1", box=[20, 20, 60, 25])


def test_protect_and_unprotect(letter_pdf):
    data, note = security.protect(letter_pdf, open_password="geheim-42", owner_password="owner-42")
    assert "asks for a password" in note
    with pytest.raises(PdfToolError, match="password-protected"):
        info.pdf_info(data)
    assert info.pdf_info(data, password="geheim-42")["pages"] == 2
    plain, _ = security.unprotect(data, "geheim-42")
    assert not pypdf.PdfReader(io.BytesIO(plain)).is_encrypted
    with pytest.raises(PdfToolError, match="wrong"):
        security.unprotect(data, "falsch")


def test_restrictions_without_open_password(letter_pdf):
    data, note = security.protect(letter_pdf, allow_copying=False, allow_editing=False)
    assert "random one" in note
    reader = pypdf.PdfReader(io.BytesIO(data))
    assert reader.is_encrypted
    assert reader.decrypt("")  # opens without a password
    flags = reader.user_access_permissions
    assert flags & pypdf.constants.UserAccessPermissions.PRINT
    assert not flags & pypdf.constants.UserAccessPermissions.MODIFY


def test_render(letter_pdf):
    png, number = render.render_page(letter_pdf, page="last", dpi=72)
    assert number == 2 and png[:8] == b"\x89PNG\r\n\x1a\n"


def test_create_markdown(signature_png):
    content = "# Kursplan\n\n| Tag | Thema |\n|---|---|\n| Montag | Wildkräuter |\n\n![Logo](bilder/logo.png)\n\n![x](https://example.test/a.png)"
    data, note = create.create(content, title="Kursplan", images={"bilder/logo.png": signature_png})
    assert "Kursplan" in text_of(data) and "Wildkräuter" in text_of(data)
    assert "https://example.test/a.png" in note  # refused, and said so
    assert pypdf.PdfReader(io.BytesIO(data)).metadata["/Title"] == "Kursplan"


def test_not_a_pdf():
    with pytest.raises(PdfToolError, match="not a PDF"):
        info.pdf_info(b"hello")
