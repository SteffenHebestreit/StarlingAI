"""The MCP server: one tool per PDF job, each a thin layer over `ops/`.

Run it with a folder for Claude Code or Desktop (stdio):
    python -m pdf_mcp --root /work
or as an HTTP service the StarlingAI gateway reaches, files carried with each request:
    python -m pdf_mcp --http --port 8096

Every tool that changes a document writes a NEW file (`output_path`) and leaves its input alone.
"""

from __future__ import annotations

import argparse
import base64
import hmac
import os
from typing import Annotated, Any, Callable

import anyio
from mcp.server.mcpserver import Context, MCPServer
from mcp_types import (
    BlobResourceContents,
    CallToolResult,
    EmbeddedResource,
    ImageContent,
    TextContent,
    ToolAnnotations,
)
from pydantic import Field

from . import __version__
from .common import PdfToolError
from .files import FILES_META, SIGNING_META, TIME_ZONE_META, TRUST_META, FileAccess, MAX_BYTES, clean_path
from .ops import create as op_create
from .ops import forms as op_forms
from .ops import info as op_info
from .ops import pages as op_pages
from .ops import redact as op_redact
from .ops import render as op_render
from .ops import security as op_security
from .ops import sign as op_sign
from .ops import stamp as op_stamp

INSTRUCTIONS = (
    "PDF tools. Paths are relative to the workspace. Tools that change a document write a new file at "
    "output_path and never change their input. Positions are millimetres from the top-left corner of the "
    "page as shown. Sign last: any change after signing breaks the signature (pdf_sign itself keeps earlier "
    "signatures valid). Use pdf_info first on an unknown PDF, and pdf_render_page to look at a result."
)

READ_ONLY = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False)
WRITES = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False)

ROOT: str | None = os.environ.get("PDF_MCP_ROOT") or None
_LOCK = anyio.Lock()


def _in(description: str) -> Any:
    return Field(description=description, json_schema_extra={"x-file": "input"})


def _out(description: str, kind: str = "output") -> Any:
    return Field(description=description, json_schema_extra={"x-file": kind})


InputPath = Annotated[str, _in("Workspace-relative path of the PDF.")]
OutputPath = Annotated[str, _out("Workspace-relative path for the new PDF (ends in .pdf). Never the input itself unless overwrite is true.")]
Password = Annotated[str | None, Field(description="The PDF's password, only if it is password-protected.")]
Overwrite = Annotated[bool, Field(description="Replace output_path if it exists.")]
PageSpec = Annotated[str | None, Field(description="Pages like '1-3,5', '4-', 'last' or 'all'.")]
Position = Annotated[str | None, Field(description="top-left, top-center, top-right, center-left, center, center-right, bottom-left, bottom-center or bottom-right (15 mm from the edges).")]
Box = Annotated[list[float] | None, Field(description="Exact place instead: [x, y, width, height] in millimetres from the page's top-left corner.")]
AnchorText = Annotated[str | None, Field(description="Place it next to this text on the page (e.g. 'Signature' or 'Unterschrift'); the first occurrence is used, on `page` if given.")]
AnchorPlace = Annotated[str | None, Field(description="Where relative to anchor_text: above (default), below, left, right or over.")]


def _signing_material(meta: dict[str, Any] | None) -> op_sign.SigningMaterial:
    carried = (meta or {}).get(SIGNING_META)
    if carried is not None:
        try:
            return op_sign.SigningMaterial(
                p12=base64.b64decode(carried["p12"]),
                password=carried.get("password"),
                image=base64.b64decode(carried["image"]) if carried.get("image") else None,
            )
        except (KeyError, TypeError, ValueError) as err:
            raise PdfToolError("the signing profile sent with the request is incomplete") from err
    path = os.environ.get("PDF_MCP_SIGNING_P12")
    if not path and FILES_META in (meta or {}):
        raise PdfToolError("no signature is set up for the person signing: none came with the request "
                           "(StarlingAI: pdf_signature_setup sets one up)")
    if not path:
        raise PdfToolError("no signing certificate is set up: configure PDF_MCP_SIGNING_P12 (and its password), "
                           "or make one with pdf_make_certificate")
    try:
        with open(path, "rb") as handle:
            p12 = handle.read()
        password = os.environ.get("PDF_MCP_SIGNING_PASSWORD")
        if password is None and os.environ.get("PDF_MCP_SIGNING_PASSWORD_FILE"):
            with open(os.environ["PDF_MCP_SIGNING_PASSWORD_FILE"], encoding="utf-8") as handle:
                password = handle.read().strip()
        image = None
        if os.environ.get("PDF_MCP_SIGNING_IMAGE"):
            with open(os.environ["PDF_MCP_SIGNING_IMAGE"], "rb") as handle:
                image = handle.read()
    except OSError as err:
        raise PdfToolError(f"the signing certificate could not be read: {err}") from err
    return op_sign.SigningMaterial(p12=p12, password=password, image=image)


