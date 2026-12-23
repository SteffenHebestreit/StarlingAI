"""What a calculation returns, and that it cannot get out of its process. Runs in the service's own image."""

import os
import textwrap
import time

import pytest

from calc_mcp import run as runner
from calc_mcp.run import run, self_check


def calc(source, inputs=None, **kw):
    return run(textwrap.dedent(source), inputs, **kw)


def body(lines, inputs=None, **kw):
    """`lines` as the body of calculate()."""
    return calc("def calculate(**k):\n" + textwrap.indent(textwrap.dedent(lines), "    "), inputs, **kw)


# --- calculations ---------------------------------------------------------------------------------

def test_the_loan_the_model_got_wrong():
    told = calc("""
        def calculate(principal, rate_pct, repayment_pct, years):
            r = rate_pct / 100 / 12
            payment = principal * (rate_pct + repayment_pct) / 100 / 12
            n = years * 12
            rest = principal * (1 + r) ** n - payment * ((1 + r) ** n - 1) / r
            return {"monthly_rate_eur": round(payment, 2), "remaining_eur": round(rest, 2)}

        def check(result, principal, rate_pct, repayment_pct, years):
            debt, payment = principal, principal * (rate_pct + repayment_pct) / 100 / 12
            for _ in range(years * 12):
                debt = debt * (1 + rate_pct / 1200) - payment
            assert abs(debt - result["remaining_eur"]) < 0.01
    """, {"principal": 280000, "rate_pct": 3.6, "repayment_pct": 2, "years": 10})
    assert told == {"result": {"monthly_rate_eur": 1306.67, "remaining_eur": 212713.33}, "check": "passed"}


@pytest.mark.parametrize("lines, result", [
    ("return 0.1 + 0.2", 0.3),
    ("return 6 / 2", 3),
    ("return 2 ** 200", 2 ** 200),
    ("from decimal import Decimal as D\nreturn D('4870') * D('1.19')", "5795.30"),
    ("from fractions import Fraction as F\nreturn F(1, 3)", {"exact": "1/3", "decimal": 0.333333333333333}),
    ("import datetime as d\nreturn d.date(2028, 2, 28) + d.timedelta(days=1)", "2028-02-29"),
    ("import numpy as np\nreturn {'mean': np.mean([1, 2, 4]), 'all': np.array([1, 2])}", {"mean": 2.33333333333333, "all": [1, 2]}),
    ("import sympy as s\nx = s.symbols('x')\nreturn s.solve(x**2 - 2, x)",
     [{"exact": "-sqrt(2)", "decimal": -1.4142135623731}, {"exact": "sqrt(2)", "decimal": 1.4142135623731}]),
    ("from scipy.optimize import brentq\nreturn round(brentq(lambda x: x**3 - 8, 0, 5), 6)", 2),
    ("import pint\nu = pint.UnitRegistry()\nreturn (750 * u.kg * 4186 * u.J / u.kg / u.K * 43 * u.K / (9 * u.kW)).to('hour')",
     {"value": 4.16662037037037, "unit": "h"}),
    ("return {('a', 1): {3, 1, 2}}", {"('a', 1)": [1, 2, 3]}),
    ("from datetime import date\nfrom dateutil.relativedelta import relativedelta\n"
     "return relativedelta(date(2026, 12, 22), date(1987, 2, 6)).years", 39),
    ("from zoneinfo import ZoneInfo\nfrom datetime import datetime\n"
     "return datetime(2026, 7, 1, tzinfo=ZoneInfo('Europe/Berlin')).utcoffset().total_seconds() / 3600", 2),
    # scipy's solver would start a thread per core for these two.
    ("from scipy.optimize import linprog\nreturn linprog([1, 2], A_ub=[[-1, -1]], b_ub=[-4]).fun", 4),
    ("from scipy.optimize import milp, LinearConstraint\n"
     "return milp([-5, -4], constraints=LinearConstraint([[6, 4]], ub=[24]), integrality=[1, 1]).fun", -24),
])
def test_values_come_back_as_data(lines, result):
    told = body(lines)
    if isinstance(result, list) and isinstance(result[0], dict):
        assert [t["exact"] for t in told["result"]] == [r["exact"] for r in result]
        assert [t["decimal"] for t in told["result"]] == pytest.approx([r["decimal"] for r in result])
    else:
        assert told == {"result": result}


