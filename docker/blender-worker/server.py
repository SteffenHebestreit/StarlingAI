"""The blender-worker's HTTP side: takes a 3D model and a job, runs ops.py in a fresh headless
Blender, and answers with the report, the exports and the preview.

  GET  /health                     -> {"status": "ok", "blender": "<version>"}
  POST /jobs?spec=<url-encoded JSON>  body: the model file; header X-Model-Filename: its name
       -> {"report": {...}, "files": [{"name", "contentType", "data": base64}]}
       400 a spec or file it will not take, 413 too large, 422 Blender failed (its last lines),
       503 another job held the worker too long, 504 the job ran past its time

Every value in the spec is checked here, before Blender sees it, and ops.py only ever runs its own
fixed operations: nothing in a request becomes code. One job runs at a time; each gets its own
Blender process and its own folder, removed afterwards.
"""

import base64
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse

BLENDER = os.environ.get("BLENDER_BIN", "/opt/blender/blender")
OPS = os.environ.get("BLENDER_OPS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "ops.py"))
JOB_TIMEOUT = float(os.environ.get("BLENDER_JOB_TIMEOUT", "900"))
QUEUE_WAIT = float(os.environ.get("BLENDER_QUEUE_WAIT", "900"))
MAX_BYTES = int(os.environ.get("BLENDER_MAX_BYTES", str(400 * 1024 * 1024)))
PORT = int(os.environ.get("PORT", "8095"))

INPUTS = {".glb", ".gltf", ".stl", ".obj", ".ply", ".fbx"}
EXPORTS = ("stl", "3mf", "obj", "glb", "fbx", "usdz", "ply")
PRINT_EXPORTS = {"stl", "3mf"}
AXES = {"height", "width", "depth", "max"}
CONTENT_TYPES = {
    ".stl": "model/stl",
    ".3mf": "model/3mf",
    ".zip": "application/zip",
    ".glb": "model/gltf-binary",
    ".fbx": "application/octet-stream",
    ".usdz": "model/vnd.usdz+zip",
    ".ply": "application/x-ply",
    ".png": "image/png",
}

_job_lock = threading.Lock()
_version = None


class SpecError(ValueError):
    """A request this worker will not run, with the reason it says."""


def _number(spec, key, low, high, default=None):
    value = spec.get(key, default)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not (low <= value <= high):
        raise SpecError(f"{key} takes a number from {low} to {high}")
    return value


def _flag(spec, key, default):
    value = spec.get(key, default)
    if not isinstance(value, bool):
        raise SpecError(f"{key} takes true or false")
    return value


def validate(spec, filename):
    """The job ops.py runs, from a request's spec: every value checked, nothing else passed on."""
    if not isinstance(spec, dict):
        raise SpecError("spec takes a JSON object")
    known = {"check_only", "repair", "rotate", "size", "watertight", "detail_mm", "flat_base_mm",
             "max_triangles", "quad_faces", "exports", "previews", "name"}
    unknown = sorted(set(spec) - known)
    if unknown:
        raise SpecError(f"unknown settings: {', '.join(unknown)}")
    extension = os.path.splitext(filename or "")[1].lower()
    if extension not in INPUTS:
        raise SpecError(f"takes a {', '.join(sorted(INPUTS))} file, not {extension or 'a file without a type'}")

    job = {"check_only": _flag(spec, "check_only", False), "previews": _flag(spec, "previews", False)}
    name = spec.get("name", "model")
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,59}", name):
        raise SpecError("name takes letters, digits, dots, dashes and underscores (at most 60)")
    job["name"] = name
    if job["check_only"]:
        return job

    job["repair"] = _flag(spec, "repair", True)
    rotate = spec.get("rotate")
    if rotate is not None:
        if not isinstance(rotate, dict) or set(rotate) - {"x", "y", "z"}:
            raise SpecError('rotate takes {"x", "y", "z"} in degrees')
        job["rotate"] = {axis: _number(rotate, axis, -360, 360, 0) for axis in ("x", "y", "z")}
    size = spec.get("size")
    if size is not None:
        if not isinstance(size, dict) or size.get("axis") not in AXES:
            raise SpecError('size takes {"axis": height|width|depth|max, "mm": number}')
        job["size"] = {"axis": size["axis"], "mm": _number(size, "mm", 0.5, 5000)}
        if job["size"]["mm"] is None:
            raise SpecError("size needs mm")
    exports = spec.get("exports", [])
    if not isinstance(exports, list) or any(kind not in EXPORTS for kind in exports):
        raise SpecError(f"exports takes a list of {', '.join(EXPORTS)}")
    job["exports"] = list(dict.fromkeys(exports))
    # STL and 3MF numbers are millimetres to every slicer: a model nobody sized (a generated one is
    # about one unit across) would print one millimetre tall.
    if PRINT_EXPORTS & set(job["exports"]) and "size" not in job:
        raise SpecError("an STL or 3MF export needs the print size: size {axis, mm}")
    job["watertight"] = _flag(spec, "watertight", bool(PRINT_EXPORTS & set(job["exports"])))
    job["detail_mm"] = _number(spec, "detail_mm", 0.02, 20)
    job["flat_base_mm"] = _number(spec, "flat_base_mm", 0, 100, 0)
    job["max_triangles"] = _number(spec, "max_triangles", 100, 5_000_000)
    # A watertight shell of fine voxels runs to millions of triangles (a 60 MB STL for a 12 cm
    # figure); 600,000 keep every detail a nozzle can lay down.
    if job["max_triangles"] is None and job["watertight"] and PRINT_EXPORTS & set(job["exports"]):
        job["max_triangles"] = 600_000
    job["quad_faces"] = _number(spec, "quad_faces", 100, 200_000)
    for key in ("max_triangles", "quad_faces"):
        if job[key] is not None:
            job[key] = int(job[key])
    return job


