"""pdf_redact: remove words, patterns or areas for good, not just paint over them.

A black box drawn over text leaves the text underneath, a copy-and-paste away. Here every page with
something to remove is rebuilt: rendered to a picture, the boxes painted into the picture, and the words
that stay written back as invisible text in their places, so the page can still be searched and copied
except for what was removed. Pages without anything to remove are kept as they are.

Form values and comments are drawn into the pages first (flattened), so they are searched and removed too.
The new file keeps no bookmarks, attachments, scripts or XMP metadata of the original, and its document
properties lose every entry that contains a removed term. Afterwards the new file is searched again; if any
term is still found, the tool fails instead of handing it out.

Pages without a text layer (scans) cannot be searched for words: only `areas` reach them.
"""

from __future__ import annotations

import io
import re
from typing import Any

import pypdf
import pypdfium2.raw as pdfium_c
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.lib.utils import ImageReader

from ..common import MM, PdfToolError, overlay_font, parse_pages
from .forms import flatten
from .loading import PDFIUM_LOCK, frame_of, open_pdfium, read_pdf, save

MAX_TERMS = 200


def _compile(texts: list[str] | None, patterns: list[str] | None) -> list[re.Pattern[str]]:
    compiled = []
    for text in texts or []:
        if not text.strip():
            continue
        # A space in the term matches any run of white space, so a name broken across lines is found.
        compiled.append(re.compile(r"\s+".join(re.escape(part) for part in text.split()), re.IGNORECASE))
    for pattern in patterns or []:
        try:
            compiled.append(re.compile(pattern, re.IGNORECASE))
        except re.error as err:
            raise PdfToolError(f"'{pattern}' is not a valid regular expression: {err}") from err
    if len(compiled) > MAX_TERMS:
        raise PdfToolError(f"at most {MAX_TERMS} terms and patterns at a time")
    return compiled


def _page_chars(text_page) -> tuple[str, list[tuple[float, float, float, float] | None]]:
    count = text_page.count_chars()
    chars, boxes = [], []
    for i in range(count):
        code = pdfium_c.FPDFText_GetUnicode(text_page.raw, i)
        chars.append(chr(code) if code else " ")
        left, bottom, right, top = text_page.get_charbox(i)
        boxes.append((left, bottom, right, top) if right > left and top > bottom else None)
    return "".join(chars), boxes


def _line_boxes(boxes: list[tuple[float, float, float, float]]) -> list[tuple[float, float, float, float]]:
    """Character boxes of one match -> one box per line, padded a little."""
    merged: list[list[float]] = []
    for left, bottom, right, top in boxes:
        if merged:
            m = merged[-1]
            height = max(m[3] - m[1], top - bottom)
            if abs(bottom - m[1]) < height * 0.5 and left >= m[0] - height:
                m[0], m[1], m[2], m[3] = min(m[0], left), min(m[1], bottom), max(m[2], right), max(m[3], top)
                continue
        merged.append([left, bottom, right, top])
    pad = 1.0
    return [(a - pad, b - pad, c + pad, d + pad) for a, b, c, d in merged]


def _inside(box: tuple[float, float, float, float], areas: list[tuple[float, float, float, float]]) -> bool:
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    return any(a[0] <= cx <= a[2] and a[1] <= cy <= a[3] for a in areas)


