"""Finding text on a page: where a word sits, so a signature or stamp can go above or beside it."""

from __future__ import annotations

from ..common import Frame, PdfToolError
from .loading import PDFIUM_LOCK, frame_of, open_pdfium, read_pdf


def find_text(data: bytes, text: str, *, pages: list[int] | None = None, password: str | None = None,
              limit: int = 200) -> list[tuple[int, tuple[float, float, float, float]]]:
    """Every place `text` occurs, case-insensitive: [(page index, user-space rect)], in reading order."""
    if not text.strip():
        raise PdfToolError("the text to look for is empty")
    hits: list[tuple[int, tuple[float, float, float, float]]] = []
    with PDFIUM_LOCK:
        doc = open_pdfium(data, password)
        try:
            for index in pages if pages is not None else range(len(doc)):
                page = doc[index]
                text_page = page.get_textpage()
                try:
                    searcher = text_page.search(text, match_case=False, match_whole_word=False)
                    while len(hits) < limit:
                        found = searcher.get_next()
                        if not found:
                            break
                        start, count = found
                        rect = _union(text_page, start, count)
                        if rect is not None:
                            hits.append((index, rect))
                    searcher.close()
                finally:
                    text_page.close()
                    page.close()
                if len(hits) >= limit:
                    break
        finally:
            doc.close()
    return hits


def _union(text_page, start: int, count: int) -> tuple[float, float, float, float] | None:
    xs0, ys0, xs1, ys1 = [], [], [], []
    for i in range(start, start + count):
        left, bottom, right, top = text_page.get_charbox(i)
        if right - left <= 0 or top - bottom <= 0:
            continue
        xs0.append(left), ys0.append(bottom), xs1.append(right), ys1.append(top)
    if not xs0:
        return None
    return min(xs0), min(ys0), max(xs1), max(ys1)


def anchor_box(data: bytes, text: str, *, page: int | None, occurrence: int = 1,
               password: str | None = None) -> tuple[int, Frame, tuple[float, float, float, float]]:
    """The page index, its frame and the visible (u, v, w, h) of the n-th place `text` occurs.

    Without a page every page is searched and the occurrence counts across the document.
    """
    reader = read_pdf(data, password)
    pages = [page] if page is not None else None
    hits = find_text(data, text, pages=pages, password=password, limit=max(occurrence, 1) + 1)
    if len(hits) < occurrence:
        where = f"on page {page + 1}" if page is not None else "in the PDF"
        if not hits:
            raise PdfToolError(f"'{text}' was not found {where} (pages without a text layer cannot be searched)")
        raise PdfToolError(f"'{text}' occurs only {len(hits)} time(s) {where}")
    index, rect = hits[occurrence - 1]
    frame = frame_of(reader.pages[index])
    return index, frame, frame.user_box_to_visible(rect)



class PageInk:
    """A page as shown, in grey at low resolution: whether a place on it already holds something
    (text, a picture, a line, a blacked-out bar), so a box put there would cover it."""

    DPI = 50
    #: A place holds something when more of it than this is dark (a single word in a 60 x 25 mm box is ~1 %).
    DARK_SHARE = 0.001

    def __init__(self, data: bytes, index: int, *, password: str | None = None) -> None:
        with PDFIUM_LOCK:
            doc = open_pdfium(data, password)
            try:
                doc.init_forms()
                page = doc[index]
                try:
                    self.image = page.render(scale=self.DPI / 72, may_draw_forms=True).to_pil().convert("L")
                finally:
                    page.close()
            finally:
                doc.close()
        self.scale = self.DPI / 72

    def covered(self, place: tuple[float, float, float, float]) -> bool:
        """Whether a visible (u, v, w, h) box in points would cover anything (a point of slack at each edge)."""
        u, v, w, h = place
        left, top = max(0, int((u + 1) * self.scale)), max(0, int((v + 1) * self.scale))
        right, bottom = min(self.image.width, int((u + w - 1) * self.scale)), min(self.image.height, int((v + h - 1) * self.scale))
        if right <= left or bottom <= top:
            return False
        region = self.image.crop((left, top, right, bottom))
        dark = sum(region.histogram()[:200])
        return dark > self.DARK_SHARE * region.width * region.height
