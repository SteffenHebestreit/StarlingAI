"""pdf_create: Markdown or HTML -> a typeset PDF (WeasyPrint).

The renderer fetches nothing: no web addresses, no local files. Pictures come only from the files passed
in `images`, addressed in the content by the same path, and from data: URIs.
"""

from __future__ import annotations

import logging
import mimetypes
import posixpath
from html import escape

import markdown as md
from weasyprint import CSS, HTML
from weasyprint.urls import URLFetcher, URLFetcherResponse

from ..common import PdfToolError

# WeasyPrint reports each layout step at INFO ("Step 4 - Creating formatting structure"): noise in a
# server's log, once per document.
logging.getLogger("weasyprint.progress").setLevel(logging.WARNING)

PAGE_SIZES = {"a4": "A4", "a5": "A5", "letter": "letter", "legal": "legal"}
BASE = "pdfmcp:///"

_CSS = """
@page { size: %(size)s; margin: 20mm 18mm 22mm 18mm; %(numbers)s }
html { font-family: "DejaVu Sans", "Liberation Sans", Arial, sans-serif; font-size: 10.5pt; line-height: 1.45; color: #161616; }
h1 { font-size: 20pt; line-height: 1.2; margin: 0 0 10pt; }
h2 { font-size: 14pt; margin: 16pt 0 6pt; }
h3 { font-size: 12pt; margin: 12pt 0 4pt; }
h1, h2, h3 { break-after: avoid; }
p, li { orphans: 2; widows: 2; }
table { border-collapse: collapse; width: 100%%; margin: 8pt 0; break-inside: auto; }
th, td { border: 0.5pt solid #9a9a9a; padding: 3pt 5pt; vertical-align: top; text-align: left; }
th { background: #eeeeee; }
tr { break-inside: avoid; }
code, pre { font-family: "DejaVu Sans Mono", "Liberation Mono", monospace; font-size: 9pt; }
pre { background: #f5f5f5; padding: 6pt; white-space: pre-wrap; }
img { max-width: 100%%; }
blockquote { margin: 6pt 0 6pt 10pt; padding-left: 8pt; border-left: 2pt solid #c8c8c8; color: #444; }
.page-break { break-after: page; }
"""
_NUMBERS = '@bottom-center { content: counter(page) " / " counter(pages); font-size: 8pt; color: #666; }'


class _CarriedFetcher(URLFetcher):
    """Serves the passed pictures and data: URIs; refuses every other address."""

    def __init__(self, images: dict[str, bytes]):
        super().__init__(allowed_protocols={"data", "pdfmcp"}, allow_redirects=False)
        self._images = {posixpath.normpath(name.lstrip("/")): data for name, data in images.items()}
        self.refused: list[str] = []

    def fetch(self, url, headers=None):
        if url.startswith(BASE):
            name = posixpath.normpath(url[len(BASE):])
            if name in self._images:
                mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
                return URLFetcherResponse(url, body=self._images[name], headers={"Content-Type": mime})
            self.refused.append(name)
            raise ValueError(f"not among the passed images: {name}")
        if url.startswith("data:"):
            return super().fetch(url, headers)
        self.refused.append(url)
        raise ValueError(f"fetching is off: {url}")


def create(
    content: str,
    *,
    format: str = "markdown",
    title: str | None = None,
    page_size: str = "A4",
    landscape: bool = False,
    page_numbers: bool = True,
    css: str | None = None,
    images: dict[str, bytes] | None = None,
) -> tuple[bytes, str]:
    if not content or not content.strip():
        raise PdfToolError("content is empty: pass the whole document text")
    size = PAGE_SIZES.get((page_size or "A4").lower())
    if size is None:
        raise PdfToolError(f"page_size must be one of {', '.join(PAGE_SIZES.values())}")
    kind = (format or "markdown").lower()
    if kind in ("md", "markdown"):
        body = md.markdown(content, extensions=["tables", "fenced_code", "sane_lists", "attr_list", "def_list"])
        html = f"<!doctype html><html><head><meta charset='utf-8'><title>{escape(title or '')}</title></head><body>{body}</body></html>"
    elif kind == "html":
        html = content
        if title and "<title" not in content.lower():
            html = f"<title>{escape(title)}</title>" + content
    else:
        raise PdfToolError("format must be markdown or html")
    fetcher = _CarriedFetcher(images or {})
    style = CSS(string=_CSS % {"size": size + (" landscape" if landscape else ""), "numbers": _NUMBERS if page_numbers else ""})
    extra = [CSS(string=css, url_fetcher=fetcher)] if css else []
    try:
        document = HTML(string=html, base_url=BASE, url_fetcher=fetcher).render(stylesheets=[style, *extra])
        data = document.write_pdf()
    except Exception as err:
        raise PdfToolError(f"the document could not be typeset: {err}") from err
    pages = len(document.pages)
    note = f"Created a PDF with {pages} page{'s' if pages != 1 else ''}."
    if fetcher.refused:
        shown = ", ".join(sorted(set(fetcher.refused))[:5])
        note += f" Not loaded (only passed images and data: URIs are used): {shown}."
    return data, note
