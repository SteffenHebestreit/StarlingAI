"""PDF tools as an MCP server: create, fill, edit pages, stamp, protect, sign, verify, redact, render.

The operations in `ops/` take and return bytes; `server.py` maps MCP tool calls onto them and moves the
files, either from a folder it was given or carried inside the request (see `files.py`).
"""

__version__ = "0.1.0"