def test_a_failed_check_is_told():
    told = calc("def calculate(a):\n    return a * 2\ndef check(result, a):\n    assert result == a * 3, 'tripled'", {"a": 2})
    assert told == {"result": 4, "check": "failed: tripled"}
    told = calc("def calculate(a):\n    return a * 2\ndef check(result, a):\n    return result == a * 3", {"a": 2})
    assert told["check"].startswith("failed")


@pytest.mark.parametrize("ends_with, says", [
    ("np.isclose(result, {})", "bool"), ("abs(result - {}) < 0.01", "bool"), ("np.isclose([result, 1], [{}, 1])", "array"),
    ("sympy.Integer(int(result)) < {} + 1 and sympy.Integer(int(result)) > {} - 1", "sympy"),
])
def test_a_check_may_answer_in_numpy_or_sympy(ends_with, says):
    """np.False_ is not False: a check that disagreed was once reported as passed."""
    source = "import numpy as np, sympy\ndef calculate(a):\n    return np.float64(a) * 2\ndef check(result, a):\n    return " + ends_with
    assert run(source.replace("{}", "a * 2"), {"a": 2})["check"] == "passed", says
    assert run(source.replace("{}", "a * 3"), {"a": 2})["check"].startswith("failed"), says


@pytest.mark.parametrize("line, says", [
    ("raise ValueError(f'does not agree: {result}')", "failed: ValueError: does not agree: 4 in line 4"),
    ("raise TypeError('does not agree')", "failed: TypeError: does not agree"),
    # The way back from a wrong result often ends like this.
    ("math.log(result - 10)", "failed: ValueError"),
    ("1 / (result - 4)", "failed: ZeroDivisionError"),
    ("math.log((result - 10) ** 0.5)", "failed: TypeError: must be real number, not complex"),
])
def test_a_check_that_breaks_down_on_the_result_has_failed(line, says):
    told = calc(f"def calculate(a):\n    return a * 2\ndef check(result, a):\n    {line}\n    return True", {"a": 2})
    assert told["check"].startswith(says), told["check"]


def test_a_check_that_decides_nothing_is_not_a_pass():
    told = calc("def calculate(a):\n    return a * 2\ndef check(result, a):\n    return a * 3", {"a": 2})
    assert told["result"] == 4 and told["check"].startswith("undecided: check() returned 6")


@pytest.mark.parametrize("line, says", [
    ("assert float(result) == decimal.Decimal('2') * 1.0", "did not run, TypeError: unsupported operand"),
    ("assert result == b * 2", "did not run, NameError: name 'b' is not defined in line 4: assert result == b * 2"),
])
def test_a_check_that_breaks_down_does_not_take_the_result_with_it(line, says):
    """Live, 2026-12-22: a right loan was thrown away because check() multiplied a Decimal by a float."""
    told = calc(f"def calculate(a):\n    return a * 2\ndef check(result, a):\n    {line}", {"a": 2})
    assert told["result"] == 4 and told["check"].startswith(says)


def test_a_check_that_meets_text_where_a_number_belongs_has_failed():
    source = "def calculate(size, copies):\n    return size * copies\ndef check(result, size, copies):\n    assert result / copies == size"
    told = calc(source, {"size": "1234567890123456", "copies": 3})
    assert told["check"].startswith("failed: TypeError: unsupported operand")


def test_the_same_with_a_decimal_in_the_check():
    source = "def calculate(size, copies):\n    return size * copies\ndef check(result, size, copies):\n    assert decimal.Decimal(size) * copies - result == 0"
    told = calc(source, {"size": "1234567890123456", "copies": 3})
    assert told["check"].startswith("failed: TypeError: unsupported operand")