def _own_certificate(meta: dict[str, Any] | None) -> list[bytes]:
    """The configured signer's certificate counts as trusted: your own signatures check out as yours."""
    trusted: list[bytes] = []
    for item in (meta or {}).get(TRUST_META) or []:
        try:
            trusted.append(base64.b64decode(item))
        except (TypeError, ValueError):
            continue
    try:
        material = _signing_material(meta)
        signer = op_sign._load_signer(material)
        trusted.append(signer.signing_cert.dump())
    except PdfToolError:
        pass
    return trusted


async def _run(ctx: Context, work: Callable[[FileAccess, dict[str, Any]], tuple[str, list[Any]] | str]) -> CallToolResult:
    """Runs one job off the event loop, one at a time, and turns its outcome into a tool result."""
    meta = dict(ctx.request_context.meta or {})
    try:
        files = FileAccess.for_request(meta, ROOT)
        async with _LOCK:
            outcome = await anyio.to_thread.run_sync(lambda: work(files, meta))
    except PdfToolError as err:
        return CallToolResult(content=[TextContent(type="text", text=str(err))], is_error=True)
    except Exception as err:  # a library failing on a strange file: say so instead of dropping the call
        return CallToolResult(content=[TextContent(type="text", text=f"the PDF could not be processed: {type(err).__name__}: {err}")], is_error=True)
    note, extra = (outcome, []) if isinstance(outcome, str) else outcome
    content: list[Any] = [TextContent(type="text", text=note)] + list(extra)
    for name, data, mime in files.outputs:
        content.append(EmbeddedResource(type="resource", resource=BlobResourceContents(
            uri=f"workspace:{name}", mime_type=mime, blob=base64.b64encode(data).decode())))
    return CallToolResult(content=content)


def _fmt(value: Any, indent: int = 0) -> str:
    """A readable, compact rendering of nested results (models read it better than raw JSON)."""
    pad = "  " * indent
    if isinstance(value, dict):
        return "\n".join(f"{pad}{k}:" + (("\n" + _fmt(v, indent + 1)) if isinstance(v, (dict, list)) and v else f" {v}") for k, v in value.items())
    if isinstance(value, list):
        return "\n".join(f"{pad}- " + (_fmt(v, indent + 1).lstrip() if isinstance(v, (dict, list)) else str(v)) for v in value)
    return f"{pad}{value}"


server = MCPServer(name="pdf", version=__version__, instructions=INSTRUCTIONS)


@server.tool(name="pdf_info", annotations=READ_ONLY, description=(
    "What a PDF holds: pages and sizes, pages without a text layer, document properties, form fields, "
    "signatures, attachments, scripts. Use it first on an unknown PDF."))
async def pdf_info(path: InputPath, ctx: Context, password: Password = None) -> CallToolResult:
    return await _run(ctx, lambda f, m: _fmt(op_info.pdf_info(f.read(path), password)))


@server.tool(name="pdf_form_fields", annotations=READ_ONLY, description=(
    "Lists a PDF form's fields: name, type, current value, the options a checkbox, radio group or list takes, "
    "and where each sits. Call it before pdf_form_fill."))
async def pdf_form_fields(path: InputPath, ctx: Context, password: Password = None) -> CallToolResult:
    return await _run(ctx, lambda f, m: _fmt(op_forms.form_fields(f.read(path), password)))


@server.tool(name="pdf_form_fill", annotations=WRITES, description=(
    "Fills form fields by name and writes a new PDF. Text fields take text; checkboxes true or false; radio "
    "groups and lists one of their options. Unknown names fail with suggestions. flatten=true makes the "
    "result uneditable (do that for a final copy, not for a form someone else still fills)."))
