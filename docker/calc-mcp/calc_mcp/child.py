"""The process one calculation runs in. Started as a script (`python -I child.py`), never imported by it.

Order matters: limits and the system call filter are in place BEFORE the function is read from stdin.
The answer goes to a pipe of its own, so whatever the function prints cannot be taken for the result.
"""

import json
import os
import sys

PRINT_LIMIT = 4_000
RESULT_LIMIT = 24_000

# What a calculation never needs: the network, other processes, other processes' memory, and memory that
# outlives it. Refused with EPERM, which Python shows as a PermissionError the caller can read.
DENIED = (
    "socket", "socketpair", "connect", "bind", "listen", "accept", "accept4", "sendto", "sendmsg", "sendmmsg",
    "fork", "vfork", "clone", "clone3", "execve", "execveat", "setsid", "unshare", "setns",
    "kill", "tkill", "tgkill", "rt_sigqueueinfo", "rt_tgsigqueueinfo", "pidfd_open", "pidfd_send_signal",
    "pidfd_getfd", "ptrace", "setpriority", "ioprio_set", "migrate_pages", "move_pages",
    "process_vm_readv", "process_vm_writev", "prctl", "seccomp", "bpf", "keyctl", "add_key", "request_key",
    "shmget", "msgget", "semget", "mq_open", "io_uring_setup", "userfaultfd", "perf_event_open",
    "mkdir", "mkdirat", "mknod", "mknodat", "symlink", "symlinkat", "link", "linkat", "unlink", "unlinkat",
    "rename", "renameat", "renameat2", "creat", "openat2",
)
# What every architecture has: a rule for one of these that cannot be set is an error, not a gap.
CERTAIN = ("socket", "clone", "clone3", "execve", "kill", "rt_sigqueueinfo", "ptrace")
# Allowed for the calculation itself (pid 0). With another pid they reach the server and the calculations
# beside this one, which run under the same user: a limit of three open files ends the service for good.
OWN_PROCESS_ONLY = ("prlimit64", "sched_setaffinity", "sched_setscheduler", "sched_setparam", "sched_setattr")
# fcntl: F_SETOWN and F_SETOWN_EX name the process a pipe's signal goes to, F_SETSIG which signal.
SIGNAL_BY_PIPE = (8, 15, 10)


def lock(memory_bytes: int, cpu_seconds: int) -> None:
    """Takes away, for good, everything a calculation does not need. Raises if any part cannot be done."""
    import ctypes
    import errno
    import resource

    import pyseccomp as sc

    # Not dumpable: another calculation under the same user cannot read this one's memory or pipes. In the
    # image it has been so since it started (run.py, self_check).
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE
        raise OSError(ctypes.get_errno(), "PR_SET_DUMPABLE")
    for what, value in (
        (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_NOFILE, 64),
        (resource.RLIMIT_AS, memory_bytes), (resource.RLIMIT_CPU, cpu_seconds),
    ):
        resource.setrlimit(what, (value, value))
    flt = sc.SyscallFilter(sc.ALLOW)
    refuse = sc.ERRNO(errno.EPERM)
    for name in DENIED:
        try:
            flt.add_rule(refuse, name)
        except (OSError, ValueError, RuntimeError):
            if name in CERTAIN:
                raise
    for name in OWN_PROCESS_ONLY:
        flt.add_rule(refuse, name, sc.Arg(0, sc.NE, 0))
    for command in SIGNAL_BY_PIPE:
        # The kernel reads 32 bits of the 64 in the register, so only those are compared.
        flt.add_rule(refuse, "fcntl", sc.Arg(1, sc.MASKED_EQ, 0xFFFFFFFF, command))
    for flag in (os.O_WRONLY, os.O_RDWR, os.O_CREAT):
        flt.add_rule(refuse, "openat", sc.Arg(2, sc.MASKED_EQ, flag, flag))
        try:
            flt.add_rule(refuse, "open", sc.Arg(1, sc.MASKED_EQ, flag, flag))
        except (OSError, ValueError, RuntimeError):
            pass  # arm64 has no open
    flt.load()  # sets no_new_privs itself