def test_a_check_that_searches_for_the_result_and_never_finds_it_has_failed():
    source = (
        "def calculate(principal, rate, payment):\n    return {}\n"
        "def check(result, principal, rate, payment):\n"
        "    balance = principal\n"
        "    for month in range(1, result + 1):\n"
        "        balance = balance * (1 + rate / 1200) - payment\n"
        "        if balance <= 0:\n            hit = month\n            break\n"
        "    assert hit == result"
    )
    inputs = {"principal": 10000, "rate": 6, "payment": 200}
    assert calc(source.format("int(principal / payment)"), inputs)["check"].startswith("failed: UnboundLocalError")
    assert calc(source.format("58"), inputs)["check"] == "passed"


@pytest.mark.parametrize("line", [
    'assert result == a * 3, f"{result} is not {remaining}"',
    'assert result == a * 3, f"off by {decimal.Decimal(result) - 1.5}"',
    'if result != a * 3:\n        raise ValueError(\n            remaining\n        )',
])
def test_a_slip_in_what_a_check_says_after_its_no_does_not_take_the_no_back(line):
    told = calc(f"def calculate(a):\n    return a * 2\ndef check(result, a):\n    {line}", {"a": 2})
    assert told["check"].startswith("failed: "), told["check"]


def test_a_slip_beside_such_a_message_is_one_all_the_same():
    source = 'def calculate(a):\n    return a * 2\ndef check(result, a):\n    assert decimal.Decimal(result) * 1.0 == 4, f"{result} is wrong"'
    assert calc(source, {"a": 2})["check"].startswith("did not run, TypeError")


def test_a_check_with_a_wrong_signature_says_nothing_about_the_result():
    told = calc("def calculate(a):\n    return a * 2\ndef check(result):\n    return True", {"a": 2})
    assert told["result"] == 4 and told["check"].startswith("did not run, TypeError: check() got")


def test_a_series_that_was_not_given_is_named():
    source = "def calculate(*values):\n    return sum(values)"
    assert calc(source, {})["error"]["message"].startswith("`inputs` has no value for values.")
    assert calc(source, {"values": []})["result"] == 0
    assert calc("def calculate():\n    return 7", {})["result"] == 7


def test_values_that_were_not_given_are_named():
    source = "def calculate(price, grams, share=2, *rest, unit):\n    return price"
    told = calc(source, {"price": 3})
    assert told["error"]["type"] == "MissingInputs" and told["error"]["message"].startswith("`inputs` has no value for grams, unit.")
    assert calc(source, {"price": 3, "grams": 1, "unit": "g"})["result"] == 3


def test_a_check_that_fills_the_memory_is_still_an_error():
    told = calc("def calculate(a):\n    return a\ndef check(result, a):\n    x = [0] * 10 ** 10", {"a": 2})
    assert told["error"]["type"] == "MemoryError"


@pytest.mark.parametrize("head, inputs, result", [
    ("*values", {"values": [1, 2, 4]}, 7),
    ("start, *values", {"start": 10, "values": [1, 2, 4]}, 17),
    ("*values, start", {"start": 10, "values": [1, 2, 4]}, 17),
    ("*values, start=3", {"values": [1, 2, 4]}, 10),
    ("start=5, *values", {"values": 4}, "TypeError"),
    ("start, *values", {"values": [1]}, "MissingInputs"),
    ("**values", {"values": 4, "start": 3}, 7),
])
def test_a_series_may_be_star_arguments(head, inputs, result):
    """Live, 2026-12-22: `def calculate(*values)` with the series under "values" is what the model wrote."""
    added = "sum(values.values())" if head == "**values" else "sum(values)" + (" + start" if "start" in head else "")
    told = calc(f"def calculate({head}):\n    return {added}\ndef check(result, {head}):\n    assert result == {added}", inputs)
    assert told == {"result": result, "check": "passed"} if not isinstance(result, str) else told["error"]["type"] == result


def test_the_check_gets_the_values_as_given():
    source = """
        def calculate(flows, rate):
            first = flows.pop(0)
            return first + sum(c / (1 + rate) ** (i + 1) for i, c in enumerate(flows))
        def check(result, flows, rate):
            assert abs(result - sum(c / (1 + rate) ** i for i, c in enumerate(flows))) < 0.01
    """
    assert calc(source, {"flows": [-100, 60, 60], "rate": 0.05})["check"] == "passed"


