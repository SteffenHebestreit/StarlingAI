"""The tools through a real MCP client: the schema the caller sees, both ways of moving files."""

import base64
import io

import pypdf
import pytest
from mcp.client.client import Client

from conftest import PERSON, text_of
from pdf_mcp import server as srv

pytestmark = pytest.mark.anyio


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def _resources(result):
    return {c.resource.uri: base64.b64decode(c.resource.blob) for c in result.content if c.type == "resource"}


async def test_tools_mark_their_files():
    async with Client(srv.server) as client:
        tools = {t.name: t for t in (await client.list_tools()).tools}
    assert {"pdf_info", "pdf_form_fill", "pdf_sign", "pdf_redact", "pdf_merge", "pdf_split", "pdf_create"} <= set(tools)
    props = tools["pdf_stamp"].input_schema["properties"]
    assert props["input_path"]["x-file"] == "input"
    assert props["image_path"]["x-file"] == "input"
    assert props["output_path"]["x-file"] == "output"
    assert tools["pdf_merge"].input_schema["properties"]["input_paths"]["x-file"] == "input"
    assert tools["pdf_split"].input_schema["properties"]["output_dir"]["x-file"] == "output-dir"
    assert "ctx" not in tools["pdf_info"].input_schema["properties"]
    # Nothing about the signing key is an argument.
    assert not {"p12", "certificate", "key", "signing_password"} & set(tools["pdf_sign"].input_schema["properties"])


async def test_carried_files(letter_pdf, monkeypatch):
    monkeypatch.setattr(srv, "ROOT", None)
    meta = {"starlingai/files": {"docs/letter.pdf": _b64(letter_pdf)}}
    async with Client(srv.server) as client:
        result = await client.call_tool("pdf_stamp", {"input_path": "docs/letter.pdf", "output_path": "docs/out.pdf",
                                                      "text": "KOPIE", "pages": "1"}, meta=meta)
        assert not result.is_error, result.content[0].text
        out = _resources(result)
        assert list(out) == ["workspace:docs/out.pdf"]
        assert "KOPIE" in text_of(out["workspace:docs/out.pdf"])

        missing = await client.call_tool("pdf_info", {"path": "docs/other.pdf"}, meta=meta)
        assert missing.is_error and "was not sent" in missing.content[0].text

        nowhere = await client.call_tool("pdf_info", {"path": "docs/letter.pdf"})
        assert nowhere.is_error and "no folder" in nowhere.content[0].text


async def test_folder_mode(letter_pdf, tmp_path, monkeypatch):
    monkeypatch.setattr(srv, "ROOT", str(tmp_path))
    (tmp_path / "letter.pdf").write_bytes(letter_pdf)
    async with Client(srv.server) as client:
        result = await client.call_tool("pdf_pages", {"input_path": "letter.pdf", "output_path": "out/first.pdf", "pages": "1"})
        assert not result.is_error, result.content[0].text
        assert len(pypdf.PdfReader(io.BytesIO((tmp_path / "out" / "first.pdf").read_bytes())).pages) == 1
        again = await client.call_tool("pdf_pages", {"input_path": "letter.pdf", "output_path": "out/first.pdf", "pages": "1"})
        assert again.is_error and "exists" in again.content[0].text
        same = await client.call_tool("pdf_pages", {"input_path": "letter.pdf", "output_path": "letter.pdf", "pages": "1"})
        assert same.is_error and "is the input file" in same.content[0].text
        escape = await client.call_tool("pdf_info", {"path": "../letter.pdf"})
        assert escape.is_error and "leaves the workspace" in escape.content[0].text


async def test_sign_with_carried_profile(letter_pdf, certificate, signature_png, monkeypatch):
    monkeypatch.setattr(srv, "ROOT", None)
    monkeypatch.delenv("PDF_MCP_SIGNING_P12", raising=False)
    p12, password = certificate
    profile = {"p12": _b64(p12), "password": password, "image": _b64(signature_png)}
    files = {"starlingai/files": {"v.pdf": _b64(letter_pdf)}}
    async with Client(srv.server) as client:
        unsigned = await client.call_tool("pdf_sign", {"input_path": "v.pdf", "output_path": "v-signed.pdf"}, meta=files)
        assert unsigned.is_error and "no signature is set up for the person signing" in unsigned.content[0].text
        result = await client.call_tool("pdf_sign", {"input_path": "v.pdf", "output_path": "v-signed.pdf",
                                                     "anchor_text": "Unterschrift Auftraggeber"},
                                        meta={**files, "starlingai/signing": profile})
        assert not result.is_error, result.content[0].text
        signed = _resources(result)["workspace:v-signed.pdf"]
        check = await client.call_tool("pdf_verify_signatures", {"path": "s.pdf"},
                                       meta={"starlingai/files": {"s.pdf": _b64(signed)}, "starlingai/signing": profile})
        text = check.content[0].text
        assert "intact: True" in text and "trusted: True" in text and PERSON in text


async def test_the_callers_time_zone_reaches_the_signature(letter_pdf, certificate, monkeypatch):
    monkeypatch.setattr(srv, "ROOT", None)
    seen = {}
    real = srv.op_sign.sign
    monkeypatch.setattr(srv.op_sign, "sign", lambda *a, **k: (seen.update(k), real(*a, **k))[1])
    p12, password = certificate
    meta = {"starlingai/files": {"v.pdf": _b64(letter_pdf)}, "starlingai/time_zone": "Europe/Berlin",
            "starlingai/signing": {"p12": _b64(p12), "password": password}}
    async with Client(srv.server) as client:
        result = await client.call_tool("pdf_sign", {"input_path": "v.pdf", "output_path": "w.pdf"}, meta=meta)
    assert not result.is_error, result.content[0].text
    assert seen["time_zone"] == "Europe/Berlin"


async def test_render_returns_a_picture(letter_pdf, monkeypatch):
    monkeypatch.setattr(srv, "ROOT", None)
    async with Client(srv.server) as client:
        result = await client.call_tool("pdf_render_page", {"path": "a.pdf", "page": "2", "dpi": 50},
                                        meta={"starlingai/files": {"a.pdf": _b64(letter_pdf)}})
    assert [c.type for c in result.content] == ["text", "image"]
    assert base64.b64decode(result.content[1].data)[:4] == b"\x89PNG"


async def test_split_names_its_parts(letter_pdf, monkeypatch):
    monkeypatch.setattr(srv, "ROOT", None)
    async with Client(srv.server) as client:
        result = await client.call_tool("pdf_split", {"input_path": "in/brief.pdf", "output_dir": "teile", "every": 1},
                                        meta={"starlingai/files": {"in/brief.pdf": _b64(letter_pdf)}})
    assert not result.is_error, result.content[0].text
    assert sorted(_resources(result)) == ["workspace:teile/brief-p1.pdf", "workspace:teile/brief-p2.pdf"]