class _Printed:
    """Keeps the first PRINT_LIMIT characters of what the function prints."""

    def __init__(self) -> None:
        self.parts: list[str] = []
        self.size = 0

    def write(self, text: str) -> int:
        if self.size < PRINT_LIMIT:
            self.parts.append(text[: PRINT_LIMIT - self.size])
        self.size += len(text)
        return len(text)

    def flush(self) -> None:
        pass

    def text(self) -> str:
        cut = f"\n[{self.size - PRINT_LIMIT} more characters printed]" if self.size > PRINT_LIMIT else ""
        return "".join(self.parts) + cut


def plain(value, path="result"):  # noqa: ANN001, ANN201
    """The value as JSON data, exact where JSON can hold it and refused where it cannot."""
    import datetime
    import decimal
    import fractions
    import math

    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"{path} is {value}, not a number that can be reported")
        if value.is_integer() and abs(value) < 2 ** 53:
            # Exact, and 15 digits would cut 1.5 * 1024 ** 5. But 17.58 * 3e14 is 5273999999999999: beside a
            # number of few digits, by no more than a float can tell apart, that one is meant.
            short = float(format(value, ".12g"))
            return int(short if abs(short - value) <= math.ulp(value) else value)
        rounded = float(format(value, ".15g"))  # 0.30000000000000004 is 0.3
        return int(rounded) if rounded.is_integer() and abs(rounded) < 1e15 else rounded
    if isinstance(value, decimal.Decimal):
        if not value.is_finite():
            raise ValueError(f"{path} is {value}, not a number that can be reported")
        text = format(value, "f")
        # 12.50 * 2.4 is 30.000, which half the world reads as thirty thousand.
        whole, point, places = text.partition(".")
        return f"{whole}.{places[:2]}{places[2:].rstrip('0')}" if point else text
    if isinstance(value, fractions.Fraction):
        try:
            return {"exact": str(value), "decimal": plain(float(value), path)}
        except OverflowError:
            short = decimal.Context(prec=15).divide(decimal.Decimal(value.numerator), decimal.Decimal(value.denominator))
            return {"exact": str(value), "decimal": str(short)}
    if isinstance(value, complex):
        return {"real": plain(value.real, path), "imaginary": plain(value.imag, path)}
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, datetime.timedelta):
        return {"text": str(value), "seconds": plain(value.total_seconds(), path)}
    if isinstance(value, dict):
        return {str(k): plain(v, f"{path}[{k!r}]") for k, v in value.items()}
    if isinstance(value, (set, frozenset)):
        return [plain(v, path) for v in sorted(value, key=repr)]
    if isinstance(value, (list, tuple, range)):
        return [plain(v, f"{path}[{i}]") for i, v in enumerate(value)]
    module = type(value).__module__.split(".")[0]
    if module == "numpy" and hasattr(value, "tolist"):
        return plain(value.tolist(), path)
    if module == "pint" and hasattr(value, "magnitude"):
        return {"value": plain(value.magnitude, path), "unit": f"{value.units:~P}" or "dimensionless"}
    if module == "sympy":
        if getattr(value, "is_number", False) and getattr(value, "is_finite", True) is not False:
            if value.is_Integer:
                return int(value)
            if value.is_Float and value._prec > 53:
                return str(value)  # digits that were asked for (sympy.N(x, 30)) and that a float would cut
            if value.is_Float and value._prec < 53:
                # Fewer digits than a float has, left by round(x, 2) or asked for (x.evalf(6)), and what is
                # calculated from it has no more: a rate of 585.98 times 48 is 28127.0625, shown as 28127, and
                # 28127.04 is right. Only a number that is what it shows is one: 377767.16 is.
                import sympy

                shown = str(value)
                if sympy.Float(shown, precision=value._prec) != value:
                    raise ValueError(
                        f"{path} is a sympy number that keeps only a few digits, {shown}. "
                        "Round nothing before the end and call evalf() without a number of digits")
                short_float = float(shown)
                return plain(short_float, path) if math.isfinite(short_float) else shown
            short = value.evalf()
            try:
                number = complex(short)
            except OverflowError:
                number = complex(math.inf)
            if value.is_finite and not (math.isfinite(number.real) and math.isfinite(number.imag)):
                shown = str(short)  # finite, only beyond what a float holds
            else:
                shown = plain(number.real if number.imag == 0 else number, path)
            return shown if value.is_Float else {"exact": str(value), "decimal": shown}
        return str(value)
    raise TypeError(f"{path} is a {type(value).__name__}; return numbers, text, lists or a dict of them")