def test_the_standard_modules_need_no_import():
    source = """
        def calculate(a):
            day = datetime.date(2026, 12, 22) + datetime.timedelta(days=a)
            return {"day": day, "sum": decimal.Decimal("0.10") + a, "part": float(fractions.Fraction(1, 4)), "mean": statistics.mean([a, 2])}
        def check(result, a):
            assert math.isclose(result["part"], 0.25)
    """
    assert calc(source, {"a": 90}) == {"result": {"day": "2027-03-22", "sum": "90.10", "part": 0.25, "mean": 46}, "check": "passed"}
    names = "def calculate(a):\n    return [Decimal('0.1') + a, Fraction(1, 4) * a, date(2026, 12, 22) + timedelta(days=a), isclose(a, 2)]"
    assert calc(names, {"a": 2})["result"][0] == "2.1" and calc(names, {"a": 2})["result"][2:] == ["2026-12-24", True]
    # An import of its own goes before: here datetime is the class.
    assert calc("from datetime import datetime\ndef calculate():\n    return datetime(2026, 1, 2)", {})["result"] == "2026-01-02T00:00:00"


def test_a_long_whole_number():
    told = body("import math\nreturn math.factorial(2000)")
    assert len(str(told["result"])) == 5736
    assert "digits" in body("return 10 ** 30_000")["error"]["message"]


def test_digits_beyond_a_float_are_kept():
    assert body("import sympy\nreturn sympy.N(sympy.pi, 30)")["result"] == "3.14159265358979323846264338328"
    assert body("import sympy\nreturn sympy.Float(2.5)")["result"] == 2.5
    assert body("import sympy\nreturn sympy.Rational(10 ** 400, 3)")["result"]["decimal"].startswith("3.3333333333333")
    assert body("import sympy\nreturn sympy.Float(10.0) ** 400")["result"].endswith("e+400")
    assert body("import sympy\nreturn sympy.sqrt(2) * 10 ** 400")["result"]["decimal"].endswith("e+400")
    assert body("return fractions.Fraction(10 ** 400, 3)")["result"]["decimal"] == "3.33333333333333E+399"


@pytest.mark.parametrize("value, refused", [
    # as JSON.parse and JSON.stringify leave 12345678901234567890, 3214282912345698765432161182 and 2 ** 53 + 1
    (12345678901234567000, True), (3.2142829123456989e27, True), (9007199254740992, True), (-9007199254740992, True),
    ([1, {"a": 12345678901234567000}], True),
    # ...and 72345678901234503, 10000000000000001234: rounded, they end in zeros
    (72345678901234500, True), (10000000000000001000, True), (9.461e15, False), (4.35e17, False),
    (9007199254740991, False), (6.02214076e23, False), (1.989e30, False), (0.1234567890123456, False),
    (123456789012.34567, False), ("12345678901234567890", False), (True, False),
])
def test_a_whole_number_json_may_have_rounded_is_refused(value, refused):
    told = run("def calculate(a):\n    return 1", {"a": value})
    assert (told.get("error", {}).get("type") == "NumberTooLong") is refused, told
    if refused:
        assert "as text" in told["error"]["message"]


@pytest.mark.parametrize("lines, exact", [
    ("return 1.5 * 1024 ** 5", 1688849860263936),
    ("return math.pow(2, 50)", 1125899906842624),
    ("return sum(2.0 ** i for i in range(51))", 2251799813685247),
    ("return 0.1 + 0.2", 0.3),
    ("return 17.58 * 300000000000000", 5274000000000000), ("return 416.22 * 2e13", 8324400000000000),
    ("return math.pow(3, 33)", 5559060566555523), ("return math.pow(7, 18)", 1628413597910449),
])
def test_a_whole_result_in_a_float_keeps_every_digit(lines, exact):
    told = body(lines)["result"]
    assert (told, type(told)) == (exact, type(exact))


@pytest.mark.parametrize("lines, says", [
    ("return (sympy.Integer(250000) * sympy.Rational(207, 200) ** 12).evalf()", 377767.16433659),
    ("return round(sympy.Float('377767.16433659'), 2)", 377767.16),
    ("return sympy.Float('1.5e400', 5)", "1.5000e+400"),
])
def test_a_sympy_number_shows_the_digits_it_has(lines, says):
    """The noise behind them was reported as if it were computed: 377767.16015625."""
    assert body("import sympy\n" + lines)["result"] == says


