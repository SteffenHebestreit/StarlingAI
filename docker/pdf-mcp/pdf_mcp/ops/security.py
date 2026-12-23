"""pdf_protect / pdf_unprotect: AES-256 passwords and what a reader may do with the document."""

from __future__ import annotations

import secrets

import pypdf
from pypdf.constants import UserAccessPermissions as P

from ..common import PdfToolError
from .loading import read_pdf, save, signed_note


def protect(
    data: bytes,
    *,
    open_password: str | None = None,
    owner_password: str | None = None,
    allow_printing: bool = True,
    allow_copying: bool = False,
    allow_editing: bool = False,
    allow_forms_and_comments: bool = True,
    password: str | None = None,
) -> tuple[bytes, str]:
    reader = read_pdf(data, password)
    if not open_password and not owner_password and allow_printing and allow_copying and allow_editing and allow_forms_and_comments:
        raise PdfToolError("nothing to protect: set an open_password, or restrict printing, copying or editing")
    if open_password and len(open_password) < 4:
        raise PdfToolError("open_password is too short: use at least 4 characters")
    generated = not owner_password
    owner = owner_password or secrets.token_urlsafe(24)
    flags = P(0)
    if allow_printing:
        flags |= P.PRINT | P.PRINT_TO_REPRESENTATION
    if allow_copying:
        flags |= P.EXTRACT | P.EXTRACT_TEXT_AND_GRAPHICS
    if allow_editing:
        flags |= P.MODIFY | P.ASSEMBLE_DOC
    if allow_forms_and_comments:
        flags |= P.ADD_OR_MODIFY | P.FILL_FORM_FIELDS

    writer = pypdf.PdfWriter(clone_from=reader)
    writer.encrypt(open_password or "", owner, permissions_flag=flags, algorithm="AES-256")
    out = save(writer)

    allowed = [name for name, on in (("printing", allow_printing), ("copying", allow_copying), ("editing", allow_editing),
                                     ("forms and comments", allow_forms_and_comments)) if on]
    note = "Protected with AES-256. " + ("It asks for a password when opened. " if open_password else "It opens without a password. ")
    note += f"Allowed: {', '.join(allowed) if allowed else 'nothing but reading'}."
    if generated:
        note += " No owner password was given, so a random one was set and not kept: the restrictions cannot be lifted later, only the open password removes them with pdf_unprotect."
    note += " Viewers honour these restrictions; they are not a hard barrier against someone determined."
    return out, note + signed_note(reader)


def unprotect(data: bytes, password: str) -> tuple[bytes, str]:
    if not password:
        raise PdfToolError("pass the password of the PDF")
    reader = read_pdf(data, password)
    if not reader.is_encrypted:
        raise PdfToolError("the PDF is not password-protected")
    writer = pypdf.PdfWriter(clone_from=reader)
    return save(writer), "The password and the restrictions are removed." + signed_note(reader)
