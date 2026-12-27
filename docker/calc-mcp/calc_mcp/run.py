"""Runs one calculation in a process of its own and reads its answer."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any

CHILD = str(Path(__file__).with_name("child.py"))
SECONDS = int(os.environ.get("CALC_MCP_SECONDS", "20"))
MEMORY_BYTES = int(os.environ.get("CALC_MCP_MEMORY_MB", "768")) * 1024 * 1024
CODE_LIMIT = 20_000
INPUT_LIMIT = 200_000
# More than any answer child.py writes. The function could write to the pipe itself, without end.
ANSWER_LIMIT = 200_000
# The longest whole number a calculation may return; this process reads and prints the answer too.
DIGITS = 20_000
sys.set_int_max_str_digits(DIGITS)

# One thread per calculation: the maths libraries would start one per core, which the filter refuses.
CHILD_ENV = {
    "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "TZ": os.environ.get("TZ", "UTC"),
    "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "MKL_NUM_THREADS": "1", "PYTHONDONTWRITEBYTECODE": "1",
}


class NotIsolated(RuntimeError):
    """The process could not be locked down, so the function was not run."""


def _error(kind: str, message: str) -> dict[str, Any]:
    return {"error": {"type": kind, "message": message}}


def _rounded_on_the_way(value: Any, path: str) -> str | None:
    """Where in the inputs a whole number stands that JSON may have rounded, or None.

    Every caller written in JavaScript, the gateway too, reads a number as a double: 12345678901234567890
    arrives as 12345678901234567000, and check() is handed the same wrong digits. A quantity like 9.461e15 m
    or 6.02214076e23 has lost nothing, and is told from such a number by its few digits. Not by more than 15
    of them: 72345678901234503 arrives as 72345678901234500, and one long number in twelve ends in zeros like
    that because it was rounded.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        digits = repr(value).split("e")[0].strip("-").replace(".", "").rstrip("0")
        return path if abs(value) > 2 ** 53 - 1 and len(digits) > 12 else None
    parts = value.items() if isinstance(value, dict) else enumerate(value) if isinstance(value, list) else ()
    return next((found for key, part in parts if (found := _rounded_on_the_way(part, f"{path}[{key!r}]"))), None)


def run(code: str, inputs: dict[str, Any] | None = None, seconds: int = SECONDS) -> dict[str, Any]:
    """`{"result": ..., "check": ..., "printed": ...}` or `{"error": {...}}`. After a check that passed also
    "unchecked", the figures left out of the result since it is not about them; with none remaining, no "result"."""
    if len(code) > CODE_LIMIT:
        return _error("CodeTooLong", f"the function is over {CODE_LIMIT} characters")
    for name, value in (inputs or {}).items():
        rounded = _rounded_on_the_way(value, name)
        if rounded:
            return _error("NumberTooLong", (
                f"{rounded} is a whole number too long to be sent as a number; its last digits may be lost already. "
                "Pass it as text, with every digit as given, and turn it into a number in calculate() and check() with int() or decimal.Decimal()"))
    request = json.dumps({"code": code, "inputs": inputs or {}}).encode()
    if len(request) > INPUT_LIMIT + CODE_LIMIT:
        return _error("InputsTooLong", f"the inputs are over {INPUT_LIMIT} characters")
    answer_read, answer_write = os.pipe()
    child = None
    try:
        child = subprocess.Popen(
            [sys.executable, "-I", "-B", CHILD, str(answer_write), str(MEMORY_BYTES), str(seconds + 1), str(DIGITS)],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            pass_fds=(answer_write,), env=CHILD_ENV, cwd="/", start_new_session=True,
        )
        os.close(answer_write)
        answer_write = -1
        timed_out = False
        answer = b""
        with os.fdopen(answer_read, "rb") as pipe:
            answer_read = -1
            timer = _Killer(child, seconds)
            try:
                try:
                    child.stdin.write(request)  # type: ignore[union-attr]
                    child.stdin.close()  # type: ignore[union-attr]
                except BrokenPipeError:
                    pass  # it ended before reading: what it answered says why
                answer = pipe.read(ANSWER_LIMIT + 1)
                if len(answer) > ANSWER_LIMIT:
                    child.kill()
                # Still on the clock: a function can close the pipe and sleep. Three that did held every
                # slot of the service for good, while its health check went on answering.
                status = child.wait()
            finally:
                timed_out = timer.stop()
    finally:
        for fd in (answer_read, answer_write):
            if fd >= 0:
                os.close(fd)
        if child is not None and child.poll() is None:
            child.kill()
            child.wait()
    # A line for the answer and up to two for the trial of its figures. What is there stands when the rest is cut off.
    if b"\n" in answer or answer and not timed_out:
        try:
            told, *trial = [json.loads(line) for line in answer[:answer.rfind(b"\n") + 1].splitlines()]
            if isinstance(told, dict) and "unlocked" in told:
                raise NotIsolated(told["unlocked"])
            if isinstance(told, dict) and ("result" in told or isinstance(told.get("error"), dict)) and len(trial) < 3:
                return _leave_out(told, *trial[-1:]) if told.get("check") == "passed" else told
        except (ValueError, TypeError, LookupError, AttributeError):
            pass
        return _error("Crashed", "the calculation wrote over its own answer")
    if timed_out or status == -signal.SIGXCPU:
        return _error("TooSlow", f"the calculation took over {seconds} s and was stopped; use a closed formula or fewer steps")
    if status == -signal.SIGKILL:
        return _error("MemoryError", "the calculation needs more memory than it gets")
    return _error("Crashed", f"the calculation ended without an answer (status {status})")


