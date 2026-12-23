"""Where a tool's files come from and go to.

Two ways, chosen per call:

* folder: the server was started with a root folder (Claude Code or Desktop running it with a folder
  mounted). Paths are relative to that folder; nothing outside it can be read or written.
* carried: the caller sends the input files with the request, in `_meta["starlingai/files"]`
  ({path: base64}), and gets every output back as an embedded resource with the URI `workspace:<path>`.
  The server then sees no folder at all. The StarlingAI gateway works this way: it reads the files from the
  workspace of the person the work is for and writes the outputs back there, so the server can never reach
  another person's files, and a hostile PDF that breaks a parser reaches only what it was sent.

A request that carries files is handled the carried way even when a root folder exists.
"""

from __future__ import annotations

import base64
import binascii
import os
import posixpath
from dataclasses import dataclass, field
from typing import Any

from .common import PdfToolError

FILES_META = "starlingai/files"
TIME_ZONE_META = "starlingai/time_zone"
SIGNING_META = "starlingai/signing"
TRUST_META = "starlingai/trust"
MAX_BYTES = int(os.environ.get("PDF_MCP_MAX_BYTES", str(100 * 1024 * 1024)))


def clean_path(path: str, *, what: str = "path") -> str:
    """A safe relative path in POSIX form, or an error saying what is wrong with it."""
    if not isinstance(path, str) or not path.strip():
        raise PdfToolError(f"{what} is empty")
    text = path.strip().replace("\\", "/")
    if text.startswith("/") or (len(text) > 1 and text[1] == ":"):
        raise PdfToolError(f"{what} must be relative to the workspace, not absolute: {path}")
    normal = posixpath.normpath(text)
    if normal == "." or normal.startswith("../") or normal == "..":
        raise PdfToolError(f"{what} leaves the workspace: {path}")
    return normal


@dataclass
class FileAccess:
    root: str | None
    carried: dict[str, str] | None
    outputs: list[tuple[str, bytes, str]] = field(default_factory=list)

    @classmethod
    def for_request(cls, meta: dict[str, Any] | None, root: str | None) -> "FileAccess":
        carried = (meta or {}).get(FILES_META)
        if carried is not None and not isinstance(carried, dict):
            raise PdfToolError(f"_meta[{FILES_META}] must map paths to base64 contents")
        if carried is None and not root:
            raise PdfToolError("this server has no folder to read from and the request carried no files")
        normalised = None
        if carried is not None:
            normalised = {clean_path(k): v for k, v in carried.items()}
        return cls(root=None if carried is not None else os.path.realpath(root), carried=normalised)

    @property
    def is_carried(self) -> bool:
        return self.carried is not None

    def _disk_path(self, path: str) -> str:
        assert self.root is not None
        full = os.path.realpath(os.path.join(self.root, path))
        if full != self.root and not full.startswith(self.root + os.sep):
            raise PdfToolError(f"{path} leaves the folder this server works in")
        return full

    def read(self, path: str, *, what: str = "input") -> bytes:
        name = clean_path(path, what=what)
        if self.carried is not None:
            if name not in self.carried:
                raise PdfToolError(f"{path} was not sent with the request")
            try:
                data = base64.b64decode(self.carried[name], validate=True)
            except (binascii.Error, ValueError) as err:
                raise PdfToolError(f"{path} arrived damaged (not base64)") from err
        else:
            full = self._disk_path(name)
            if not os.path.isfile(full):
                raise PdfToolError(f"{path} does not exist")
            if os.path.getsize(full) > MAX_BYTES:
                raise PdfToolError(f"{path} is larger than {MAX_BYTES // (1024 * 1024)} MB")
            with open(full, "rb") as handle:
                data = handle.read()
        if len(data) > MAX_BYTES:
            raise PdfToolError(f"{path} is larger than {MAX_BYTES // (1024 * 1024)} MB")
        return data

    def check_output(self, path: str, *, overwrite: bool, inputs: list[str] = (), what: str = "output_path",
                     suffix: str | None = ".pdf") -> str:
        """Validates an output path before the work starts, so a long job does not fail at the end."""
        name = clean_path(path, what=what)
        if suffix and not name.lower().endswith(suffix):
            raise PdfToolError(f"{what} must end in {suffix}")
        if not overwrite and name in {clean_path(p) for p in inputs if p}:
            raise PdfToolError(f"{what} is the input file: choose a new name (inputs are never changed) or pass overwrite=true")
        if self.root is not None and not overwrite and os.path.exists(self._disk_path(name)):
            raise PdfToolError(f"{path} exists: choose another name or pass overwrite=true")
        return name

    def write(self, path: str, data: bytes, mime: str = "application/pdf") -> str:
        name = clean_path(path)
        if self.root is not None:
            full = self._disk_path(name)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            temp = full + ".part"
            with open(temp, "wb") as handle:
                handle.write(data)
            os.replace(temp, full)
        else:
            self.outputs.append((name, data, mime))
        return name