async def pdf_form_fill(
    input_path: InputPath, output_path: OutputPath,
    values: Annotated[dict[str, str | bool | list[str]], Field(description="Field name -> value, as pdf_form_fields names them.")],
    ctx: Context,
    flatten: Annotated[bool, Field(description="Draw the values into the page and remove the form.")] = False,
    password: Password = None, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        data, note = op_forms.form_fill(f.read(input_path), values, flatten_after=flatten, password=password)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_flatten", annotations=WRITES, description=(
    "Draws form fields, their values and comments into the pages and removes the form, so nothing can be "
    "edited any more. Writes a new PDF."))
async def pdf_flatten(input_path: InputPath, output_path: OutputPath, ctx: Context,
                      password: Password = None, overwrite: Overwrite = False) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        f.write(out, op_forms.flatten(f.read(input_path), password))
        return f"Flattened: form fields and comments are now part of the pages. Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_pages", annotations=WRITES, description=(
    "Keeps, reorders, deletes or turns pages and writes a new PDF. pages='3,1-2' keeps those pages in that "
    "order; delete='2,5' removes pages; rotate=90 turns rotate_pages (default all) clockwise."))
async def pdf_pages(
    input_path: InputPath, output_path: OutputPath, ctx: Context,
    pages: Annotated[str | None, Field(description="Pages to keep, in the new order, like '3,1-2' or '2-'.")] = None,
    delete: Annotated[str | None, Field(description="Pages to remove instead, like '2,5-6'.")] = None,
    rotate: Annotated[int | None, Field(description="Turn by 90, 180 or 270 degrees clockwise (-90 turns back).")] = None,
    rotate_pages: Annotated[str | None, Field(description="Which pages to turn (default all), numbered as in the input.")] = None,
    password: Password = None, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        data, note = op_pages.edit_pages(f.read(input_path), pages=pages, delete=delete, rotate=rotate,
                                         rotate_pages=rotate_pages, password=password)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_merge", annotations=WRITES, description=(
    "Joins PDFs into one, in the given order, with a bookmark per file. Writes a new PDF."))
async def pdf_merge(
    input_paths: Annotated[list[str], _in("Workspace-relative paths of the PDFs, in order (at least two).")],
    output_path: OutputPath, ctx: Context, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        if len(input_paths) > 200:
            raise PdfToolError("at most 200 files at a time")
        out = f.check_output(output_path, overwrite=overwrite, inputs=input_paths)
        files = [(p, f.read(p)) for p in input_paths]
        if sum(len(d) for _, d in files) > MAX_BYTES:
            raise PdfToolError(f"together the files are larger than {MAX_BYTES // (1024 * 1024)} MB")
        data, note = op_pages.merge(files)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_split", annotations=WRITES, description=(
    "Splits a PDF into several files in output_dir, named after the input and the pages (report-p1-3.pdf). "
    "Pass ranges like ['1-3', '4-'] or every=1 for one file per page."))
