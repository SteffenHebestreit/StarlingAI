"""The tool through a real MCP client, and the HTTP door."""

import anyio
import pytest
from mcp.client.client import Client

from calc_mcp import server as srv

pytestmark = pytest.mark.anyio

DOUBLE = "def calculate(a):\n    return {'double': a * 2}\n\ndef check(result, a):\n    assert result['double'] == a + a\n"


async def test_the_schema_the_model_sees():
    async with Client(srv.server) as client:
        tools = (await client.list_tools()).tools
    assert [t.name for t in tools] == ["run_calculation"]
    schema = tools[0].input_schema
    assert set(schema["properties"]) == {"code", "inputs"} and schema["required"] == ["code"]
    assert "def calculate" in tools[0].description and "def check" in tools[0].description


async def test_result_check_and_errors():
    async with Client(srv.server) as client:
        good = await client.call_tool("run_calculation", {"code": DOUBLE, "inputs": {"a": 21}})
        assert not good.is_error and good.content[0].text == 'result: {\n "double": 42\n}\ncheck: passed'
        for lacking, says in (("", "There is no check()"), ("\ndef check(result):\n    return 0.0", "The check undecided: check() returned 0.0"),
                              ("\ndef check(result):\n    assert result > 0", "check() also passes with a wrong value for the result")):
            unchecked = await client.call_tool("run_calculation", {"code": f"def calculate():\n    print(7)\n    return 7{lacking}"})
            assert unchecked.is_error and unchecked.content[0].text.startswith(f"No result. {says}") and "7" not in unchecked.content[0].text
        waived = await client.call_tool("run_calculation", {"code": "def calculate():\n    return 7\n\ncheck = None"})
        assert not waived.is_error and waived.content[0].text == "result: 7\ncheck: none was written"
        part = await client.call_tool("run_calculation", {"code": DOUBLE.replace("a * 2}", "a * 2, 'triple': a * 3}"), "inputs": {"a": 21}})
        assert not part.is_error and part.content[0].text.startswith('result: {\n "double": 42\n}\ncheck: passed\nleft out: triple. ') and "63" not in part.content[0].text
        wrong = await client.call_tool("run_calculation", {"code": DOUBLE.replace("a * 2", "a * 3"), "inputs": {"a": 1}})
        assert wrong.is_error and wrong.content[0].text.startswith("No result. The check failed")
        lame = await client.call_tool("run_calculation", {"code": DOUBLE.replace("a + a", "a + b"), "inputs": {"a": 1}})
        assert lame.is_error and "The check did not run, NameError" in lame.content[0].text and "result:" not in lame.content[0].text
        broken = await client.call_tool("run_calculation", {"code": "def calculate(a):\n    return a / 0", "inputs": {"a": 1}})
        assert broken.is_error and "ZeroDivisionError" in broken.content[0].text and "line 2: return a / 0" in broken.content[0].text


async def test_calls_run_side_by_side():
    slow = "import time\ndef calculate():\n    time.sleep(1.5)\n    return 1"
    async with Client(srv.server) as client:
        start = anyio.current_time()
        async with anyio.create_task_group() as group:
            for _ in range(3):
                group.start_soon(client.call_tool, "run_calculation", {"code": slow})
        assert anyio.current_time() - start < 4


async def test_http_needs_the_token():
    sent = []

    async def send(message):
        sent.append(message)

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    app = srv._http_app("right")
    for given in (b"", b"Bearer wrong", b"right"):
        sent.clear()
        await app({"type": "http", "path": "/mcp", "method": "POST", "headers": [(b"authorization", given)]}, receive, send)
        assert sent[0]["status"] == 401