def blender_version():
    global _version
    if _version is None:
        out = subprocess.run([BLENDER, "-b", "--factory-startup", "--version"], capture_output=True, text=True, timeout=120)
        line = next((l for l in out.stdout.splitlines() if l.startswith("Blender ")), "")
        _version = line.split(" ", 1)[1].strip() if line else ""
        if not _version:
            raise RuntimeError("blender --version said nothing")
    return _version


def blender_command(job_path):
    """Blender in the background, factory settings (no add-ons or startup scripts of a user),
    running ops.py on the job; a Python error in it ends Blender with exit code 1."""
    return [BLENDER, "-b", "--factory-startup", "-noaudio", "--python-exit-code", "1", "--python", OPS, "--", job_path]


def run_job(job, model_bytes, filename):
    """Runs one job in its own folder and returns (report, files)."""
    folder = tempfile.mkdtemp(prefix="job-")
    try:
        source = os.path.join(folder, "in" + os.path.splitext(filename)[1].lower())
        with open(source, "wb") as handle:
            handle.write(model_bytes)
        out_dir = os.path.join(folder, "out")
        job = {**job, "input": source, "out_dir": out_dir}
        job_path = os.path.join(folder, "job.json")
        with open(job_path, "w", encoding="utf-8") as handle:
            json.dump(job, handle)
        try:
            done = subprocess.run(blender_command(job_path), capture_output=True, text=True, timeout=JOB_TIMEOUT, env={**os.environ, "HOME": folder})
        except subprocess.TimeoutExpired:
            raise JobFailed(504, f"the job ran past {int(JOB_TIMEOUT)} s") from None
        report_path = os.path.join(out_dir, "report.json")
        if done.returncode != 0 or not os.path.exists(report_path):
            tail = "\n".join((done.stdout + done.stderr).strip().splitlines()[-12:])
            raise JobFailed(422, f"Blender failed (exit {done.returncode}):\n{tail}")
        with open(report_path, encoding="utf-8") as handle:
            report = json.load(handle)
        files = []
        for name in [*report.get("exports", []), *([report["preview"]] if report.get("preview") else [])]:
            with open(os.path.join(out_dir, name), "rb") as handle:
                data = handle.read()
            files.append({
                "name": name,
                "contentType": CONTENT_TYPES.get(os.path.splitext(name)[1].lower(), "application/octet-stream"),
                "data": base64.b64encode(data).decode("ascii"),
            })
        return report, files
    finally:
        shutil.rmtree(folder, ignore_errors=True)


class JobFailed(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/health":
            return self._send(404, {"error": "not found"})
        try:
            return self._send(200, {"status": "ok", "blender": blender_version()})
        except Exception as exc:  # the binary is missing or broken: not ready
            return self._send(503, {"status": "error", "error": f"{type(exc).__name__}: {exc}"})

    def do_POST(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path != "/jobs":
            return self._send(404, {"error": "not found"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return self._send(400, {"error": "send the model file as the request body"})
        if length > MAX_BYTES:
            return self._send(413, {"error": f"the model is larger than {MAX_BYTES // (1024 * 1024)} MB"})
        filename = self.headers.get("X-Model-Filename", "")
        try:
            raw = urllib.parse.parse_qs(url.query).get("spec", ["{}"])[0]
            job = validate(json.loads(raw), filename)
        except (SpecError, json.JSONDecodeError) as exc:
            self.rfile.read(length)
            return self._send(400, {"error": str(exc)})
        body = self.rfile.read(length)
        if not _job_lock.acquire(timeout=QUEUE_WAIT):
            return self._send(503, {"error": "another job held the worker too long"})
        try:
            report, files = run_job(job, body, filename)
        except JobFailed as exc:
            return self._send(exc.status, {"error": str(exc)})
        finally:
            _job_lock.release()
        return self._send(200, {"report": report, "files": files})

    def log_message(self, fmt, *args):
        sys.stderr.write("[blender-worker] " + (fmt % args) + "\n")


def main():
    server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    sys.stderr.write(f"[blender-worker] listening on :{PORT}\n")
    server.serve_forever()


if __name__ == "__main__":
    main()
