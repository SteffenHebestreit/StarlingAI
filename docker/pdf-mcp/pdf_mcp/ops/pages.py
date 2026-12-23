"""Pages: keep, order, delete and turn them; merge documents; split one into parts."""

from __future__ import annotations

import pypdf

from ..common import PdfToolError, parse_pages
from .loading import read_pdf, save, signed_note


def edit_pages(
    data: bytes,
    *,
    pages: str | None = None,
    delete: str | None = None,
    rotate: int | None = None,
    rotate_pages: str | None = None,
    password: str | None = None,
) -> tuple[bytes, str]:
    reader = read_pdf(data, password)
    count = len(reader.pages)
    if pages and delete:
        raise PdfToolError("pass either pages (what to keep, in order) or delete, not both")
    if delete:
        gone = set(parse_pages(delete, count))
        order = [i for i in range(count) if i not in gone]
        if not order:
            raise PdfToolError("that would delete every page")
    else:
        order = parse_pages(pages, count)
    turn: set[int] = set()
    if rotate:
        if rotate % 90:
            raise PdfToolError("rotate must be 90, 180 or 270 (clockwise; -90 turns the other way)")
        turn = set(parse_pages(rotate_pages, count))
    elif rotate_pages:
        raise PdfToolError("rotate_pages needs rotate (90, 180 or 270)")
    if order == list(range(count)) and not turn:
        raise PdfToolError("nothing to do: pass pages, delete or rotate")

    writer = pypdf.PdfWriter()
    for index in order:
        writer.add_page(reader.pages[index])
        if index in turn:
            writer.pages[-1].rotate(rotate)
    _copy_metadata(reader, writer)
    out = save(writer)
    parts = [f"{len(order)} of {count} pages kept"]
    if turn:
        parts.append(f"{len([i for i in order if i in turn])} turned by {rotate % 360} degrees")
    note = ", ".join(parts) + ". Form fields and bookmarks of the original are not carried over."
    return out, note + signed_note(reader)


def merge(files: list[tuple[str, bytes]], passwords: dict[str, str] | None = None) -> tuple[bytes, str]:
    if len(files) < 2:
        raise PdfToolError("merging needs at least two PDFs")
    writer = pypdf.PdfWriter()
    total, notes = 0, []
    for name, data in files:
        reader = read_pdf(data, (passwords or {}).get(name), name=name)
        writer.append(reader, outline_item=name.rsplit("/", 1)[-1].rsplit(".", 1)[0])
        total += len(reader.pages)
        if signed_note(reader):
            notes.append(name)
    first = read_pdf(files[0][1], (passwords or {}).get(files[0][0]), name=files[0][0])
    _copy_metadata(first, writer)
    out = save(writer)
    note = f"Merged {len(files)} PDFs, {total} pages, with one bookmark per file."
    if notes:
        note += f" Signatures in {', '.join(notes)} are not valid in the merged file."
    return out, note


def split(
    data: bytes,
    *,
    ranges: list[str] | None = None,
    every: int | None = None,
    password: str | None = None,
) -> list[tuple[str, bytes]]:
    """-> [(label like 'p1-3', bytes)]."""
    reader = read_pdf(data, password)
    count = len(reader.pages)
    if bool(ranges) == bool(every):
        raise PdfToolError("pass either ranges (like [\"1-3\", \"4-\"]) or every (pages per part)")
    groups: list[list[int]] = []
    if every:
        if every < 1:
            raise PdfToolError("every must be 1 or more")
        groups = [list(range(i, min(i + every, count))) for i in range(0, count, every)]
    else:
        groups = [parse_pages(spec, count) for spec in ranges or []]
    if len(groups) > 500:
        raise PdfToolError(f"that makes {len(groups)} files; at most 500 at a time")
    parts = []
    for group in groups:
        writer = pypdf.PdfWriter()
        for index in group:
            writer.add_page(reader.pages[index])
        _copy_metadata(reader, writer)
        first, last = group[0] + 1, group[-1] + 1
        label = f"p{first}" if len(group) == 1 else f"p{first}-{last}"
        parts.append((label, save(writer)))
    return parts


def _copy_metadata(reader: pypdf.PdfReader, writer: pypdf.PdfWriter) -> None:
    meta = reader.metadata
    if meta:
        writer.add_metadata({k: v for k, v in meta.items() if isinstance(k, str)})


def page_count(data: bytes, password: str | None = None) -> int:
    return len(read_pdf(data, password).pages)