def outcome(verdict) -> str:  # noqa: ANN001
    """What the value check() returned says. numpy and sympy have a true and a false of their own."""
    if verdict is None:
        return "passed"
    kind = type(verdict).__name__
    if kind == "ndarray" and verdict.dtype == bool:
        verdict, kind = verdict.all(), "bool"
    if kind in ("bool", "bool_", "BooleanTrue", "BooleanFalse"):
        return "passed" if verdict else "failed: check() returned False"
    return f"undecided: check() returned {str(verdict)[:200]}, which says neither yes nor no; let it assert"


def explain(err: BaseException, source: str) -> dict:
    """The error with the line of the caller's own function it came from."""
    line = err.lineno if isinstance(err, SyntaxError) else None
    if line is None:
        step = err.__traceback__
        while step is not None:
            if step.tb_frame.f_code.co_filename == "<calculation>":
                line = step.tb_lineno
            step = step.tb_next
    # The frames hold what the function had built. After a MemoryError that is all the memory there is.
    err.__traceback__ = None
    lines = source.splitlines()
    told = {"type": type(err).__name__, "message": str(err)[:1_000]}
    if line and 0 < line <= len(lines):
        told["line"] = line
        told["code"] = lines[line - 1].strip()[:200]
    return told


def refuting(err: BaseException, source: str) -> bool:
    """Whether a check was already saying no when the error came: in a `raise`, or in the message of an
    `assert`, which is put together only after its condition was false."""
    import ast

    noes = [node if isinstance(node, ast.Raise) else node.msg for node in ast.walk(ast.parse(source))
            if isinstance(node, ast.Raise) or isinstance(node, ast.Assert) and node.msg]
    step = err.__traceback__
    while step is not None:
        code = step.tb_frame.f_code
        if code.co_filename == "<calculation>":
            line, end_line, column, end_column = list(code.co_positions())[step.tb_lasti // 2]
            if None not in (line, end_line, column, end_column) and any(
                (no.lineno, no.col_offset) <= (line, column) and (end_line, end_column) <= (no.end_lineno, no.end_col_offset)
                for no in noes
            ):
                return True
        step = step.tb_next
    return False


def call(function, leading: tuple, values: dict):  # noqa: ANN001, ANN201
    """The function with `values` by parameter name. A series given to `*values` is spread over it."""
    import inspect

    try:
        parameters = list(inspect.signature(function).parameters.values())[len(leading):]
    except (TypeError, ValueError):
        parameters = []
    star = next((p for p in parameters if p.kind is p.VAR_POSITIONAL), None)
    before = [p.name for p in parameters[:parameters.index(star)]] if star else []
    if star is None or not isinstance(values.get(star.name), list) or any(name not in values for name in before):
        return function(*leading, **values)
    by_name = {name: value for name, value in values.items() if name not in (*before, star.name)}
    return function(*leading, *(values[name] for name in before), *values[star.name], **by_name)


def missing(function, values: dict) -> list[str]:  # noqa: ANN001
    """The parameters that need a value and get none. A name calculate() does not know is Python's to report."""
    import inspect

    try:
        parameters = inspect.signature(function).parameters.values()
    except (TypeError, ValueError):
        return []
    p = inspect.Parameter
    if not values.keys() <= {p.name for p in parameters}:
        return []
    # Without any input a series is missing too: the sum of nothing came back as 0, "check: passed".
    needed = (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY, *(() if values else (p.VAR_POSITIONAL,)))
    return [p.name for p in parameters if p.default is p.empty and p.kind in needed and p.name not in values]


def calculate(source: str, inputs: dict) -> dict:
    import copy
    import datetime
    import decimal
    import fractions
    import math
    import statistics
    import types

    printed = _Printed()
    sys.stdout = sys.stderr = printed  # type: ignore[assignment]
    # A module Python can find, since dataclasses looks a quoted or postponed annotation up there.
    sys.modules["calculation"] = module = types.ModuleType("calculation")
    space = module.__dict__
    # There without an import: half of the first tries failed on a check with math.isclose and no import.
    space.update(math=math, statistics=statistics, decimal=decimal, fractions=fractions, datetime=datetime)
    # And what is used of them by its own name: Decimal without an import ended a run in the first live test.
    space.update(Decimal=decimal.Decimal, ROUND_HALF_UP=decimal.ROUND_HALF_UP, Fraction=fractions.Fraction,
                 date=datetime.date, timedelta=datetime.timedelta, isclose=math.isclose)
    result = None
    # Given back first when the memory runs out: without it, telling so could itself find no room.
    spare = bytearray(8 * 1024 ** 2)
    try:
        exec(compile(source, "<calculation>", "exec", dont_inherit=True), space)  # noqa: S102
        function = space.get("calculate")
        if not callable(function):
            return {"error": {"type": "NoFunction", "message": "define a function named calculate that returns the result"}}
        # Told only that arguments are missing, the model sent the same call again, twice (2026-12-22).
        without = missing(function, inputs)
        if without:
            return {"error": {"type": "MissingInputs", "message": f"`inputs` has no value for {', '.join(without)}. Give every parameter of calculate() its value there, or define calculate() without it"}}
        # check() gets the values as they were given, also when calculate() empties a list it was passed.
        given = copy.deepcopy(inputs)
        result = call(function, (), inputs)
        if result is None:
            return {"error": {"type": "NoResult", "message": "calculate() returned nothing; end it with a return"}}
        answer: dict = {"result": plain(result)}
        if len(json.dumps(answer, ensure_ascii=False)) > RESULT_LIMIT:
            return {"error": {"type": "ResultTooLong", "message": f"the result is over {RESULT_LIMIT} characters; return totals or a selection"}}
        check = space.get("check")
        if callable(check):
            try:
                answer["check"] = outcome(call(check, (result,), given))
            except AssertionError as err:
                where = explain(err, source)
                answer["check"] = "failed: " + (str(err) or where.get("code", "assertion"))
            except MemoryError:
                raise
            except Exception as err:  # noqa: BLE001
                refuted = refuting(err, source)
                told = explain(err, source)
                where = f" in line {told['line']}: {told['code']}" if told.get("line") else ""
                # A slip in the check itself (a missing import, Decimal times float, a wrong signature) says
                # nothing about the result. Anything else can come from a wrong one: raised on purpose, the
                # logarithm of a negative number on the way back from it, text where a number belongs, or a
                # search for it that never came to `hit = month`, and `hit` has no value.
                says = str(err)
                slip = not refuted and (
                    isinstance(err, ImportError)
                    or isinstance(err, NameError) and says.endswith("is not defined")
                    or isinstance(err, TypeError) and ("check()" in says or "decimal.Decimal" in says and "float" in says))
                answer["check"] = f"{'did not run,' if slip else 'failed:'} {told['type']}: {told['message']}{where}"
        if printed.size:
            answer["printed"] = printed.text()
        return answer
    except BaseException as err:  # noqa: BLE001 - SystemExit and the like are the function's too
        spare = result = None  # noqa: F841 - the result may be what filled the memory
        told = explain(err, source)
        # With no memory left the interpreter at times loses its own MemoryError: "SystemError: error return
        # without exception set".
        if isinstance(err, (MemoryError, SystemError)):
            told.update(type="MemoryError", message="the calculation needs more memory than it gets")
        return {"error": told, **({"printed": printed.text()} if printed.size else {})}


def main() -> None:
    answer_fd, memory_bytes, cpu_seconds = (int(a) for a in sys.argv[1:4])
    try:
        lock(memory_bytes, cpu_seconds)
    except BaseException as err:  # noqa: BLE001
        os.write(answer_fd, json.dumps({"unlocked": f"{type(err).__name__}: {err}"}).encode())
        return
    request = json.loads(sys.stdin.buffer.read())
    sys.set_int_max_str_digits(int(sys.argv[4]))
    answer = json.dumps(calculate(request["code"], request["inputs"]), ensure_ascii=False).encode()
    while answer:
        answer = answer[os.write(answer_fd, answer):]


if __name__ == "__main__":
    main()
