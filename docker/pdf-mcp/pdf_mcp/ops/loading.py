"""Opening and saving PDFs the same way in every operation."""

from __future__ import annotations

import io
import threading

import pypdf
import pypdfium2 as pdfium
from pypdf.errors import PdfReadError

from ..common import Frame, PdfToolError

# PDFium is not thread-safe: every use of it goes through this lock (the server runs one operation at a
# time anyway, this keeps a direct caller honest too).
PDFIUM_LOCK = threading.RLock()


def read_pdf(data: bytes, password: str | None = None, *, name: str = "the file") -> pypdf.PdfReader:
    """A pypdf reader, decrypted when a password is needed and given."""
    if not data.lstrip()[:5].startswith(b"%PDF"):
        # Some files carry junk before the header; pypdf copes with that, but anything without one at
        # all in its first kilobyte is not a PDF.
        if b"%PDF" not in data[:1024]:
            raise PdfToolError(f"{name} is not a PDF")
    try:
        reader = pypdf.PdfReader(io.BytesIO(data))
    except PdfReadError as err:
        raise PdfToolError(f"{name} could not be read as a PDF: {err}") from err
    if reader.is_encrypted:
        result = reader.decrypt(password or "")
        if not result:
            if password:
                raise PdfToolError(f"the password for {name} is wrong")
            raise PdfToolError(f"{name} is password-protected: pass its password")
    return reader


def open_pdfium(data: bytes, password: str | None = None) -> pdfium.PdfDocument:
    """A PDFium document; call it under PDFIUM_LOCK and close it there."""
    try:
        return pdfium.PdfDocument(data, password=password)
    except pdfium.PdfiumError as err:
        raise PdfToolError(f"the PDF could not be opened: {err}") from err


def save(writer: pypdf.PdfWriter) -> bytes:
    """The writer's document as bytes."""
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def frame_of(page: pypdf.PageObject) -> Frame:
    """The visible area of a pypdf page."""
    box = page.cropbox if page.cropbox is not None else page.mediabox
    return Frame.of((float(box.left), float(box.bottom), float(box.right), float(box.top)), page.rotation)


def signature_count(reader: pypdf.PdfReader) -> int:
    """How many signed signature fields the document carries."""
    fields = reader.get_fields() or {}
    return sum(1 for f in fields.values() if f.get("/FT") == "/Sig" and f.get("/V") is not None)


def signed_note(reader: pypdf.PdfReader) -> str:
    """The line an editing tool adds when its input was signed: the new file has no valid signature."""
    count = signature_count(reader)
    if not count:
        return ""
    return (f" Note: the input carried {count} signature{'s' if count != 1 else ''}; this new file is changed, "
            "so its signatures are no longer valid (the input file still is).")
