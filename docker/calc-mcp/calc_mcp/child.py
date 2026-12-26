"""The process one calculation runs in. Started as a script (`python -I child.py`), never imported by it.

Order matters: limits and the system call filter are in place BEFORE the function is read from stdin.
The answer goes to a pipe of its own, so whatever the function prints cannot be taken for the result.
"""

import itertools
import json
import os
import sys

PRINT_LIMIT = 4_000
RESULT_LIMIT = 24_000
# How long the figures of a result are tried out on check() after it has passed (unnoticed).
TRIAL_SECONDS = 3.0
# A series is tried whole up to this length, a longer one by its first, middle and last element.
SERIES_TRIED = 12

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


def fields(value) -> tuple[str, ...]:  # noqa: ANN001
    """The names a namedtuple has for its parts, or a result of scipy.stats: ("statistic", "pvalue")."""
    return tuple(getattr(value, "_fields", ())) if isinstance(value, tuple) else ()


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
    if fields(value):
        return {name: plain(v, f"{path}.{name}") for name, v in zip(fields(value), value)}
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


def compared(err: AssertionError, source: str) -> str:
    """The comparison that was false, with its values: "assert isclose(a, b * c), where a is 9 and b * c is 8.1".
    Without them the model took a check() that compares two different things for one with too small a tolerance,
    and sent it eight times (2026-12-24). Empty when there is no such comparison."""
    import ast

    line, names, step = 0, {}, err.__traceback__
    while step is not None:
        if step.tb_frame.f_code.co_filename == "<calculation>":
            line, names = step.tb_lineno, {**step.tb_frame.f_globals, **step.tb_frame.f_locals}
        step = step.tb_next

    def value(node):  # noqa: ANN001, ANN202
        return eval(compile(ast.Expression(node), "<calculation>", "eval"), names)  # noqa: S307

    try:
        test = next(node.test for node in ast.walk(ast.parse(source))
                    if isinstance(node, ast.Assert) and node.lineno <= line <= node.end_lineno)
        while isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And):
            test = next(part for part in test.values if not value(part))
        match test:
            case ast.Call(func, [one, other, *_]) if ast.unparse(func).endswith("isclose"):
                sides = [one, other]
            case ast.Compare(ast.Call(ast.Name("abs"), [ast.BinOp(one, ast.Sub(), other)])):
                sides = [one, other]
            case _:
                sides = [test.left, *test.comparators]
        values = [value(side) for side in sides]
        shown = [json.dumps(plain(it), ensure_ascii=False) for it in values]
        if len(set(shown)) < len(shown):  # 0.9999999999999999 is not the 1 it is shown as, nor a date its text
            shown = [repr(it) for it in values]
        told = [f"{ast.unparse(side)} is {it[:100]}" for side, it in zip(sides, shown) if not isinstance(side, ast.Constant)]
        return f"{f'{str(err)[:1_000]}: ' if str(err) else ''}assert {ast.unparse(test)[:200]}, where {' and '.join(told)}"
    except Exception:  # noqa: BLE001 - no comparison, or one that cannot be made again
        return ""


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
    """The function with `values` by parameter name. A series given to `*values` is spread over it, and check(),
    which gets the result first, is spared the values it has no parameter for."""
    import inspect

    try:
        parameters = list(inspect.signature(function).parameters.values())[len(leading):]
    except (TypeError, ValueError):
        return function(*leading, **values)
    if leading and not any(p.kind is p.VAR_KEYWORD for p in parameters):
        values = {p.name: values[p.name] for p in parameters if p.name in values}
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


def defaults(function, values: dict) -> dict:  # noqa: ANN001
    """What calculate() takes for the parameters that were not given."""
    import inspect

    try:
        parameters = inspect.signature(function).parameters.values()
    except (TypeError, ValueError):
        return {}
    return {p.name: p.default for p in parameters if p.default is not p.empty and p.name not in values}


class _TimeUp(BaseException):
    """Raised by the timer. Not an Exception, which a check() may catch itself."""


def series(value):  # noqa: ANN001, ANN201
    """What has elements by number, in the order plain() shows them; None for anything else."""
    if isinstance(value, (set, frozenset)):
        return sorted(value, key=repr)
    if isinstance(value, (list, tuple, range)) or type(value).__module__ == "numpy" and getattr(value, "ndim", 0):
        return value
    return None


