"""pdf_sign / pdf_verify_signatures / pdf_make_certificate.

A signature here is both things at once: what a person sees (the picture of a handwritten signature, the
name and the time, in a box on the page) and a PAdES signature with a certificate (ETSI.CAdES.detached,
SHA-256), which makes any later change to the signed revision detectable. Signing appends an incremental
update, so signatures already in the document stay valid.

The key never comes from the model's arguments: the server hands it in from its own configuration or from
what the calling gateway carried with the request (server.py).
"""

from __future__ import annotations

import datetime as _dt
import io
import os
import tempfile
from dataclasses import dataclass
from typing import Any

from asn1crypto import x509 as asn1_x509
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID, ObjectIdentifier
from pyhanko import stamp as hk_stamp
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign import fields, signers, timestamps
from pyhanko.sign.validation import validate_pdf_signature
from pyhanko_certvalidator import ValidationContext
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.pdfgen import canvas as rl_canvas

from ..common import MM, Frame, PdfToolError, now_in, parse_pages, place_box, overlay_font
from .anchors import PageInk, anchor_box
from .loading import frame_of, read_pdf

DOCUMENT_SIGNING = ObjectIdentifier("1.3.6.1.4.1.311.10.3.12")


@dataclass
class SigningMaterial:
    """What signing needs and the model never sees: the PKCS#12 file, its password, an optional picture
    of the handwritten signature."""

    p12: bytes
    password: str | None = None
    image: bytes | None = None


def _load_signer(material: SigningMaterial) -> signers.SimpleSigner:
    try:
        signer = signers.SimpleSigner.load_pkcs12_data(
            material.p12, other_certs=None, passphrase=material.password.encode() if material.password else None)
    except Exception as err:
        raise PdfToolError(f"the signing certificate could not be opened (wrong password or not a PKCS#12 file): {err}") from err
    if signer is None:
        raise PdfToolError("the signing certificate could not be opened (wrong password or not a PKCS#12 file)")
    return signer


def _cert_name(cert: asn1_x509.Certificate) -> str:
    subject = cert.subject.native
    return subject.get("common_name") or subject.get("email_address") or cert.subject.human_friendly


def time_line(when: _dt.datetime) -> str:
    """The signing time as the box shows it, with its zone: the server's clock may be UTC."""
    return f"{when:%d.%m.%Y %H:%M} {when.tzname() or ''}".rstrip()


def _appearance(path: str, w: float, h: float, name: str, when: _dt.datetime, image: bytes | None, reason: str | None,
                rotation: int = 0) -> None:
    """The visible part: the picture on top, a fine line, then the name and the time.

    `w` and `h` are the box in user space, where the appearance lives. On a page turned by `rotation`
    the reader sees that box turned with it: drawn as is, the signature lay on its side, squeezed into
    the box's short edge (a scan stored landscape and shown portrait). It is laid out for the box as the
    reader sees it and turned back into user space, as stamps are (common.Frame.visible_matrix).
    """
    font = overlay_font()
    c = rl_canvas.Canvas(path, pagesize=(w, h))
    turn = int(rotation or 0) % 360
    if turn:
        c.transform(*Frame.of((0.0, 0.0, w, h), turn).visible_matrix())
        if turn in (90, 270):
            w, h = h, w
    pad = min(w, h) * 0.05
    lines = [name, time_line(when)]
    if reason:
        lines.append(reason)
    size = max(min(h * 0.12, 9.0), 5.0)
    while size > 4 and max(stringWidth(t, font, size) for t in lines) > w - 2 * pad:
        size -= 0.5
    text_h = len(lines) * size * 1.15
    if image is not None:
        try:
            picture = ImageReader(io.BytesIO(image))
        except Exception as err:
            raise PdfToolError(f"the signature picture could not be read: {err}") from err
        img_bottom = pad + text_h + size * 0.5
        img_h = h - img_bottom - pad
        if img_h > h * 0.25:
            c.drawImage(picture, pad, img_bottom, w - 2 * pad, img_h, mask="auto", preserveAspectRatio=True, anchor="c")
        c.setStrokeColorRGB(0.35, 0.35, 0.35)
        c.setLineWidth(0.5)
        c.line(pad, img_bottom - size * 0.25, w - pad, img_bottom - size * 0.25)
    c.setFillColorRGB(0.1, 0.1, 0.1)
    y = pad + text_h - size
    for index, line in enumerate(lines):
        c.setFont(font, size if index else size * 1.05)
        c.drawString(pad, y, line)
        y -= size * 1.15
    c.showPage()
    c.save()