def redact(
    data: bytes,
    *,
    texts: list[str] | None = None,
    patterns: list[str] | None = None,
    areas: list[dict[str, Any]] | None = None,
    pages: str | None = None,
    dpi: int = 200,
    password: str | None = None,
) -> tuple[bytes, str]:
    terms = _compile(texts, patterns)
    if not terms and not areas:
        raise PdfToolError("pass texts, patterns or areas to remove")
    if not 100 <= dpi <= 400:
        raise PdfToolError("dpi must be between 100 and 400")
    original = read_pdf(data, password)
    count = len(original.pages)
    scope = set(parse_pages(pages, count))
    had_attachments = bool(_safe_attachments(original))
    had_outline = bool(original.outline)

    flat = flatten(data, password)
    reader = read_pdf(flat)

    boxes_by_page: dict[int, list[tuple[float, float, float, float]]] = {}
    found = 0
    for area in areas or []:
        try:
            page_no, x, y, w, h = int(area["page"]), float(area["x"]), float(area["y"]), float(area["width"]), float(area["height"])
        except (KeyError, TypeError, ValueError) as err:
            raise PdfToolError("each area needs page, x, y, width and height (millimetres from the top-left corner)") from err
        if not 1 <= page_no <= count:
            raise PdfToolError(f"area on page {page_no}: the PDF has {count} pages")
        frame = frame_of(reader.pages[page_no - 1])
        boxes_by_page.setdefault(page_no - 1, []).append(frame.box_to_user(x * MM, y * MM, w * MM, h * MM))

    chars_by_page: dict[int, tuple[str, list[Any]]] = {}
    no_text_pages = []
    with PDFIUM_LOCK:
        doc = open_pdfium(flat)
        try:
            for index in sorted(scope):
                page = doc[index]
                text_page = page.get_textpage()
                try:
                    text, boxes = _page_chars(text_page)
                finally:
                    text_page.close()
                    page.close()
                chars_by_page[index] = (text, boxes)
                if not text.strip():
                    no_text_pages.append(index + 1)
                    continue
                for term in terms:
                    for match in term.finditer(text):
                        hit = [b for b in boxes[match.start():match.end()] if b is not None]
                        if hit:
                            boxes_by_page.setdefault(index, []).extend(_line_boxes(hit))
                            found += 1
        finally:
            doc.close()

    if not boxes_by_page:
        hint = f" Pages {', '.join(map(str, no_text_pages))} have no text layer; reach them with areas." if no_text_pages else ""
        raise PdfToolError("nothing to remove: none of the terms occurs in the PDF." + hint)

    rebuilt: dict[int, bytes] = {}
    with PDFIUM_LOCK:
        doc = open_pdfium(flat)
        try:
            for index, user_boxes in boxes_by_page.items():
                page = doc[index]
                frame = frame_of(reader.pages[index])
                scale = dpi / 72.0
                image = page.render(scale=scale, may_draw_forms=False).to_pil().convert("RGB")
                page.close()
                if index not in chars_by_page:
                    text_page = doc[index].get_textpage()
                    chars_by_page[index] = _page_chars(text_page)
                    text_page.close()
                from PIL import ImageDraw

                draw = ImageDraw.Draw(image)
                for rect in user_boxes:
                    u, v, w, h = frame.user_box_to_visible(rect)
                    draw.rectangle([u * scale, v * scale, (u + w) * scale, (v + h) * scale], fill=(0, 0, 0))
                rebuilt[index] = _page_from_picture(image, frame, chars_by_page[index], user_boxes)
        finally:
            doc.close()

    writer = pypdf.PdfWriter()
    for index in range(count):
        if index in rebuilt:
            writer.add_page(pypdf.PdfReader(io.BytesIO(rebuilt[index])).pages[0])
        else:
            writer.add_page(reader.pages[index])
    removed_meta = []
    meta = original.metadata or {}
    kept = {}
    for key, value in meta.items():
        if not isinstance(key, str):
            continue
        if any(term.search(str(value)) for term in terms):
            removed_meta.append(key.lstrip("/"))
        else:
            kept[key] = value
    if kept:
        writer.add_metadata(kept)
    out = save(writer)

    _check_gone(out, terms)

    note = f"Removed {found} occurrence{'s' if found != 1 else ''}" if terms else "Removed the given areas"
    if terms and areas:
        note += " and the given areas"
    note += f" on page{'s' if len(rebuilt) != 1 else ''} {', '.join(str(i + 1) for i in sorted(rebuilt))}; those pages are now pictures at {dpi} dpi with an invisible text layer of the words that stay."
    dropped = ["form fields (flattened into the pages)"] if original.get_fields() else []
    if had_outline:
        dropped.append("bookmarks")
    if had_attachments:
        dropped.append("attachments")
    if removed_meta:
        dropped.append(f"the document properties {', '.join(removed_meta)}")
    if dropped:
        note += " Not carried over: " + ", ".join(dropped) + "."
    if no_text_pages:
        note += f" Pages {', '.join(map(str, no_text_pages))} have no text layer and were not searched."
    note += " The new file was searched again and none of the terms is left."
    return out, note


def _page_from_picture(image, frame, chars: tuple[str, list[Any]], removed: list[tuple[float, float, float, float]]) -> bytes:
    width, height = frame.width, frame.height
    jpeg = io.BytesIO()
    image.save(jpeg, format="JPEG", quality=88, optimize=True)
    buffer = io.BytesIO()
    c = rl_canvas.Canvas(buffer, pagesize=(width, height))
    c.drawImage(ImageReader(io.BytesIO(jpeg.getvalue())), 0, 0, width, height)
    font = overlay_font()
    text, boxes = chars
    word: list[tuple[str, tuple[float, float, float, float]]] = []

    def flush() -> None:
        if not word:
            return
        string = "".join(ch for ch, _ in word)
        left = min(b[0] for _, b in word)
        bottom = min(b[1] for _, b in word)
        right = max(b[2] for _, b in word)
        top = max(b[3] for _, b in word)
        u, v, w, h = frame.user_box_to_visible((left, bottom, right, top))
        size = max(h, 1.0)
        natural = stringWidth(string, font, size) or 1.0
        t = c.beginText()
        t.setTextRenderMode(3)
        t.setFont(font, size)
        t.setHorizScale(max(min(100.0 * w / natural, 400.0), 10.0))
        t.setTextOrigin(u, height - v - h + size * 0.2)
        t.textOut(string)
        c.drawText(t)
        word.clear()

    for ch, box in zip(text, boxes):
        if box is None or ch.isspace() or _inside(box, removed):
            flush()
            continue
        if word:
            prev = word[-1][1]
            line_height = max(prev[3] - prev[1], box[3] - box[1])
            if abs(box[1] - prev[1]) > line_height * 0.5 or box[0] < prev[0] - line_height:
                flush()
        word.append((ch, box))
    flush()
    c.showPage()
    c.save()
    return buffer.getvalue()


def _check_gone(data: bytes, terms: list[re.Pattern[str]]) -> None:
    if not terms:
        return
    reader = read_pdf(data)
    with PDFIUM_LOCK:
        doc = open_pdfium(data)
        try:
            for index in range(len(doc)):
                page = doc[index]
                text_page = page.get_textpage()
                text = text_page.get_text_range()
                text_page.close()
                page.close()
                for term in terms:
                    if term.search(text) or term.search(re.sub(r"\s+", " ", text)):
                        raise PdfToolError(f"a removed term is still readable on page {index + 1}; the file was not written")
        finally:
            doc.close()
    for value in (reader.metadata or {}).values():
        if any(term.search(str(value)) for term in terms):
            raise PdfToolError("a removed term is still in the document properties; the file was not written")


def _safe_attachments(reader: pypdf.PdfReader) -> list[str]:
    try:
        return list(reader.attachments.keys())
    except Exception:
        return []