async def pdf_split(
    input_path: InputPath,
    output_dir: Annotated[str, _out("Workspace-relative folder for the parts.", "output-dir")],
    ctx: Context,
    ranges: Annotated[list[str] | None, Field(description="One page list per part, like ['1-3', '4-6', '7-'].")] = None,
    every: Annotated[int | None, Field(description="Pages per part instead of ranges (1 = every page on its own).")] = None,
    password: Password = None, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        folder = clean_path(output_dir, what="output_dir")
        stem = clean_path(input_path).rsplit("/", 1)[-1].rsplit(".", 1)[0]
        parts = op_pages.split(f.read(input_path), ranges=ranges, every=every, password=password)
        names = [f.check_output(f"{folder}/{stem}-{label}.pdf", overwrite=overwrite) for label, _ in parts]
        for name, (_, data) in zip(names, parts):
            f.write(name, data)
        shown = ", ".join(names[:10]) + (f" and {len(names) - 10} more" if len(names) > 10 else "")
        return f"Split into {len(names)} file{'' if len(names) == 1 else 's'}: {shown}."
    return await _run(ctx, work)


@server.tool(name="pdf_stamp", annotations=WRITES, description=(
    "Puts text and/or a picture onto pages: a stamp ('PAID', 'COPY'), a diagonal watermark (rotation=45, "
    "opacity=0.2, large font_size), page numbers (text='Page {page} of {pages}'), a date ({date}) or a note "
    "beside a word (anchor_text). Placeholders: {page}, {pages}, {date}. Writes a new PDF."))
async def pdf_stamp(
    input_path: InputPath, output_path: OutputPath, ctx: Context,
    text: Annotated[str | None, Field(description="The text; \\n starts a new line.")] = None,
    image_path: Annotated[str | None, _in("A PNG or JPEG to place, e.g. a logo or a stamp picture.")] = None,
    pages: PageSpec = None, position: Position = None, box: Box = None,
    anchor_text: AnchorText = None, anchor_place: AnchorPlace = None,
    width_mm: Annotated[float | None, Field(description="Width of the picture in mm (default 40; given a box and no size, the picture fills the box).")] = None,
    height_mm: Annotated[float | None, Field(description="Height of the picture in mm (default from its aspect ratio).")] = None,
    font_size: Annotated[float, Field(description="Text size in points.")] = 12,
    color: Annotated[str | None, Field(description="Text colour: a name (red, gray, blue ...) or #rrggbb.")] = None,
    opacity: Annotated[float, Field(description="0.1 (faint) to 1 (solid).")] = 1.0,
    rotation: Annotated[float, Field(description="Degrees counter-clockwise, e.g. 45 for a diagonal watermark.")] = 0,
    border: Annotated[bool, Field(description="Draw a rubber-stamp frame around the text.")] = False,
    password: Password = None, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        image = f.read(image_path, what="image_path") if image_path else None
        data, note = op_stamp.stamp(
            f.read(input_path), text=text, image=image, pages=pages, position=position, box=box,
            anchor_text=anchor_text, anchor_place=anchor_place, width_mm=width_mm, height_mm=height_mm,
            font_size=font_size, color=color, opacity=opacity, rotation=rotation, border=border, password=password,
            time_zone=m.get(TIME_ZONE_META))
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_protect", annotations=WRITES, description=(
    "Encrypts a PDF with AES-256: an open_password to read it at all, and/or restrictions on printing, "
    "copying and editing (enforced by viewers). Sign before protecting. Writes a new PDF."))
async def pdf_protect(
    input_path: InputPath, output_path: OutputPath, ctx: Context,
    open_password: Annotated[str | None, Field(description="Password needed to open the PDF (none: it opens freely).")] = None,
    owner_password: Annotated[str | None, Field(description="Password that lifts the restrictions (none: a random one nobody keeps).")] = None,
    allow_printing: bool = True, allow_copying: bool = False, allow_editing: bool = False,
    allow_forms_and_comments: bool = True,
    password: Password = None, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        data, note = op_security.protect(
            f.read(input_path), open_password=open_password, owner_password=owner_password,
            allow_printing=allow_printing, allow_copying=allow_copying, allow_editing=allow_editing,
            allow_forms_and_comments=allow_forms_and_comments, password=password)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_unprotect", annotations=WRITES, description=(
    "Removes a PDF's password and restrictions, given its password. Writes a new PDF."))
async def pdf_unprotect(
    input_path: InputPath, output_path: OutputPath,
    password: Annotated[str, Field(description="The PDF's open or owner password.")],
    ctx: Context, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        data, note = op_security.unprotect(f.read(input_path), password)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_sign", annotations=WRITES, description=(
    "Signs a PDF with the configured signature: a visible box with the handwritten-signature picture, the "
    "signer's name and the time, plus a PAdES digital signature that makes later changes detectable. Goes "
    "into an empty signature field (field_name), next to a text (anchor_text, e.g. 'Unterschrift'), at a "
    "position or box, or by default bottom-right on the last page; a box that would cover something on the "
    "page is refused. Sign as the LAST step. Writes a new PDF and checks the signature."))
