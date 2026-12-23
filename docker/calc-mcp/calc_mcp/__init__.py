"""Calculations as an MCP server: the caller writes a function, `run.py` runs it in a locked process.

`child.py` is that process: it takes away its own network, files and child processes before it reads the
function, so nothing in the function can bring them back.
"""

__version__ = "0.1.0"