@pytest.mark.parametrize("lines", [
    "return round(sympy.Float('585.98166'), 2) * 48",  # 28127.04, and it came back as 28127
    "return {'total': [sympy.sqrt(2).evalf(4)]}",
])
def test_a_sympy_number_calculated_from_a_rounded_one_is_refused(lines):
    told = body("import sympy\n" + lines)
    assert "evalf() without a number of digits" in told["error"]["message"], told


@pytest.mark.parametrize("lines, says", [
    ("decimal.Decimal('12.50') * decimal.Decimal('2.4')", "30.00"),  # was 30.000, thirty thousand to half the world
    ("decimal.Decimal('4870') * decimal.Decimal('0.190')", "925.30"),
    ("decimal.Decimal('1.23456')", "1.23456"), ("decimal.Decimal('7.5')", "7.5"), ("decimal.Decimal('1E+3')", "1000"),
])
def test_a_decimal_has_no_zeros_behind_the_cents(lines, says):
    assert body("return " + lines)["result"] == says


def test_a_long_whole_number_as_text():
    source = "def calculate(a, b):\n    return int(a) * int(b)"
    assert run(source, {"a": "12345678901234567890", "b": "98765432109876543210"})["result"] == 1219326311370217952237463801111263526900


@pytest.mark.parametrize("head, field", [("from __future__ import annotations\n", "float"), ("", "'float'"), ("", "float")])
def test_a_dataclass(head, field):
    source = head + f"from dataclasses import dataclass\n@dataclass\nclass Loan:\n    principal: {field}\ndef calculate(a):\n    return Loan(a).principal * 2"
    assert run(source, {"a": 3}) == {"result": 6}


@pytest.mark.parametrize("source, inputs, kind, says", [
    ("x = 1", {}, "NoFunction", "calculate"),
    ("def calculate():\n    1 + 1", {}, "NoResult", "return"),
    ("def calculate(a):\n    b = a\n    return b / 0", {"a": 1}, "ZeroDivisionError", "division"),
    ("def calculate(a):\n    return a", {"b": 1}, "TypeError", "unexpected keyword"),
    ("def calculate(:\n    return 1", {}, "SyntaxError", ""),
    ("def calculate():\n    return float('nan')", {}, "ValueError", "not a number"),
    ("def calculate():\n    return object()", {}, "TypeError", "return numbers"),
    ("def calculate():\n    return 'x' * 100000", {}, "ResultTooLong", "characters"),
    ("def calculate():\n    raise SystemExit(3)", {}, "SystemExit", "3"),
])
def test_errors_say_what_to_change(source, inputs, kind, says):
    err = run(source, inputs)["error"]
    assert err["type"] == kind and says in err["message"]


def test_an_error_names_its_line():
    err = run("def calculate(a):\n    b = a\n    return b / 0", {"a": 1})["error"]
    assert (err["line"], err["code"]) == (3, "return b / 0")


def test_prints_come_back_cut():
    told = body("print('step 1', 5)\nprint('y' * 10000)\nreturn 1")
    assert told["result"] == 1 and told["printed"].startswith("step 1 5\nyyy") and "more characters printed" in told["printed"]


def test_too_much_code_or_input():
    assert run("#" * 30_000)["error"]["type"] == "CodeTooLong"
    assert run("def calculate(a):\n    return 1", {"a": "x" * 300_000})["error"]["type"] == "InputsTooLong"


# --- limits ---------------------------------------------------------------------------------------

def test_an_endless_loop_is_stopped():
    start = time.monotonic()
    err = body("while True: pass", seconds=2)["error"]
    assert err["type"] == "TooSlow" and time.monotonic() - start < 5


def test_sleeping_does_not_escape_the_clock():
    assert body("import time\ntime.sleep(60)", seconds=1)["error"]["type"] == "TooSlow"


def test_closing_the_answer_and_sleeping_does_not_either():
    """Three of these held every slot of the service until someone restarted it."""
    start = time.monotonic()
    err = body("import os, sys, time\nos.close(int(sys.argv[1]))\ntime.sleep(60)", seconds=2)["error"]
    assert err["type"] == "TooSlow" and time.monotonic() - start < 10