def values_in(value, path=(), name=()):  # noqa: ANN001, ANN201
    """Every single value of a result: the way to it, the same as plain() names it, and the value."""
    if isinstance(value, dict):
        parts = [(key, str(key), part) for key, part in value.items()]
    elif series(value) is None:
        yield path, name, value
        return
    else:
        parts = [(at, called, part) for at, (called, part) in enumerate(zip(fields(value) or range(len(series(value))), series(value)))]
    for step, called, part in parts:
        yield from values_in(part, (*path, step), (*name, called))


def put(value, path, new):  # noqa: ANN001, ANN201
    """`value` with `new` at `path`; changed in place where that is possible."""
    if not path:
        return new
    if isinstance(value, tuple):  # a namedtuple or a result of scipy.stats too, whose own constructors want something else
        other = tuple.__new__(type(value), put(list(value), path, new))
        if hasattr(value, "__dict__"):
            other.__dict__.update(value.__dict__)
        return other
    if isinstance(value, (range, set, frozenset)):
        parts = put(list(series(value)), path, new)
        return parts if isinstance(value, range) else type(value)(parts)
    value[path[0]] = put(value[path[0]], path[1:], new)
    return value


def changed(value, by):  # noqa: ANN001, ANN201
    """A figure ten percent larger (`by` 1) or smaller (-1), a date five days later or earlier; None for no figure.
    A smaller step would ask how close check() looks: a simulation agrees to two percent, a clock time to the minute."""
    import datetime
    import decimal
    import fractions
    import re

    module = type(value).__module__.split(".")[0]
    if value is None or type(value).__name__.startswith("bool"):
        return None
    if isinstance(value, str):
        # The first or the last number in "4 h 51 min", "2027-05-14", "671/1296". But not in "€/100 km".
        numbers = list(re.finditer(r"\d+", value))
        if len(value) > 40 or not re.match(r"[^\w/]*\d", value):
            return None
        at = numbers[-1 if by > 0 else 0]
        return value[:at.start()] + str(int(at[0]) + max(5, int(at[0]) // 10)).zfill(len(at[0])) + value[at.end():]
    if isinstance(value, datetime.date):  # by days and minutes: check() may look at the time only
        return value + by * datetime.timedelta(days=5, minutes=5)
    if isinstance(value, datetime.time):
        return value.replace(minute=(value.minute + 5 * by) % 60)
    if isinstance(value, datetime.timedelta):
        return value + by * (abs(value) / 10 or datetime.timedelta(seconds=1))
    if isinstance(value, int) or module == "numpy" and type(value).__name__.startswith(("int", "uint")):
        return int(value) + by * max(1, -(-abs(int(value)) // 10))
    if module == "pint" and hasattr(value, "magnitude"):
        return type(value)(changed(value.magnitude, by), value.units)
    if module == "sympy" and not (getattr(value, "is_number", False) and value.is_finite is not False):
        return None  # a symbol, or without end: ten percent more of that is the same
    if module in ("numpy", "sympy") or isinstance(value, (float, complex, decimal.Decimal, fractions.Fraction)):
        # What is left of a loan at its end is 3e-8: no check can tell ten percent of that from nothing.
        size = abs(value.evalf() if module == "sympy" else value)  # abs() of a root in radicals takes seconds
        return value + by * (size / 10 if size > 1e-6 else 1)
    return None


def differs(value, other) -> bool:  # noqa: ANN001
    """Whether a figure has clearly become another one."""
    import math

    try:
        return not math.isclose(float(value), float(other), rel_tol=5e-2, abs_tol=1e-6)
    except (TypeError, ValueError, OverflowError):
        return str(value) != str(other)


def tenfold(mistake: list, in_result, nth: int, value):  # noqa: ANN001, ANN201
    """The given value ten times as large. All that `* 10` does to a list is to make it longer, and a check() that goes
    through the given rows does not meet the new ones: for that the parts of a ratio were refused, and the total of an
    invoice. So the numbers in a list get ten times as large, but for those the result shows (`in_result`), and in a
    table one column at a time, the `nth` with any left: with ten times the month beside ten times the amount the rows
    would be about other months. After the last column the first number of each does so alone, since 20:30:50 are the
    shares of 2:3:5. After that, or without a number, the list does get longer, for what is counted in it.

    What was done stands in `mistake` afterwards, since only the running program shows what a parameter is given. A
    third entry in it says that a list got longer, and how long it was."""
    import copy
    import decimal
    import numbers
    import re

    def larger(part):  # noqa: ANN001, ANN202
        if isinstance(part, str):  # an amount may be given as "120.50"
            return str(decimal.Decimal(part) * 10) if re.fullmatch(r"[-+]?\d+(\.\d+)?", part) else None
        return part * 10 if isinstance(part, numbers.Number) and not isinstance(part, bool) else None

    if not isinstance(value, (list, tuple)):
        return value * 10
    columns: dict[tuple, list] = {}
    for path, _, part in values_in(value):
        if (new := larger(part)) is not None and not in_result(part):
            columns.setdefault(path[1::2], []).append((path, new))  # the way to it without the numbers of the rows
    alone = [(column, places[:1]) for column, places in columns.items() if len(places) > 1]
    ways = [*columns.items(), *alone][:SERIES_TRIED - 1]  # and one more, to get longer
    if nth >= len(ways):
        mistake[2:] = [len(value)]
        return value * 10
    column, places = ways[nth]
    value = copy.deepcopy(value)
    for path, new in places:
        value = put(value, path, new)
    name = mistake[1] + "".join(f"[][{step}]" if isinstance(step, int) else f"[].{step}" for step in column)
    mistake[0] = f"numbers in {name}, each * 10" if nth < len(columns) else f"first number in {name} * 10"
    return value


def mistaken(source: str, whole: bool, space: dict, in_result):  # noqa: ANN001, ANN201
    """The program with one mistake at a time outside check(): a given value ten times as large wherever it is used,
    as when ct are taken for EUR, then times for divided by, plus for minus, a number ten times as large, a single
    digit one larger. Not `whole`: only its functions. Before the program what the mistake makes of the expression, and
    the expression."""
    import ast
    import functools

    opposite = {ast.Mult: ast.Div, ast.Div: ast.Mult, ast.Add: ast.Sub, ast.Sub: ast.Add}
    program = ast.parse(source)
    functions = [node for node in program.body if isinstance(node, ast.FunctionDef) and node.name != "check"]
    if not whole:
        program.body = functions
    for function in functions:
        for name in [node.arg for node in ast.walk(function.args) if isinstance(node, ast.arg)]:
            function.body[:0] = ast.parse(f"{name} = __tenfold__({name})").body
            # More ways than these would take the time from the other mistakes. In another function a list only gets
            # longer: check() may look up the same rate there, and both would agree on the wrong one.
            for nth in range(SERIES_TRIED) if function.name == "calculate" else [SERIES_TRIED]:
                mistake = [f"{name} * 10", name]
                space["__tenfold__"] = functools.partial(tenfold, mistake, in_result, nth)
                yield mistake, compile(program, "<calculation>", "exec", dont_inherit=True)
                if mistake[0] == f"{name} * 10":  # no list, or one that got longer: there is no other way
                    break
            del function.body[0]
    for around in [node for function in functions for node in ast.walk(function) if not isinstance(node, ast.UnaryOp)]:
        # 0 h 291 min, which another divisor makes of 4 h 51 min, is no mistake.
        splits = (isinstance(around, ast.BinOp) and isinstance(around.op, (ast.FloorDiv, ast.Mod))
                  or isinstance(around, ast.Call) and ast.unparse(around.func) == "divmod")
        for node in ast.iter_child_nodes(around):
            node = node.operand if isinstance(node, ast.UnaryOp) else node  # `months[-2]` says more than `-2`
            if isinstance(node, ast.BinOp) and type(node.op) in opposite:
                shown, place, right, wrong = node, "op", node.op, opposite[type(node.op)]()
            elif isinstance(node, ast.Constant) and type(node.value) in (int, float) and not splits:
                small = isinstance(node.value, int) and node.value < 10
                shown = around if isinstance(around, (ast.BinOp, ast.Call, ast.Compare, ast.Subscript)) else node
                place, right, wrong = "value", node.value, node.value + 1 if small else node.value * 10
            else:
                continue
            was = ast.unparse(shown)
            setattr(node, place, wrong)
            yield (ast.unparse(shown), was), compile(program, "<calculation>", "exec", dont_inherit=True)
            setattr(node, place, right)


def unnoticed(source: str, space: dict, result, given: dict, took: float):  # noqa: ANN001, ANN201
    """The figures of `result` that could be wrong without check() noticing. They are made wrong in two ways, and
    check() is run again on what comes of it:

    - one figure alone, by ten percent. A program that got the price of one kilometre for that of 100 km came
      back with "check: passed", since its check() was about the yearly cost only (2026-12-24). In 332 recorded
      programs 28 of 100 figures were like that.
    - all that follow from one mistake in the calculation. A check() that takes the monthly payment from the result
      and pays the loan back with it agrees with any payment.

    Not asked about: what was given (a figure with the value of an input), what the rows of a table are about, a zero
    beside other values (the interest in year 0), a figure equal to one that is checked.

    Told after the first way and after the second. "cut" when there was no time to try everything: the rest counts
    as noticed.
    """
    import ast
    import copy
    import datetime
    import fractions
    import functools
    import math
    import re
    import signal
    import time

    def ring(*_) -> None:  # noqa: ANN002
        raise _TimeUp

    end = time.monotonic() + TRIAL_SECONDS
    signal.signal(signal.SIGALRM, ring)
    # A loop inside C does not hear that one. This one ends the process, and what was told by then stands.
    signal.signal(signal.SIGPROF, signal.SIG_DFL)
    signal.setitimer(signal.ITIMER_PROF, TRIAL_SECONDS + 1)

    def attempt(work):  # noqa: ANN001, ANN202
        """What `work` returns; None when it fails or, as a search for a wrong value may, never ends."""
        left = end - time.monotonic()
        if left <= 0:
            raise _TimeUp
        signal.setitimer(signal.ITIMER_REAL, min(left, max(0.25, 10 * took)))
        try:
            return work()
        except _TimeUp:
            if time.monotonic() >= end:
                raise
        except BaseException:  # noqa: BLE001 - whatever stopped it, it did not pass
            pass
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        return None

    def passes(make) -> bool:  # noqa: ANN001
        return attempt(lambda: outcome(call(space["check"], (make(),), copy.deepcopy(given)))) == "passed"

    def number(value) -> float:  # noqa: ANN001
        """To 12 digits, with which 59.99999999999999 is the 60 that was given. Not a number: nan."""
        if isinstance(value, bool):
            return math.nan
        try:
            return float(format(float(fractions.Fraction(value) if isinstance(value, str) else value), ".12g"))
        except (TypeError, ValueError, ArithmeticError):
            return math.nan

    # A list with a single value of its own is a row, [name, payment, rests], and no table.
    records = {name[:-1] for _, name, _ in values_in(result) if name and isinstance(name[-1], int)}

    @functools.cache
    def row(name: tuple) -> tuple | None:
        """The part of a name that leads to the row of a table, of the innermost one, or to the element of a series."""
        ends = [at for at, step in enumerate(name, 1) if isinstance(step, int)]
        return name[:([at for at in ends if at < len(name) and name[:at - 1] not in records] or ends)[-1]] if ends else None

    def column(name: tuple) -> tuple:
        """A table is asked about by column: `None` stands for each of its rows."""
        return (*row(name)[:-1], None, *name[len(row(name)):]) if row(name) else name

    # A table may repeat a given series. One value out of it was picked by calculate(): the last month, the best offer.
    known = [(name, value) for _, name, value in values_in({**defaults(space["calculate"], given), **given})]
    known = [[value for name, value in known if in_table or not row(name)] for in_table in (False, True)]
    known = [({number(value) for value in values} - {math.nan}, {str(value) for value in values}) for values in known]
    in_program = {number(node.value) for node in ast.walk(ast.parse(source)) if isinstance(node, ast.Constant)} - {math.nan}

    def is_figure(name, value) -> bool:  # noqa: ANN001
        try:
            if changed(value, 1) is None or changed(value, -1) is None:
                return False
        except (ArithmeticError, TypeError, ValueError):
            return False
        numbers, texts = known[row(name) is not None]
        parts = re.findall(r"\d+", value) if isinstance(value, str) else [value]
        return str(value) not in texts and not all(number(part) in numbers for part in parts)

    everything: dict[tuple, list] = {}
    for path, name, value in values_in(result):
        everything.setdefault(column(name), []).append((path, name, value))
    tables: dict[tuple, list] = {}  # and their columns
    for col in everything:
        if None in col[:-1]:
            tables.setdefault(col[:col.index(None)], []).append(col)

    def step(col: tuple) -> float:
        """From row to row, if it is the same everywhere."""
        values = [number(value) for _, _, value in everything[col]]
        steps = [b - a for a, b in zip(values, values[1:])]
        return steps[0] if steps and all(math.isclose(one, steps[0], rel_tol=1e-9) for one in steps) else 0

    figures, labels = {}, {}
    leading = {cols[0] for cols in tables.values()}
    counted = {col for col, places in everything.items() if None in col and step(col) == 1 and number(places[0][2]) % 1 == 0
               and len(places) > (1 if col in leading else 2)}  # the numbers of the rows; 2 and 3 cans are none
    for col, places in everything.items():
        asked = [place for place in places if col not in counted and is_figure(*place[1:])]
        asked = [place for place in asked if number(place[2]) != 0] or asked
        # Names, months and dates in the rows, "11/2026", say what they are about. Without anything else they are the result.
        name = None in col[:-1] and isinstance(places[0][2], (str, datetime.date)) and (
            any(col == cols[0] for cols in tables.values()) or not re.fullmatch(r"[-+]?\d+(\.\d+)?", str(places[0][2])))
        if asked:
            (labels if name else figures)[col] = asked
    for first, *others in tables.values():  # and in place of a number the first column does: after 5, 10, 15 years
        values = [number(value) for _, _, value in everything[first]]
        if first in figures and not figures.keys().isdisjoint(others) and counted.isdisjoint(others) and len(values) > 1 and (
                step(first) and len(values) > 2 or values == sorted(set(values)) and in_program.issuperset(values)):
            del figures[first]
    # A total is asked about before its rows, for which the time may run out.
    columns = dict(sorted((figures or labels).items(), key=lambda figure: None in figure[0]))

    # Of each table the first column that is not asked about and tells its rows apart.
    apart = {next((col for col in cols if col not in columns and len({str(value) for _, _, value in everything[col]}) == len(everything[col])), None)
             for cols in tables.values()}

    def cases(values: dict) -> dict:
        """What each row is about. After 10 years instead of 5 is another case, and no mistake in this one, nor in a
        figure beside the table, which may compare its rows."""
        return {row(name): str(value) for name, value in values.items() if column(name) in apart}

    before = cases({name: value for _, name, value in values_in(result)})
    # 1,200 km in the place of 120, with the litres for them beside it, is another case too: a check() that takes the km
    # from the row has missed no mistake. So a number in a given list stays as it is when the result shows it. That the
    # rows are numbered 1, 2, 3 does not show the 3 h that somebody worked.
    shown = {number(value) for col, places in everything.items() if col not in counted & apart for _, _, value in places} - {math.nan}
    lists = {name for name, value in {**defaults(space["calculate"], given), **given}.items() if isinstance(value, (list, tuple))}
    read = lists & {node.id for function in ast.walk(ast.parse(source)) if isinstance(function, ast.FunctionDef) and function.name == "check"
                    for node in ast.walk(function) if isinstance(node, ast.Name)}  # by check()
    rows = {len(places) for col, places in everything.items() if None in col}  # how many a table or a series shows
    missed: set[tuple] = set()
    mistakes: list[tuple[str, str]] = []

    def found(cut: bool) -> dict:
        checked = [number(places[0][2]) for col, places in columns.items() if col not in missed]
        names = [col for col, places in columns.items() if col in missed and not (
            len(places) == 1 and any(math.isclose(number(places[0][2]), other, rel_tol=1e-9) for other in checked))]
        return {"unnoticed": names, "noticed": len(columns) - len(names), "cut": cut,
                "mistake": min(mistakes, key=lambda mistake: len(mistake[0]), default=None)}

    cut = False
    try:
        for col, places in columns.items():
            tried = places if len(places) <= SERIES_TRIED else (places[0], places[len(places) // 2], places[-1])
            if any(passes(lambda: put(copy.deepcopy(result), path, changed(value, by))) for path, _, value in tried for by in (1, -1)):  # noqa: B023
                missed.add(col)
        yield found(cut=True)
        # What stands beside the functions may hold the figures too, a table that one of them built. But to set up the units
        # of pint anew takes longer than one trial may: then only the functions run again.
        start, right = time.monotonic(), compile(source, "<calculation>", "exec", dont_inherit=True)
        whole = attempt(lambda: exec(right, dict(space)) is None) and time.monotonic() - start < 0.05  # noqa: S102
        for mistake, program in mistaken(source, whole, space, lambda part: number(part) in shown):
            def again():  # noqa: ANN202
                # In the place of the right one: a check() that only calls calculate() again agrees with this too.
                exec(program, space)  # noqa: S102, B023
                other = call(space["calculate"], (), copy.deepcopy(given))
                values = {name: value for _, name, value in values_in(other)}
                # A list ten times as long makes rows nobody gave. They are another case too: a check() that goes
                # through the given ones does not meet them. One that only adds up the result does not look for any: it
                # passed three equal parts for a ratio of 2:3:5. In another function the list may have another name.
                # But a result that does not show as many rows as were given may lack one, and a check() that looks up
                # the shown ones does not notice: the sum of the open invoices passed without the first of them.
                looks = mistake[1] in read if mistake[1] in lists else read  # noqa: B023
                if rows.intersection(mistake[2:]) and looks and len(values) > sum(map(len, everything.values())):  # noqa: B023
                    return other, set()
                now = cases(values)
                same = all(now.get(one, about) == about for one, about in before.items())
                return other, {col for col, places in columns.items() if any(
                    name in values and differs(value, values[name]) and (row(name) or same)
                    and all(before.get(name[:at]) == now.get(name[:at]) for at in range(1, len(name)))
                    for _, name, value in places)}

            other, hit = attempt(again) or (None, set())
            if not hit <= missed and passes(lambda: other):  # noqa: B023
                missed |= hit
                mistakes.append(tuple(mistake[:2]))
    except _TimeUp:
        cut = True
    yield found(cut)


def calculate(source: str, inputs: dict) -> dict:
    """The answer; under "trial", after a check() that passed, what tells which figures it is about."""
    import copy
    import datetime
    import decimal
    import fractions
    import math
    import statistics
    import time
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
    result, began = None, time.monotonic()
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
        began = time.monotonic()
        result = call(function, (), inputs)
        if result is None:
            return {"error": {"type": "NoResult", "message": "calculate() returned nothing; end it with a return"}}
        answer: dict = {"result": plain(result)}
        if len(json.dumps(answer, ensure_ascii=False)) > RESULT_LIMIT:
            return {"error": {"type": "ResultTooLong", "message": f"the result is over {RESULT_LIMIT} characters; return totals or a selection"}}
        check = space.get("check")
        if callable(check):
            try:
                returned = copy.deepcopy(result)
            except Exception:  # noqa: BLE001 - a t-test of scipy holds a module, which cannot be copied
                returned = result
            try:
                answer["check"] = outcome(call(check, (result,), copy.deepcopy(given)))
            except AssertionError as err:
                # The two sides are worked out again for it, which may take as long as the check did.
                told = compared(err, source) if time.monotonic() - began < 5 else ""
                answer["check"] = "failed: " + (told or str(err) or explain(err, source).get("code", "assertion"))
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
            if answer["check"] == "passed":
                took = time.monotonic() - began
                answer["trial"] = lambda: unnoticed(source, space, returned, given, took)
        elif "check" in space and check is None:
            answer["check"] = "waived"
        if printed.size:
            answer["printed"] = printed.text()
        return answer
    except BaseException as err:  # noqa: BLE001 - SystemExit and the like are the function's too
        spare = result = None  # noqa: F841 - the result may be what filled the memory
        said = compared(err, source) if isinstance(err, AssertionError) and time.monotonic() - began < 5 else ""
        told = {"type": "AssertionError", "message": said} if said else explain(err, source)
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
        os.write(answer_fd, json.dumps({"unlocked": f"{type(err).__name__}: {err}"}).encode() + b"\n")
        return
    request = json.loads(sys.stdin.buffer.read())
    sys.set_int_max_str_digits(int(sys.argv[4]))
    answer = calculate(request["code"], request["inputs"])
    trial = answer.pop("trial", None)
    # In lines: the answer is there already, whatever happens to the process while its figures are tried.
    for part in itertools.chain([answer], trial() if trial else ()):
        line = json.dumps(part, ensure_ascii=False).encode() + b"\n"
        while line:
            line = line[os.write(answer_fd, line):]


if __name__ == "__main__":
    main()
