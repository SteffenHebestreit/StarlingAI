# pdf-mcp

PDF tools as an MCP server: create, fill forms, edit pages, stamp, protect, sign, verify, redact, render.

| Tool | Does |
|---|---|
| `pdf_info` | pages, sizes, pages without text, properties, form, signatures, attachments, scripts |
| `pdf_form_fields` / `pdf_form_fill` | list and fill form fields (optionally flatten) |
| `pdf_flatten` | draw fields and comments into the pages, remove the form |
| `pdf_pages` / `pdf_merge` / `pdf_split` | keep, reorder, delete, turn pages; join; split |
| `pdf_stamp` | text or a picture: stamps, watermarks, page numbers, notes beside a word |
| `pdf_protect` / `pdf_unprotect` | AES-256 password and restrictions |
| `pdf_sign` | visible signature (picture, name, time) plus a PAdES signature; keeps earlier signatures valid; refuses a box that would cover something on the page, upright on turned pages |
| `pdf_verify_signatures` | intact, valid, trusted, coverage, changes after signing (offline) |
| `pdf_redact` | remove texts, patterns or areas for good; checks the result again |
| `pdf_render_page` | a page as a picture |
| `pdf_create` | Markdown or HTML to PDF |
| `pdf_make_certificate` | a self-signed signing certificate (.p12) |

Tools that change a document write a new file and never touch their input. Positions are millimetres from
the top-left corner of the page as shown. Pages without a text layer (scans) can be stamped, signed and
redacted by area, but not searched for words: this server does no OCR.

## Claude Code and Claude Desktop

Build once: `docker build -t starlingai/pdf-mcp:dev docker/pdf-mcp`. The server then works in the folder
you mount, over stdio:

```sh
claude mcp add pdf -- docker run -i --rm -v "$PWD:/work" starlingai/pdf-mcp:dev --root /work
```

To sign, mount a folder with your certificate, its password and (optional) a picture of your signature:

```sh
claude mcp add pdf -- docker run -i --rm -v "$PWD:/work" -v "$HOME/.pdf-signing:/keys:ro" \
  -e PDF_MCP_SIGNING_P12=/keys/signer.p12 -e PDF_MCP_SIGNING_PASSWORD_FILE=/keys/password.txt \
  -e PDF_MCP_SIGNING_IMAGE=/keys/signature.png starlingai/pdf-mcp:dev --root /work
```

No certificate yet? Ask for `pdf_make_certificate` once, then move the `.p12` out of the work folder into
the keys folder. A self-signed certificate protects the content against changes; viewers show the signer as
not verified by a certification authority. Signatures that count as handwritten in law (QES) need a
certificate from a trust service.

## StarlingAI

The gateway runs it as the `pdf-mcp` service (`mcp.servers.pdf` in `config/tooling/10-platform.jsonc`) and
carries each file with the request (`_meta` `starlingai/files`), reading from and writing to the workspace
of the person the work is for (`carryFiles`, `packages/core/src/mcp/carry-files.ts`). The service itself has
no workspace mount and no network beyond the internal one, and requires the token `pnpm sai setup`
generates (`SAI_PDF_MCP_TOKEN`). The `document_editor` agent holds its tools.

Each person signs with their own profile, kept encrypted in the gateway's credential store and set up with
the gateway tool `pdf_signature_setup` (make a certificate, import a `.p12`, add a picture of the
handwritten signature). It travels with `pdf_sign` and `pdf_verify_signatures` calls only
(`_meta` `starlingai/signing`, `personalMeta`) and never appears in a tool's arguments or the workspace;
`pdf_make_certificate` is not offered to agents there.

| Variable | Meaning |
|---|---|
| `PDF_MCP_TOKEN` | bearer token the HTTP endpoint requires (`/health` stays open); `--http` refuses to start without one |
| `PDF_MCP_ALLOW_OPEN` | `1` serves HTTP without a token (only where nothing else can reach the port) |
| `PDF_MCP_MAX_BYTES` | largest file, default 100 MB |
| `PDF_MCP_TRUST_ROOTS` | folder of CA certificates that count as trusted when verifying |
| `PDF_MCP_TSA_URL` | time-stamp service for PAdES B-T (needs network; off by default) |
| `TZ` | zone of the time in signature boxes and `{date}` when a request names none (default UTC; the gateway sends the person's zone, `_meta` `starlingai/time_zone`) |

## Tests

```sh
pip install -r requirements.txt pytest && python -m pytest
```
