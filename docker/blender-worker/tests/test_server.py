"""The blender-worker's HTTP side without Blender: what it accepts, what it refuses, and how it
hands a job's results back. A stand-in "Blender" (a Python script) reads the job file and writes
the report and files ops.py would. Run from the repo root:
    python -m pytest -p no:cacheprovider docker/blender-worker/tests
"""
import base64
import http.client
import importlib.util
import json
import sys
import textwrap
import threading
import urllib.parse
from pathlib import Path

import pytest

SERVER = Path(__file__).resolve().parent.parent / "server.py"


@pytest.fixture
def server_module(monkeypatch):
    spec = importlib.util.spec_from_file_location("blender_worker_server", SERVER)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "blender_worker_server", module)
    spec.loader.exec_module(module)
    return module


def test_a_print_export_needs_a_size(server_module):
    with pytest.raises(server_module.SpecError, match="needs the print size"):
        server_module.validate({"exports": ["3mf"]}, "robot.glb")
    job = server_module.validate({"exports": ["3mf", "stl", "3mf"], "size": {"axis": "height", "mm": 120}}, "robot.glb")
    assert job["exports"] == ["3mf", "stl"]
    # A print export makes the model watertight unless told otherwise.
    assert job["watertight"] is True
    assert server_module.validate({"exports": ["glb"]}, "robot.glb")["watertight"] is False
    # A watertight print shell is held to 600,000 triangles unless the request says otherwise.
    assert job["max_triangles"] == 600_000
    assert server_module.validate({"exports": ["stl"], "size": {"axis": "max", "mm": 50}, "max_triangles": 2_000_000}, "a.stl")["max_triangles"] == 2_000_000
    assert server_module.validate({"exports": ["glb"]}, "a.glb")["max_triangles"] is None


@pytest.mark.parametrize("spec, file, message", [
    ({"script": "import os"}, "a.glb", "unknown settings: script"),
    ({}, "a.blend", "takes a"),
    ({"name": "../../etc"}, "a.glb", "name takes"),
    ({"exports": ["dwg"]}, "a.glb", "exports takes"),
    ({"size": {"axis": "diagonal", "mm": 5}}, "a.glb", "size takes"),
    ({"size": {"axis": "height", "mm": 99999}}, "a.glb", "mm takes a number"),
    ({"max_triangles": True}, "a.glb", "max_triangles takes a number"),
    ({"rotate": {"w": 4}}, "a.glb", "rotate takes"),
])
def test_it_refuses_what_it_will_not_run(server_module, spec, file, message):
    with pytest.raises(server_module.SpecError, match=message):
        server_module.validate(spec, file)


def test_a_check_takes_nothing_but_the_check(server_module):
    assert server_module.validate({"check_only": True, "previews": True}, "robot.stl") == {
        "check_only": True, "previews": True, "name": "model",
    }


FAKE_BLENDER = textwrap.dedent('''
    import json, os, sys
    job = json.load(open(sys.argv[sys.argv.index("--") + 1]))
    os.makedirs(job["out_dir"], exist_ok=True)
    if job.get("name") == "crash":
        print("Traceback: something broke"); sys.exit(1)
    exports = []
    for kind in job.get("exports", []):
        name = job["name"] + "." + kind
        open(os.path.join(job["out_dir"], name), "wb").write(b"made-" + kind.encode())
        exports.append(name)
    json.dump({"exports": exports, "preview": None, "after": {"watertight": True, "size": {"height": job["size"]["mm"]}},
               "seen_input": open(job["input"], "rb").read().decode()}, open(os.path.join(job["out_dir"], "report.json"), "w"))
''')


@pytest.fixture
def running(server_module, tmp_path, monkeypatch):
    fake = tmp_path / "fake_blender.py"
    fake.write_text(FAKE_BLENDER)
    monkeypatch.setattr(server_module, "blender_command", lambda job_path: [sys.executable, str(fake), "--", job_path])
    monkeypatch.setattr(server_module, "_version", "5.2.5")
    server = server_module.http.server.ThreadingHTTPServer(("127.0.0.1", 0), server_module.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_address[1]
    server.shutdown()


def post(port, spec, body=b"solid model", filename="robot.glb"):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    connection.request("POST", "/jobs?spec=" + urllib.parse.quote(json.dumps(spec)), body=body, headers={"X-Model-Filename": filename})
    response = connection.getresponse()
    return response.status, json.loads(response.read())


def test_a_job_comes_back_with_its_report_and_files(running):
    status, answer = post(running, {"name": "robot", "exports": ["3mf", "stl"], "size": {"axis": "height", "mm": 80}})
    assert status == 200
    assert answer["report"]["seen_input"] == "solid model"
    assert [(f["name"], f["contentType"], base64.b64decode(f["data"])) for f in answer["files"]] == [
        ("robot.3mf", "model/3mf", b"made-3mf"),
        ("robot.stl", "model/stl", b"made-stl"),
    ]


def test_a_refused_spec_and_a_failed_blender_say_why(running):
    status, answer = post(running, {"exports": ["stl"]})
    assert status == 400 and "print size" in answer["error"]
    status, answer = post(running, {"name": "crash", "exports": ["glb"]})
    assert status == 422 and "Traceback: something broke" in answer["error"]


def test_health_names_the_blender(running):
    connection = http.client.HTTPConnection("127.0.0.1", running, timeout=10)
    connection.request("GET", "/health")
    assert json.loads(connection.getresponse().read()) == {"status": "ok", "blender": "5.2.5"}