def sign(
    data: bytes,
    material: SigningMaterial,
    *,
    page: str | None = None,
    position: str | None = None,
    box: list[float] | None = None,
    anchor_text: str | None = None,
    anchor_place: str | None = None,
    field_name: str | None = None,
    width_mm: float = 60.0,
    height_mm: float = 25.0,
    visible: bool = True,
    reason: str | None = None,
    location: str | None = None,
    contact: str | None = None,
    certify: bool = False,
    timestamp_url: str | None = None,
    time_zone: str | None = None,
    allow_covering: bool = False,
) -> tuple[bytes, str]:
    reader = read_pdf(data)
    if reader.is_encrypted:
        raise PdfToolError("the PDF is password-protected: sign it before protecting it, or remove the password first")
    signer = _load_signer(material)
    count = len(reader.pages)
    existing = reader.get_fields() or {}
    use_existing = False
    if field_name and field_name in existing:
        field = existing[field_name]
        if field.get("/FT") != "/Sig":
            raise PdfToolError(f"'{field_name}' is not a signature field")
        if field.get("/V") is not None:
            raise PdfToolError(f"'{field_name}' is already signed")
        use_existing = True
    name = field_name or _free_field_name(existing)

    spec = None
    where = ""
    if not use_existing:
        if anchor_text:
            hint = parse_pages(page, count) if page else None
            if hint is not None and len(hint) != 1:
                raise PdfToolError("with anchor_text, page may name one page at most")
            index, frame, anchor = anchor_box(data, anchor_text, page=hint[0] if hint else None)
        else:
            index = parse_pages(page or "last", count)[0]
            frame, anchor = frame_of(reader.pages[index]), None
        if visible:
            ink = PageInk(data, index)
            # Next to a found text without a stated side: the first of above, below and right that
            # is empty and on the page. A box over text, a picture or a blacked-out bar hides both:
            # the box has no background, and black writing on a black bar cannot be read.
            sides = [anchor_place] if anchor_place or anchor is None or box is not None else ["above", "below", "right"]
            placed = [(side, place_box(frame, width_mm=width_mm, height_mm=height_mm, position=position, box=box,
                                       anchor=anchor, anchor_place=side or ("above" if anchor else None)))
                      for side in sides]
            free = [(side, at) for side, at in placed
                    if not ink.covered(at) and at[0] >= 0 and at[1] >= 0
                    and at[0] + at[2] <= frame.width + 1 and at[1] + at[3] <= frame.height + 1]
            side, (u, v, w, h) = free[0] if free else placed[0]
            covering = not free and ink.covered((u, v, w, h))
            # Signed over something, the box hides it and is itself hard to read, and the signature
            # cannot be moved afterwards. A note beside a finished signature was passed over and the
            # placement reported as checked: nothing is signed then, unless covering is the point.
            if covering and not allow_covering and (side or "").lower() != "over":
                at = ", ".join(f"{value / MM:.0f}" for value in (u, v, w, h))
                tried = ""
                if anchor is not None and box is None:
                    tried = (f" next to '{anchor_text}' (above, below and right of it are all taken)" if len(sides) > 1
                             else f" {side or 'above'} '{anchor_text}'")
                raise PdfToolError(
                    f"nothing was signed: the box{tried} at [{at}] mm on page {index + 1} covers something on the page "
                    "(text, a line or a picture). Put it on an empty place: an empty signature field, anchor_text "
                    "with another side, or a box [x, y, width, height] in mm measured on pdf_render_page. Set "
                    "allow_covering only when the box is meant to lie over what is there.")
            rect = frame.box_to_user(u, v, w, h)
            spec = fields.SigFieldSpec(sig_field_name=name, on_page=index, box=tuple(round(x) for x in rect))
            where = f" on page {index + 1}"
            if anchor is not None and box is None:
                where += f", {side or 'above'} '{anchor_text}'"
                if len(sides) > 1 and side != "above":
                    where += " (the space above it is not empty)"
            if covering:
                where += " (over what is on the page there, as asked)"
            elif not free:
                where += " (the box reaches past the page's edge: move it with anchor_place, position or box)"
        else:
            spec = fields.SigFieldSpec(sig_field_name=name, on_page=index)
            where = " (invisible)"

    meta = signers.PdfSignatureMetadata(
        field_name=name, md_algorithm="sha256", subfilter=fields.SigSeedSubFilter.PADES,
        reason=reason, location=location, contact_info=contact, certify=certify,
    )
    timestamper = timestamps.HTTPTimeStamper(timestamp_url) if timestamp_url else None
    when = now_in(time_zone)
    style = None
    temp_path = None
    try:
        if visible:
            if use_existing:
                rect, turn = _field_rect(reader, field_name)
                w, h = abs(rect[2] - rect[0]), abs(rect[3] - rect[1])
            else:
                w, h = spec.box[2] - spec.box[0], spec.box[3] - spec.box[1]  # type: ignore[union-attr,index]
                turn = frame.rotation
            handle, temp_path = tempfile.mkstemp(suffix=".pdf")
            os.close(handle)
            _appearance(temp_path, max(w, 20), max(h, 10), _cert_name(signer.signing_cert), when, material.image, reason,
                        rotation=turn)
            style = hk_stamp.StaticStampStyle.from_pdf_file(temp_path, border_width=0)
        writer = IncrementalPdfFileWriter(io.BytesIO(data), strict=False)
        out = io.BytesIO()
        signers.PdfSigner(meta, signer, timestamper=timestamper, stamp_style=style, new_field_spec=spec).sign_pdf(
            writer, existing_fields_only=use_existing, output=out)
    except PdfToolError:
        raise
    except Exception as err:
        raise PdfToolError(f"signing failed: {err}") from err
    finally:
        if temp_path and os.path.exists(temp_path):
            os.remove(temp_path)

    signed = out.getvalue()
    own = signer.signing_cert
    results = verify(signed, trust=[own.dump()])
    mine = [r for r in results if r.get("field") == name]
    if not mine or not mine[0].get("intact") or not mine[0].get("valid"):
        raise PdfToolError(f"the signed file did not verify: {mine[0] if mine else 'signature not found'}")
    level = "PAdES B-T (with a time stamp)" if timestamp_url else "PAdES B-B"
    note = (f"Signed{where} in field '{name}' as {_cert_name(own)}, {level}; the signature checks out and covers the whole document."
            + (" It certifies the document: later changes other than filling forms break it." if certify else ""))
    return signed, note