async def pdf_sign(
    input_path: InputPath, output_path: OutputPath, ctx: Context,
    page: Annotated[str | None, Field(description="Page for the signature (default: last page, or where anchor_text is).")] = None,
    position: Position = None, box: Box = None, anchor_text: AnchorText = None, anchor_place: AnchorPlace = None,
    field_name: Annotated[str | None, Field(description="An empty signature field of the form to sign (pdf_form_fields lists them).")] = None,
    width_mm: Annotated[float, Field(description="Width of the signature box.")] = 60.0,
    height_mm: Annotated[float, Field(description="Height of the signature box.")] = 25.0,
    visible: Annotated[bool, Field(description="false: digital signature only, nothing shown on the page.")] = True,
    reason: Annotated[str | None, Field(description="Why it is signed, e.g. 'Approved'; shown in the box.")] = None,
    location: Annotated[str | None, Field(description="Where it is signed, e.g. a city: only a place the user named, never one read off the document.")] = None,
    certify: Annotated[bool, Field(description="Certify the document as its author: afterwards only form filling keeps the signature valid.")] = False,
    allow_covering: Annotated[bool, Field(description="Sign even where the box lies over text, lines or a picture. Only when that is meant (a box over a placeholder); a box that covers something is otherwise refused.")] = False,
    overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        material = _signing_material(m)
        data, note = op_sign.sign(
            f.read(input_path), material, page=page, position=position, box=box, anchor_text=anchor_text,
            anchor_place=anchor_place, field_name=field_name, width_mm=width_mm, height_mm=height_mm,
            visible=visible, reason=reason, location=location, certify=certify,
            timestamp_url=os.environ.get("PDF_MCP_TSA_URL") or None, time_zone=m.get(TIME_ZONE_META),
            allow_covering=allow_covering)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_verify_signatures", annotations=READ_ONLY, description=(
    "Checks every signature in a PDF: unchanged since signing, cryptographically valid, trusted signer, "
    "how much of the file it covers and what was changed after it. Works offline."))
async def pdf_verify_signatures(path: InputPath, ctx: Context) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        results = op_sign.verify(f.read(path), trust=_own_certificate(m))
        if not results:
            return "The PDF carries no signatures."
        return _fmt(results)
    return await _run(ctx, work)


@server.tool(name="pdf_redact", annotations=WRITES, description=(
    "Removes text for good (not just covered): exact texts, regular-expression patterns (e.g. IBANs) or "
    "areas. Pages with something removed become pictures with the remaining words still searchable; form "
    "fields are flattened; bookmarks, attachments and matching document properties are dropped. The result "
    "is searched again before it is written. Pages without a text layer can only be reached with areas."))
async def pdf_redact(
    input_path: InputPath, output_path: OutputPath, ctx: Context,
    texts: Annotated[list[str] | None, Field(description="Exact texts to remove, case-insensitive (e.g. a name).")] = None,
    patterns: Annotated[list[str] | None, Field(description=r"Regular expressions to remove, e.g. DE\d{2}(\s?\d{4}){4}\s?\d{2} for German IBANs.")] = None,
    areas: Annotated[list[dict[str, float]] | None, Field(description="Areas to black out: [{page, x, y, width, height}] in mm from the top-left.")] = None,
    pages: Annotated[str | None, Field(description="Only search these pages (default all).")] = None,
    dpi: Annotated[int, Field(description="Resolution of the rebuilt pages (100-400).")] = 200,
    password: Password = None, overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, inputs=[input_path])
        data, note = op_redact.redact(f.read(input_path), texts=texts, patterns=patterns, areas=areas,
                                      pages=pages, dpi=dpi, password=password)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_render_page", annotations=READ_ONLY, description=(
    "Shows one page as a picture, to check a stamp, a signature, a redaction or a layout."))