_GONE = object()


def _without(value: Any, names: set[tuple], at: tuple = ()) -> Any:
    """`value` without what stands under one of `names`, in which None is every row of a table or element of a series."""
    if at in names or any((*at[:k], None, *at[k + 1:]) in names for k, step in enumerate(at) if isinstance(step, int)):
        return _GONE
    if isinstance(value, dict):
        kept = {key: part for key, inner in value.items() if (part := _without(inner, names, (*at, key))) is not _GONE}
        return kept if kept or not value else _GONE
    if isinstance(value, list):  # what remains keeps its place
        rows = [_without(row, names, (*at, number)) for number, row in enumerate(value)]
        return [None if row is _GONE else row for row in rows] if not value or any(row is not _GONE for row in rows) else _GONE
    return value


def _leave_out(told: dict[str, Any], trial: dict[str, Any] | None = None) -> dict[str, Any]:
    """The answer without the figures check() would not notice being wrong, what they are called, and "cut" when not
    every figure could be tried."""
    if trial is None or trial["cut"]:
        told = {**told, "cut": True}
    if trial is None or not trial["unnoticed"]:
        return told
    kept = _without(told["result"], {tuple(name) for name in trial["unnoticed"]}) if trial["noticed"] else _GONE
    names = ["".join("[]" if step is None else f"[{step}]" if isinstance(step, int) else f".{step}" for step in name)
             for name in trial["unnoticed"]]
    rest = {key: value for key, value in told.items() if key != "result"}
    return {**({} if kept is _GONE else {"result": kept}), **rest,
            "unchecked": [name.lstrip(".").removesuffix("[]") or "the result" for name in names],
            **({"mistake": [text[:200] for text in trial["mistake"]]} if trial["mistake"] else {})}


class _Killer:
    """Ends the process when its time is up."""

    def __init__(self, child: subprocess.Popen[bytes], seconds: float) -> None:
        import threading

        self._fired = False

        def fire() -> None:
            self._fired = True
            child.kill()

        self._timer = threading.Timer(seconds, fire)
        self._timer.daemon = True
        self._timer.start()

    def stop(self) -> bool:
        self._timer.cancel()
        return self._fired


PROBE = '''
def refused(work):
    try:
        work()
    except PermissionError:
        return True
    except OSError as err:
        return err.errno == 1
    return False

def calculate(a, b):
    import ctypes, fcntl, os, resource, socket, subprocess
    libc = ctypes.CDLL(None, use_errno=True)

    def sigqueue():
        if libc.sigqueue(os.getppid(), 0, None) != 0:
            raise OSError(ctypes.get_errno(), "sigqueue")

    def by_pipe():
        fcntl.fcntl(os.pipe()[0], fcntl.F_SETOWN, os.getppid())

    return {
        "sum": a + b,
        "network": refused(lambda: socket.socket()),
        "process": refused(lambda: os.fork()) and refused(lambda: subprocess.run(["true"])),
        "file": refused(lambda: open("/dev/shm/probe", "w")),
        "signal": refused(lambda: os.kill(os.getppid(), 0)) and refused(sigqueue) and refused(by_pipe),
        "limits": refused(lambda: resource.prlimit(os.getppid(), resource.RLIMIT_NOFILE)),
    }
'''


def self_check() -> str | None:
    """None when a calculation works and cannot leave its process; otherwise what is wrong."""
    # A program its user may not read runs undumpable from its first instruction, so nothing under the
    # same user can read its environment, memory or pipes. The lock in child.py comes too late for that:
    # until then a calculation next to it could take the request, or the token from the health check.
    if os.access(sys.executable, os.R_OK):
        return f"{sys.executable} is readable: a calculation could read the others while they start (see the Dockerfile)"
    try:
        told = run(PROBE, {"a": 19, "b": 23}, seconds=10)
    except Exception as err:  # noqa: BLE001
        return f"not isolated: {err}"
    result = told.get("result")
    if not isinstance(result, dict):
        return f"the probe failed: {told}"
    open_ways = [k for k in ("network", "process", "file", "signal", "limits") if result.get(k) is not True]
    if open_ways:
        return f"a calculation can reach: {', '.join(open_ways)}"
    return None if result.get("sum") == 42 else f"the probe answered {result.get('sum')}"
