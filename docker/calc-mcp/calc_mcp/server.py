"""The MCP server: one tool that runs a calculation the caller has written as a Python function.

    python -m calc_mcp --http --port 8097      the service the StarlingAI gateway reaches
    python -m calc_mcp --stdio                 for Claude Code or Desktop
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
from typing import Annotated, Any

import anyio
from mcp.server.mcpserver import MCPServer
from mcp_types import CallToolResult, TextContent, ToolAnnotations
from pydantic import Field

from . import __version__
from .run import SECONDS, NotIsolated, run, self_check

PARALLEL = int(os.environ.get("CALC_MCP_PARALLEL", "3"))
_SLOTS = anyio.CapacityLimiter(PARALLEL)

server = MCPServer(name="calc", version=__version__, instructions=(
    "Runs a calculation written as a Python function and returns what it computes. Use it for every number "
    "that has to be worked out, however simple."))


NAMES_SHOWN = 20
CHECK_ALL = ("It has to reach every figure another way than calculate() does, from the given values, and assert that the two agree. "
             "Write it so and run it again.")


def render(told: dict[str, Any]) -> tuple[str, bool]:
    """The outcome as text, and whether it is an error.

    Only a figure that check() is about comes back. What the function printed is no such figure and is shown
    only with a mistake it can help to find.
    """
    printed = f"\nprinted:\n{told['printed']}" if told.get("printed") else ""
    if "error" in told:
        err = told["error"]
        where = f" in line {err['line']}: {err['code']}" if err.get("line") else ""
        return f"No result. {err['type']}: {err['message']}{where}{printed}", True
    check = told.get("check")
    if check is None:
        return f"No result. There is no check(). {CHECK_ALL}", True
    if check.startswith(("did not run", "undecided")):
        return f"No result. The check {check}. The mistake is in check() itself: correct it and run it again.", True
    names = told.get("unchecked", [])
    left_out = ", ".join(names[:NAMES_SHOWN]) + (f" and {len(names) - NAMES_SHOWN} more" if len(names) > NAMES_SHOWN else "")
    example = ", even when it is 10 % off"
    if told.get("mistake"):
        example = f", for example with `{told['mistake'][0]}` instead of `{told['mistake'][1]}` in the calculation"
    if "result" not in told:
        return f"No result. check() also passes with a wrong value for {left_out}{example}. {CHECK_ALL}", True
    result = json.dumps(told["result"], ensure_ascii=False, indent=1)
    if check.startswith("failed"):
        return f"No result. The check {check}. calculate() had returned: {result}\nFind out which of the two is wrong and run it again.{printed}", True
    notes = ["check: none was written" if check == "waived" else f"check: {check}{' (not every figure could be tried on it)' if told.get('cut') else ''}"]
    if names:
        notes.append(f"left out: {left_out}. check() also passes with a wrong value there{example}. If the answer needs it, "
                     "let check() reach it another way too, from the given values, and run it again; do not state it otherwise.")
    if printed:
        notes.append("What it printed is not shown; return a figure to get it.")
    return "\n".join([f"result: {result}", *notes]), False


@server.tool(
    name="run_calculation",
    annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False),
    description=(
        "Runs a calculation you write as Python and returns the computed result. `code` defines "
        "`def calculate(...)` whose parameters are the keys of `inputs`; it returns a number, a list, or best a dict "
        "that names every figure with its unit, like {\"monthly_rate_eur\": ..., \"months\": ...}. Return full "
        "precision and round nothing in the function: a rounded value fails its own check. Also define "
        "`def check(result, ...)`: it reaches every figure of the result another way, from the given values (step by "
        "step instead of by formula, or backwards), and asserts that the two agree within a small tolerance, e.g. "
        "`math.isclose(a, b, rel_tol=1e-6)`. A figure that could be wrong without check() noticing is not returned. "
        "Plain numbers will do, for money too; Decimal is for more than 15 digits and cannot be mixed with floats. "
        "The modules math, statistics, decimal, fractions and datetime are there without an import; import "
        f"dateutil, numpy, scipy, sympy (exact and symbolic) or pint (units). No network and no files; at most {SECONDS} s."),
)
async def run_calculation(
    code: Annotated[str, Field(description=(
        "Python source with `def calculate(...)` and `def check(result, ...)`; its imports at the top."))],
    inputs: Annotated[dict[str, Any], Field(description=(
        "The given values by parameter name, as plain numbers, text or lists (a series is one list), e.g. "
        "{\"principal_eur\": 280000}. "
        "A whole number of more than 12 digits as text, or its last digits may be lost."))] = {},  # noqa: B006
) -> CallToolResult:
    try:
        told = await anyio.to_thread.run_sync(lambda: run(code, inputs), limiter=_SLOTS)
        text, failed = render(told)
    except NotIsolated as err:
        text, failed = f"No result. The service cannot isolate a calculation and runs none: {err}", True
    return CallToolResult(content=[TextContent(type="text", text=text)], is_error=failed)


def _http_app(token: str | None):  # noqa: ANN202
    from starlette.responses import JSONResponse

    @server.custom_route("/health", methods=["GET"])
    async def health(_request):  # noqa: ANN001, ANN202
        return JSONResponse({"status": "ok", "version": __version__})

    app = server.streamable_http_app(host="0.0.0.0", max_request_body_size=1024 * 1024, stateless_http=True, json_response=True)
    if not token:
        return app

    async def guarded(scope, receive, send):  # noqa: ANN001, ANN202
        if scope["type"] == "http" and scope.get("path") != "/health":
            given = dict(scope.get("headers") or []).get(b"authorization", b"").decode("latin-1")
            if not hmac.compare_digest(given.encode("latin-1"), f"Bearer {token}".encode()):
                await send({"type": "http.response.start", "status": 401, "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"unauthorized"})
                return
        await app(scope, receive, send)

    return guarded


def _hide_from_calculations() -> None:
    """Calculations run under this user: keep this process's memory and environment (the token) from them."""
    import ctypes

    if ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE
        raise OSError(ctypes.get_errno(), "PR_SET_DUMPABLE")


def main() -> None:
    parser = argparse.ArgumentParser(prog="calc_mcp", description="Calculations over MCP.")
    way = parser.add_mutually_exclusive_group(required=True)
    way.add_argument("--http", action="store_true", help="serve streamable HTTP")
    way.add_argument("--stdio", action="store_true", help="speak MCP over stdin and stdout")
    parser.add_argument("--host", default=os.environ.get("CALC_MCP_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("CALC_MCP_PORT", "8097")))
    args = parser.parse_args()
    _hide_from_calculations()
    wrong = self_check()
    if wrong:
        parser.error(f"refusing to start: {wrong}")
    if args.http:
        import uvicorn

        token = os.environ.pop("CALC_MCP_TOKEN", "") or None
        if not token and os.environ.get("CALC_MCP_ALLOW_OPEN") != "1":
            parser.error("--http needs CALC_MCP_TOKEN (the bearer token callers send); "
                         "set CALC_MCP_ALLOW_OPEN=1 to serve without one, e.g. on localhost")
        uvicorn.run(_http_app(token), host=args.host, port=args.port, log_level="warning")
    else:
        server.run("stdio")
