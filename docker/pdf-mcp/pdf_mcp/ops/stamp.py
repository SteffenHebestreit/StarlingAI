"""pdf_stamp: text or a picture on pages: stamps, watermarks, page numbers, a line of text beside a word."""

from __future__ import annotations

import io

import pypdf
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.pdfgen import canvas as rl_canvas

from ..common import MM, PdfToolError, now_in, parse_color, parse_pages, place_box, overlay_font
from .anchors import anchor_box
from .loading import frame_of, read_pdf, save, signed_note


def stamp(
    data: bytes,
    *,
    text: str | None = None,
    image: bytes | None = None,
    pages: str | None = None,
    position: str | None = None,
    box: list[float] | None = None,
    anchor_text: str | None = None,
    anchor_place: str | None = None,
    width_mm: float | None = None,
    height_mm: float | None = None,
    font_size: float = 12,
    color: str | None = None,
    opacity: float = 1.0,
    rotation: float = 0,
    border: bool = False,
    password: str | None = None,
    time_zone: str | None = None,
) -> tuple[bytes, str]:
    if not text and image is None:
        raise PdfToolError("pass text, an image, or both")
    if not 0 < opacity <= 1:
        raise PdfToolError("opacity must be above 0 and at most 1")
    if not 4 <= font_size <= 200:
        raise PdfToolError("font_size must be between 4 and 200")
    reader = read_pdf(data, password)
    count = len(reader.pages)
    font = overlay_font()
    rgb = parse_color(color, (0.75, 0.0, 0.0) if border else (0.0, 0.0, 0.0))
    picture = None
    if image is not None:
        try:
            picture = ImageReader(io.BytesIO(image))
            pw, ph = picture.getSize()
        except Exception as err:
            raise PdfToolError(f"the image could not be read: {err}") from err

    anchor = None
    if anchor_text:
        page_hint = parse_pages(pages, count) if pages else None
        if page_hint is not None and len(page_hint) != 1:
            raise PdfToolError("with anchor_text, pages may name one page at most")
        index, _, anchor = anchor_box(data, anchor_text, page=page_hint[0] if page_hint else None, password=password)
        targets = [index]
    else:
        targets = sorted(set(parse_pages(pages, count)))

    # A box is the picture's room: given no size of its own, the picture fills it (proportions kept)
    # above any text the box carries, resting on its lower edge. Sized 40 mm as without a box, a
    # signature put into a 47 x 22 mm box over its line hung 5 mm above that line (2026-12-18).
    fills_box = picture is not None and box is not None and width_mm is None and height_mm is None
    today = now_in(time_zone).strftime("%d.%m.%Y")
    writer = pypdf.PdfWriter(clone_from=reader)
    for index in targets:
        page = writer.pages[index]
        frame = frame_of(page)
        lines = (text or "").replace("{page}", str(index + 1)).replace("{pages}", str(count)).replace("{date}", today).split("\n") if text else []
        leading = font_size * 1.2
        text_w = max((stringWidth(line, font, font_size) for line in lines), default=0)
        text_h = leading * len(lines)
        pad = font_size * 0.4 if border else 0
        if picture is not None:
            if width_mm is None and height_mm is None:
                width_mm = 40.0
            if width_mm is None:
                width_mm = height_mm * pw / ph  # type: ignore[operator]
            if height_mm is None:
                height_mm = width_mm * ph / pw
            w_mm = max(width_mm, (text_w + 2 * pad) / MM)
            h_mm = height_mm + (text_h + 2 * pad) / MM
        else:
            w_mm = width_mm if width_mm else (text_w + 2 * pad) / MM
            h_mm = height_mm if height_mm else (text_h + 2 * pad) / MM
        u, v, w, h = place_box(frame, width_mm=w_mm, height_mm=h_mm, position=position or ("bottom-center" if text and "{page}" in text else "top-right"),
                               box=box, anchor=anchor, anchor_place=anchor_place)

        buffer = io.BytesIO()
        overlay = rl_canvas.Canvas(buffer, pagesize=(max(frame.x1, 1), max(frame.y1, 1)))
        overlay.saveState()
        overlay.transform(*frame.visible_matrix())
        bottom = frame.height - v - h  # the box's lower edge in visible, y-up coordinates
        overlay.translate(u + w / 2, bottom + h / 2)
        if rotation:
            overlay.rotate(rotation)
        overlay.setFillAlpha(opacity)
        overlay.setStrokeAlpha(opacity)
        overlay.setFillColorRGB(*rgb)
        overlay.setStrokeColorRGB(*rgb)
        top = h / 2
        if picture is not None:
            if fills_box:
                img_w, img_h = w, h - text_h - 2 * pad
                if img_h <= 0:
                    raise PdfToolError("the box leaves no room for the picture above its text: make it taller")
            else:
                img_h = (height_mm or 0) * MM
                img_w = min(w, (width_mm or 0) * MM)
            overlay.drawImage(picture, -img_w / 2, top - img_h, img_w, img_h, mask="auto", preserveAspectRatio=True,
                              anchor="s" if fills_box else "c")
            top -= img_h
        if lines:
            overlay.setFont(font, font_size)
            y = top - pad - font_size
            for line in lines:
                overlay.drawCentredString(0, y, line)
                y -= leading
        if border:
            overlay.setLineWidth(max(font_size / 10, 1))
            overlay.roundRect(-w / 2, -h / 2, w, h, radius=font_size / 4, stroke=1, fill=0)
        overlay.restoreState()
        overlay.showPage()
        overlay.save()
        page.merge_page(pypdf.PdfReader(io.BytesIO(buffer.getvalue())).pages[0])

    out = save(writer)
    where = f"page {targets[0] + 1}" if len(targets) == 1 else f"{len(targets)} pages"
    note = f"Stamped {where}."
    if anchor_text:
        note = f"Stamped page {targets[0] + 1}, {anchor_place or 'above'} '{anchor_text}'."
    return out, note + signed_note(reader)
