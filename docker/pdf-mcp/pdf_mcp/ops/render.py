"""pdf_render_page: a page as a PNG, to look at what a stamp, a signature or a redaction did."""

from __future__ import annotations

import io

from ..common import PdfToolError, parse_pages
from .loading import PDFIUM_LOCK, open_pdfium, read_pdf

MAX_PIXELS = 2600 * 2600


def render_page(data: bytes, *, page: str | None = None, dpi: int = 110, password: str | None = None) -> tuple[bytes, int]:
    """-> (PNG bytes, 1-based page number)."""
    if not 36 <= dpi <= 300:
        raise PdfToolError("dpi must be between 36 and 300")
    reader = read_pdf(data, password)
    wanted = parse_pages(page or "1", len(reader.pages))
    if len(wanted) != 1:
        raise PdfToolError("render one page at a time")
    index = wanted[0]
    with PDFIUM_LOCK:
        doc = open_pdfium(data, password)
        try:
            doc.init_forms()
            pdf_page = doc[index]
            width, height = pdf_page.get_size()
            scale = dpi / 72.0
            if width * height * scale * scale > MAX_PIXELS:
                scale = (MAX_PIXELS / (width * height)) ** 0.5
            image = pdf_page.render(scale=scale, may_draw_forms=True).to_pil()
            pdf_page.close()
        finally:
            doc.close()
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="PNG", optimize=True)
    return buffer.getvalue(), index + 1