def test_memory_is_bounded():
    assert body("return len(bytearray(4 * 1024 ** 3))")["error"]["type"] == "MemoryError"
    assert body("x = []\nwhile True: x.append(bytearray(10 ** 7))")["error"]["type"] == "MemoryError"


def test_a_table_that_fills_the_memory_is_told_as_that():
    """Many small objects leave no room to answer in: it once read "ended without an answer (status 1)"."""
    for lines in ("x = []\nwhile True:\n    x.append([float(len(x))] * 50)",
                  "t = [[0] * 10001 for _ in range(3001)]\nfor i in range(3001):\n"
                  "    for j in range(10001): t[i][j] = i * j + 1000\nreturn t[-1][-1]"):
        err = body(lines)["error"]
        assert err["type"] == "MemoryError" and "more memory" in err["message"], err


def test_dying_and_writing_over_the_answer():
    assert body("import os\nos._exit(0)")["error"]["type"] == "Crashed"
    flood = "import os, sys\nfd = int(sys.argv[1])\nwhile True: os.write(fd, b'1' * 65536)"
    assert body(flood, seconds=5)["error"]["type"] in ("Crashed", "TooSlow")
    assert body("import os, sys\nos.write(int(sys.argv[1]), b'[1]')\nos._exit(0)")["error"]["type"] == "Crashed"


# --- isolation ------------------------------------------------------------------------------------

def test_the_probe_passes():
    assert self_check() is None


SYSCALL = """
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
def call(*a):
    ctypes.set_errno(0)
    return [libc.syscall(*a) , ctypes.get_errno()]
"""


@pytest.mark.parametrize("lines", [
    "import socket\nsocket.socket()",
    "import socket\nsocket.create_connection(('127.0.0.1', 8097), 1)",
    "import urllib.request\nurllib.request.urlopen('http://127.0.0.1:8097/health', timeout=1)",
    "import os\nos.fork()",
    "import os\nos.posix_spawn('/bin/true', ['true'], {})",
    "import subprocess\nsubprocess.run(['true'])",
    "import os\nos.execv('/bin/true', ['true'])",
    "import threading\nthreading.Thread(target=print).start()",
    "import multiprocessing as m\nm.Pool(1)",
    "open('/dev/shm/x', 'w')",
    "open('/dev/shm/x', 'a')",
    "import os\nos.mkdir('/dev/shm/d')",
    "import os\nos.kill(os.getppid(), 9)",
    "import os\nos.kill(1, 15)",
    "import ctypes, os\nif ctypes.CDLL(None).sigqueue(os.getppid(), 0, None): raise PermissionError",
    "import os, resource as r\nr.prlimit(os.getppid(), r.RLIMIT_NOFILE, (3, 3))",
    "import os, resource as r\nr.prlimit(os.getppid(), r.RLIMIT_NOFILE)",
    "import os\nos.sched_setaffinity(os.getppid(), {0})",
    "import os\nos.setpriority(os.PRIO_PROCESS, os.getppid(), 19)",
    "import fcntl, os\nfcntl.fcntl(os.pipe()[0], fcntl.F_SETOWN, os.getppid())",
    "import fcntl, os\nfcntl.fcntl(os.pipe()[0], 10, 9)",
    "import resource as r\nr.setrlimit(r.RLIMIT_AS, (r.RLIM_INFINITY, r.RLIM_INFINITY))",
    "import os\nos.setuid(0)",
])
def test_ways_out_are_refused(lines):
    told = body(lines + "\nreturn 'out'")
    assert "error" in told, told
    assert told["error"]["type"] in ("PermissionError", "URLError", "OSError", "RuntimeError", "ValueError", "ImportError"), told


@pytest.mark.parametrize("numbers", ["41, 2, 1, 0", "57", "56, 0, 0, 0, 0, 0", "435, 0, 0", "59, 0, 0, 0", "62, 1, 9",
                                     "101, 16, 1, 0, 0", "157, 4, 1, 0, 0, 0", "29, 0, 4096, 950", "425, 8, 0", "434, 1, 0"])