async def pdf_render_page(
    path: InputPath, ctx: Context,
    page: Annotated[str | None, Field(description="The page number (default 1, 'last' for the last).")] = None,
    dpi: Annotated[int, Field(description="Resolution, 36-300 (default 110).")] = 110,
    password: Password = None,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> tuple[str, list[Any]]:
        png, number = op_render.render_page(f.read(path), page=page, dpi=dpi, password=password)
        return f"Page {number} of {clean_path(path)}.", [ImageContent(type="image", data=base64.b64encode(png).decode(), mime_type="image/png")]
    return await _run(ctx, work)


@server.tool(name="pdf_create", annotations=WRITES, description=(
    "Typesets Markdown or HTML into a PDF: headings, lists, tables, pictures, page numbers, A4 or Letter. "
    "Pictures must be passed in images and referenced by the same path; nothing is fetched from the web. "
    "<div class=\"page-break\"></div> starts a new page."))
async def pdf_create(
    output_path: OutputPath,
    content: Annotated[str, Field(description="The whole document in Markdown (or HTML with format='html').")],
    ctx: Context,
    format: Annotated[str, Field(description="markdown or html.")] = "markdown",
    title: Annotated[str | None, Field(description="Document title (stored in the PDF's properties).")] = None,
    page_size: Annotated[str, Field(description="A4, A5, Letter or Legal.")] = "A4",
    landscape: bool = False,
    page_numbers: Annotated[bool, Field(description="Page numbers at the bottom.")] = True,
    css: Annotated[str | None, Field(description="Extra CSS for the look.")] = None,
    images: Annotated[list[str] | None, _in("Workspace-relative pictures the content refers to, by the same path.")] = None,
    overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite)
        pictures = {clean_path(p): f.read(p, what="image") for p in images or []}
        data, note = op_create.create(content, format=format, title=title, page_size=page_size, landscape=landscape,
                                      page_numbers=page_numbers, css=css, images=pictures)
        f.write(out, data)
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


@server.tool(name="pdf_make_certificate", annotations=WRITES, description=(
    "Makes a self-signed signing certificate (PKCS#12, .p12) for pdf_sign. Signatures made with it protect the "
    "content; viewers show the signer as not verified by a certification authority."))
async def pdf_make_certificate(
    output_path: Annotated[str, _out("Workspace-relative path for the .p12 file.")],
    name: Annotated[str, Field(description="The signer's name as it should appear.")],
    password: Annotated[str, Field(description="Password protecting the .p12 file (at least 8 characters).")],
    ctx: Context,
    email: str | None = None, organization: str | None = None,
    country: Annotated[str | None, Field(description="Two-letter code like DE.")] = None,
    years: Annotated[int, Field(description="Validity in years (1-10).")] = 3,
    overwrite: Overwrite = False,
) -> CallToolResult:
    def work(f: FileAccess, m: dict[str, Any]) -> str:
        out = f.check_output(output_path, overwrite=overwrite, suffix=".p12")
        data, note = op_sign.make_certificate(name=name, password=password, email=email, organization=organization,
                                              country=country, years=years)
        f.write(out, data, "application/x-pkcs12")
        return f"{note} Saved to {out}."
    return await _run(ctx, work)


def _http_app(token: str | None):
    from starlette.responses import JSONResponse

    @server.custom_route("/health", methods=["GET"])
    async def health(_request):  # noqa: ANN001
        return JSONResponse({"status": "ok", "version": __version__})

    # Files travel inside the request as base64 (4/3 of their size) plus the JSON around them.
    app = server.streamable_http_app(host="0.0.0.0", max_request_body_size=int(MAX_BYTES * 1.4) + 1024 * 1024,
                                      stateless_http=True, json_response=True)
    if not token:
        return app

    async def guarded(scope, receive, send):  # noqa: ANN001
        if scope["type"] == "http" and scope.get("path") != "/health":
            headers = dict(scope.get("headers") or [])
            given = headers.get(b"authorization", b"").decode("latin-1")
            if not hmac.compare_digest(given, f"Bearer {token}"):
                await send({"type": "http.response.start", "status": 401, "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"unauthorized"})
                return
        await app(scope, receive, send)

    return guarded


def main() -> None:
    global ROOT
    parser = argparse.ArgumentParser(prog="pdf_mcp", description="PDF tools over MCP.")
    parser.add_argument("--root", help="folder the tools read and write (stdio use); default $PDF_MCP_ROOT")
    parser.add_argument("--http", action="store_true", help="serve streamable HTTP instead of stdio")
    parser.add_argument("--host", default=os.environ.get("PDF_MCP_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PDF_MCP_PORT", "8096")))
    args = parser.parse_args()
    if args.root:
        ROOT = args.root
    if ROOT and not os.path.isdir(ROOT):
        parser.error(f"--root {ROOT} is not a folder")
    if args.http:
        import uvicorn

        token = os.environ.get("PDF_MCP_TOKEN") or None
        # Signing profiles travel through this endpoint: it never serves a network open by accident.
        if not token and os.environ.get("PDF_MCP_ALLOW_OPEN") != "1":
            parser.error("--http needs PDF_MCP_TOKEN (the bearer token callers send); "
                         "set PDF_MCP_ALLOW_OPEN=1 to serve without one, e.g. on localhost")
        uvicorn.run(_http_app(token), host=args.host, port=args.port, log_level="warning")
    else:
        if not ROOT:
            parser.error("stdio use needs --root (or PDF_MCP_ROOT): the folder the tools work in")
        server.run("stdio")