def _free_field_name(existing: dict[str, Any]) -> str:
    n = 1
    while f"Signature{n}" in existing:
        n += 1
    return f"Signature{n}"


def _field_rect(reader, field_name: str) -> tuple[list[float], int]:
    """The field's box in user space and how far its page is turned."""
    for page in reader.pages:
        for ref in page.get("/Annots") or []:
            annot = ref.get_object()
            if annot.get("/Subtype") != "/Widget":
                continue
            node, names = annot, []
            while node is not None:
                if node.get("/T") is not None:
                    names.append(str(node["/T"]))
                parent = node.get("/Parent")
                node = parent.get_object() if parent is not None else None
            if ".".join(reversed(names)) == field_name:
                return [float(v) for v in annot.get("/Rect")], int(page.rotation or 0) % 360
    raise PdfToolError(f"'{field_name}' has no place on a page")


def verify(data: bytes, trust: list[bytes] | None = None) -> list[dict[str, Any]]:
    """Every signature: is the signed revision unchanged, does the cryptography hold, is the certificate one
    we trust, how much of the file it covers and what changed after it. Never fetches anything online."""
    roots = []
    for der in list(trust or []) + _env_roots():
        try:
            roots.append(asn1_x509.Certificate.load(der))
        except Exception:
            continue
    try:
        reader = PdfFileReader(io.BytesIO(data), strict=False)
    except Exception as err:
        raise PdfToolError(f"the PDF could not be read: {err}") from err
    results = []
    for sig in reader.embedded_signatures:
        entry: dict[str, Any] = {"field": sig.field_name}
        try:
            context = ValidationContext(trust_roots=roots, allow_fetching=False)
            status = validate_pdf_signature(sig, context)
            cert = status.signing_cert
            entry.update({
                "signer": _cert_name(cert) if cert is not None else None,
                "intact": bool(status.intact),
                "valid": bool(status.valid),
                "trusted": bool(status.trusted),
                "covers": str(status.coverage.name).lower().replace("_", " ") if status.coverage else None,
                "changes_after_signing": str(status.modification_level.name).lower().replace("_", " ") if status.modification_level else None,
                "time": status.signer_reported_dt.isoformat() if status.signer_reported_dt else None,
                "time_stamp": "yes" if status.timestamp_validity is not None else "no",
            })
            if cert is not None:
                entry["certificate_valid_until"] = cert["tbs_certificate"]["validity"]["not_after"].native.date().isoformat()
                if cert.subject == cert.issuer:
                    entry["certificate"] = "self-signed"
            if not status.trusted:
                entry["trust_note"] = "the certificate does not lead to a trusted root here: the content is protected, the signer's identity is not vouched for by a CA"
        except Exception as err:  # a broken signature must not hide the others
            entry["error"] = f"could not be checked: {err}"
        results.append(entry)
    return results