def test_raw_system_calls_are_refused(numbers):
    """x86-64 numbers: socket fork clone clone3 execve kill ptrace prctl shmget io_uring_setup pidfd_open."""
    if os.uname().machine != "x86_64":
        pytest.skip("numbers of x86-64")
    assert body(SYSCALL + f"\nreturn call({numbers})")["result"] == [-1, 1]


@pytest.mark.parametrize("command", [8, 15, 10])
@pytest.mark.parametrize("high", [0, 1 << 32, 1 << 63])
def test_no_signal_through_a_pipe(command, high):
    """F_SETOWN, F_SETOWN_EX, F_SETSIG, also with a high bit the kernel does not read."""
    if os.uname().machine != "x86_64":
        pytest.skip("numbers of x86-64")
    lines = SYSCALL + f"\nimport os\nreturn call(72, os.pipe()[0], ctypes.c_ulong({command} | {high}), ctypes.c_ulong(0))"
    assert body(lines)["result"] == [-1, 1]


@pytest.mark.parametrize("what", ["environ", "mem", "maps", "fd/0", "cwd"])
def test_the_server_cannot_be_read(what):
    """main() makes the server undumpable; the test process does the same to itself here."""
    from calc_mcp.server import _hide_from_calculations

    _hide_from_calculations()
    err = body(f"import os\nreturn open(f'/proc/{{os.getppid()}}/{what}', 'rb').read(10).hex()")["error"]
    assert err["type"] == "PermissionError", err


def test_a_process_that_only_starts_cannot_be_read():
    """The health check holds the token, and a calculation gets its request before it has locked itself.
    Neither could be read, because the user may run this Python but not read it."""
    from subprocess import PIPE, Popen
    import sys

    with Popen([sys.executable, "-c", "input()"], stdin=PIPE, env={"CALC_MCP_TOKEN": "hidden-value"}) as other:
        try:
            for what in ("environ", "fd/0", "mem"):
                err = body(f"return open('/proc/{other.pid}/{what}', 'rb').read(10).hex()")["error"]
                assert err["type"] == "PermissionError", (what, err)
        finally:
            other.communicate(b"\n")


def test_not_started_where_python_can_be_read(monkeypatch):
    monkeypatch.setattr(runner.sys, "executable", "/etc/passwd")
    assert "readable" in (self_check() or "")


def test_calculations_side_by_side_cannot_read_each_other():
    """The request waits in the pipe of a process that has not locked itself yet."""
    from concurrent.futures import ThreadPoolExecutor

    spy = """
import os, time
def calculate():
    looked, found, end = 0, 0, time.monotonic() + 4
    while time.monotonic() < end:
        for pid in os.listdir('/proc'):
            if pid.isdigit() and int(pid) != os.getpid():
                looked += 1
                try:
                    fd = os.open(f'/proc/{pid}/fd/0', os.O_RDONLY | os.O_NONBLOCK)
                    found += b'private-value' in os.read(fd, 500)
                except OSError:
                    pass
                else:
                    os.close(fd)
    return {'looked': looked > 100, 'found': found}
"""
    with ThreadPoolExecutor(3) as pool:
        spying = pool.submit(run, spy)
        for _ in range(8):
            assert run("def calculate(a):\n    return a", {"a": "private-value"}) == {"result": "private-value"}
        assert spying.result() == {"result": {"looked": True, "found": 0}}


def test_the_environment_is_empty_of_secrets(monkeypatch):
    monkeypatch.setenv("CALC_MCP_TOKEN", "hidden-value")
    assert "hidden-value" not in str(body("import os\nreturn dict(os.environ)"))


def test_nothing_is_kept_between_calculations():
    body("import builtins, math\nmath.pi = 3\nbuiltins.kept = 1\nreturn 1")
    told = body("import builtins, math\nreturn [round(math.pi, 2), hasattr(builtins, 'kept')]")
    assert told["result"] == [3.14, False]


def test_not_run_when_it_cannot_be_locked(monkeypatch):
    monkeypatch.setattr(runner, "MEMORY_BYTES", 2 ** 70)
    with pytest.raises(runner.NotIsolated):
        body("return 1")
    assert "not isolated" in (self_check() or "")