def _env_roots() -> list[bytes]:
    folder = os.environ.get("PDF_MCP_TRUST_ROOTS")
    if not folder or not os.path.isdir(folder):
        return []
    out = []
    for name in sorted(os.listdir(folder)):
        path = os.path.join(folder, name)
        try:
            with open(path, "rb") as handle:
                raw = handle.read()
            if b"-----BEGIN CERTIFICATE-----" in raw:
                out.append(x509.load_pem_x509_certificate(raw).public_bytes(serialization.Encoding.DER))
            else:
                out.append(raw)
        except Exception:
            continue
    return out


def make_certificate(*, name: str, password: str, email: str | None = None, organization: str | None = None,
                     country: str | None = None, years: int = 3) -> tuple[bytes, str]:
    """A self-signed signing certificate and its key as PKCS#12 (RSA 3072, SHA-256)."""
    if not name.strip():
        raise PdfToolError("name is required: it is what the signature shows")
    if len(password) < 8:
        raise PdfToolError("password must have at least 8 characters")
    if not 1 <= years <= 10:
        raise PdfToolError("years must be between 1 and 10")
    if country and len(country) != 2:
        raise PdfToolError("country is a two-letter code like DE")
    key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    parts = [x509.NameAttribute(NameOID.COMMON_NAME, name.strip())]
    if organization:
        parts.append(x509.NameAttribute(NameOID.ORGANIZATION_NAME, organization.strip()))
    if country:
        parts.append(x509.NameAttribute(NameOID.COUNTRY_NAME, country.upper()))
    if email:
        parts.append(x509.NameAttribute(NameOID.EMAIL_ADDRESS, email.strip()))
    subject = x509.Name(parts)
    now = _dt.datetime.now(_dt.timezone.utc)
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject).issuer_name(subject).public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - _dt.timedelta(minutes=5))
        .not_valid_after(now + _dt.timedelta(days=365 * years))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=True, key_encipherment=False,
                                     data_encipherment=False, key_agreement=False, key_cert_sign=False,
                                     crl_sign=False, encipher_only=False, decipher_only=False), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION, DOCUMENT_SIGNING]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
    )
    if email:
        builder = builder.add_extension(x509.SubjectAlternativeName([x509.RFC822Name(email.strip())]), critical=False)
    cert = builder.sign(key, hashes.SHA256())
    p12 = pkcs12.serialize_key_and_certificates(
        name.strip().encode(), key, cert, None, serialization.BestAvailableEncryption(password.encode()))
    note = (f"Made a self-signed signing certificate for {name.strip()}, valid until "
            f"{(now + _dt.timedelta(days=365 * years)).date().isoformat()}. Signatures made with it protect the "
            "content against changes; viewers show the signer as not verified by a certification authority.")
    return p12, note
