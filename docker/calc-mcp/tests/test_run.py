"""What a calculation returns, and that it cannot get out of its process. Runs in the service's own image."""

import json
import os
import re
import textwrap
import time
from decimal import Decimal
from fractions import Fraction
from pathlib import Path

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
            assert abs(result["monthly_rate_eur"] - principal * rate_pct / 1200 - principal * repayment_pct / 1200) < 0.01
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
    assert told == {"result": 4, "check": "failed: tripled: assert result == a * 3, where result is 4 and a * 3 is 6"}
    told = calc("def calculate(a):\n    return a * 2\ndef check(result, a):\n    return result == a * 3", {"a": 2})
    assert told["check"].startswith("failed")


@pytest.mark.parametrize("line, says", [
    ("assert result > 1 and math.isclose(result, a * half, rel_tol=1e-6)", "assert math.isclose(result, a * half, rel_tol=1e-06), where result is 9 and a * half is 4.5"),
    ("assert abs(result - a * half) < 1e-6", "assert abs(result - a * half) < 1e-06, where result is 9 and a * half is 4.5"),
    ("assert abs(result) < 1e-6", "assert abs(result) < 1e-06, where abs(result) is 9"),
    ("assert (\n        result\n        == sum(half for _ in range(a))\n    )", "assert result == sum((half for _ in range(a))), where result is 9 and sum((half for _ in range(a))) is 4.5"),
    ("assert all(x > 9 for x in [a])", "assert all(x > 9 for x in [a])"),
    ("assert 0.1 + 0.2 == half - 0.2", "assert 0.1 + 0.2 == half - 0.2, where 0.1 + 0.2 is 0.30000000000000004 and half - 0.2 is 0.3"),
    ("assert result == print, 'no'", "no"),
    ("assert result == [0] * 200", "assert result == [0] * 200, where result is 9 and [0] * 200 is [" + "0, " * 33),
    ("raise AssertionError('never')", "never"),
])
def test_a_failed_check_shows_what_it_compared(line, says):
    """Told only the line, the model took 9 kW against 8.1 kW for a matter of tolerance, eight times (2026-12-24)."""
    told = calc(f"def calculate(a):\n    return a\ndef check(result, a):\n    half = 0.5\n    {line}", {"a": 9})
    assert told == {"result": 9, "check": f"failed: {says}"}


def test_an_assert_beside_check_shows_what_it_compared_too():
    source = "LINEdef calculate(a):\n    half = a / 2\n    assert half == a * 2, 'halves'\n    return half\ndef check(result, a):\n    assert result * 2 == a"
    for line, says in (("", "halves: assert half == a * 2, where half is 1.5 and a * 2 is 6"),
                       ("n = 5\nassert n == 2 * 3\n", "assert n == 2 * 3, where n is 5 and 2 * 3 is 6")):
        assert calc(source.replace("LINE", line), {"a": 3}) == {"error": {"type": "AssertionError", "message": says}}


def test_a_slow_check_that_fails_is_not_worked_out_twice():
    slow = "def way(a):\n    import time\n    time.sleep(6)\n    return a + 1\n"
    told = run(slow + "def calculate(a):\n    return a\ndef check(result, a):\n    assert isclose(result, way(a))", {"a": 9}, seconds=9)
    assert told == {"result": 9, "check": "failed: assert isclose(result, way(a))"}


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
    told = calc("def calculate(a):\n    return a * 2\ndef check(result, b):\n    return result == b * 2", {"a": 2})
    assert told["result"] == 4 and told["check"].startswith("did not run, TypeError: check() missing 1 required")


def test_a_check_may_name_only_the_values_it_needs():
    assert calc("def calculate(a, b):\n    return a * b\ndef check(result, b):\n    assert result / b == 2", {"a": 2, "b": 3})["check"] == "passed"
    assert calc("def calculate(a):\n    return a * 2\ndef check(result):\n    assert result == 4", {"a": 2})["check"] == "passed"


# --- what check() is about ------------------------------------------------------------------------

CAR = """
    def calculate(kwh_per_100km, ct_per_kwh, km):
        year_kwh = kwh_per_100km * km / 100
        return {"year_eur": year_kwh * ct_per_kwh / 100, "per_100km_eur": kwh_per_100km / 100 * ct_per_kwh / 100}

    def check(result, kwh_per_100km, ct_per_kwh, km):
        assert isclose(result["year_eur"] / (ct_per_kwh / 100) / km * 100, kwh_per_100km)
"""


def test_a_figure_that_check_says_nothing_about_is_left_out():
    """Live, 2026-12-24: the price of one kilometre came back as that of 100 km, "check: passed"."""
    given = {"kwh_per_100km": 17.8, "ct_per_kwh": 31, "km": 13400}
    assert calc(CAR, given) == {"result": {"year_eur": 739.412}, "check": "passed", "unchecked": ["per_100km_eur"]}
    asked = CAR + "        assert isclose(result['per_100km_eur'] * km / 100, result['year_eur'])\n"
    assert calc(asked, given)["check"].startswith("failed")
    right = calc(asked.replace("/ 100 * ct", "* ct"), given)
    assert right == {"result": {"year_eur": 739.412, "per_100km_eur": 5.518}, "check": "passed"}


def test_without_any_figure_checked_there_is_no_result():
    told = calc("def calculate(a):\n    return {'x': a * 2, 'y': [a * 3]}\ndef check(result, a):\n    assert result['x'] > 0", {"a": 2})
    assert told == {"check": "passed", "unchecked": ["x", "y"]}
    assert calc("def calculate(a):\n    return a * 2\ndef check(result, a):\n    return True", {"a": 2}) == {"check": "passed", "unchecked": ["the result"]}


@pytest.mark.parametrize("value", [
    "7", "7.5", "0", "0.0", "-3.25", "Decimal('7.50')", "Fraction(7, 3)", "date(2027, 5, 14)", "datetime.datetime(2027, 5, 14, 13, 45)",
    "datetime.time(13, 59)", "timedelta(hours=4, minutes=51)", "timedelta(0)", "complex(1, 2)", "'4 h 51 min'", "'2027-12-31'", "'671/1296'", "'~ 12,5 %'",
    "np.float64(2.5)", "np.int64(7)", "np.array([1.5, 2.5])", "np.array([[4, 9], [1, 5]])", "np.array(4.5)", "sympy.Rational(2, 3)", "sympy.sqrt(2)", "sympy.Float(2.5)",
    "u.Quantity(4.5, 'hour')", "u.Quantity(20, 'degC')", "(1.5, 2.5)", "{7, 8.5}", "frozenset({7.5})", "[1.5, 2.5]", "range(3, 9, 2)", "{'b': {'c': 7}}", "Pair(7.5, 8.5)", "2 ** 200", "10 ** 400", "1e308",
])
def test_every_kind_of_figure_is_asked_about(value):
    """Also beside a text, true and nothing among the given values: they are no number, and a date is none either."""
    needs = {"np.": "import numpy as np\n", "sympy.": "import sympy\n", "u.": "import pint\nu = pint.UnitRegistry()\n",
             "Pair": "from collections import namedtuple\nPair = namedtuple('Pair', 'a b')\n"}
    source = ("".join(line for name, line in needs.items() if value.startswith(name))
              + f"def calculate(a, text, b, c=None):\n    return {{'sum': a + 1.5, 'x': {value}}}\n"
              "def check(result, a):\n    assert result['sum'] - a == 1.5\n")
    given = {"a": 40, "text": "2026-12-24", "b": True}
    told = calc(source, given)
    assert told["result"] == {"sum": 41.5} and told["unchecked"][0].startswith("x"), told
    same = f"(result['x'] == {value}).all()" if value.startswith("np.array") else f"result['x'] == {value}"
    asked = calc(f"{source}    assert {same}", given)
    assert "x" in asked["result"] and "unchecked" not in asked, asked


@pytest.mark.parametrize("value, why", [
    ("a", "given"), ("b", "taken for a parameter that was not given"), ("text", "given as text"), ("'40 years'", "a label with a given number"),
    ("None", "nothing"), ("[k * __import__('sympy').oo for k in (1, -1)]", "without end"), ("True", "an answer, not a figure"), ("'annuity over 12 months'", "words"), ("a + 1.5", "the value of a figure that is checked"),
    ("[1, 2, 3, 4]", "the numbers of rows"), ("[{'n': k, 'given': 40} for k in __import__('numpy').arange(1, 3)]", "the numbers of rows, from numpy"), ("[{'year': 2027 + k, 'when': date(2027 + k, 1, 1), 'label': f'{k + 1}. year'} for k in range(3)]", "the names of rows"),
])
def test_what_is_no_figure_of_its_own_is_not_asked_about(value, why):
    source = (f"def calculate(a, text, b=77):\n    return {{'sum': a + 1.5, 'x': {value}}}\n"
              "def check(result, a):\n    assert result['sum'] - a == 1.5\n")
    told = calc(source, {"a": 40, "text": "2026-12-24"})
    assert "x" in told["result"] and "unchecked" not in told, why


def test_a_table_loses_the_column_nothing_checks():
    source = """
        def calculate(debt, rate_pct, payment, months):
            plan = []
            for month in range(1, months + 1):
                interest = debt * rate_pct / 1200
                debt += interest - payment
                plan.append(ROW)
            return {"plan": plan}

        def check(result, debt, rate_pct, payment, months):
            q = 1 + rate_pct / 1200
            for month, row in enumerate(result["plan"], 1):
                assert isclose(row[LAST], debt * q ** month - payment * (q ** month - 1) / (q - 1))
    """
    given = {"debt": 1000, "rate_pct": 6, "payment": 100, "months": 3}
    named = calc(source.replace("ROW", '{"month": month, "interest": interest, "debt": debt}').replace("LAST", '"debt"'), given)
    assert named["unchecked"] == ["plan[].interest"] and named["result"]["plan"][0] == {"month": 1, "debt": 905}
    # Without a name a value keeps its place in the row.
    plain = calc(source.replace("ROW", "(month, interest, debt)").replace("LAST", "2"), {**given, "months": 40})
    assert plain["unchecked"] == ["plan[][1]"] and plain["result"]["plan"][0] == [1, None, 905] and len(plain["result"]["plan"]) == 40


def test_a_long_series_is_asked_about_in_three_places():
    source = "def calculate(n):\n    return {'all': [k * 1.5 for k in range(n)], 'n2': n * 2}\ndef check(result, n):\n    assert result['n2'] == n + n\n    LINE"
    assert calc(source.replace("LINE", "assert result['all'][0] == 0"), {"n": 500}) == {"result": {"n2": 1000}, "check": "passed", "unchecked": ["all"]}
    assert len(calc(source.replace("LINE", "assert sum(result['all']) == 1.5 * n * (n - 1) / 2"), {"n": 500})["result"]["all"]) == 500


def test_a_short_series_is_tried_whole():
    """Four figures of their own, and check() forgets the second. No mistake outside it shows that."""
    source = """
        def calculate(v):
            return [sum(v), statistics.pstdev(v), statistics.mean(v), statistics.median(v)]
        def check(result, v):
            assert isclose(result[0], math.fsum(v)) and isclose(result[2] * len(v), result[0]) and result[3] * 2 == v[1] + v[2]
    """
    assert calc(source, {"v": [1.5, 2.5, 4, 9]}) == {"check": "passed", "unchecked": ["the result"]}


def test_two_results_that_follow_each_other_are_no_row_numbers():
    source = "def calculate(a):\n    return {'ages': [a + 1, a + 2], 'x': a * 2}\ndef check(result, a):\n    assert result['x'] == a + a"
    assert calc(source, {"a": 40})["unchecked"] == ["ages"]
    source = """
        def calculate(walls, m2_per_can):
            return [{"wall": name, "m2": width * height, "cans": math.ceil(width * height / m2_per_can)} for name, width, height in walls]
        def check(result, walls, m2_per_can):
            assert all(isclose(row["m2"] / width, height) for row, (_, width, height) in zip(result, walls))
    """
    assert calc(source, {"m2_per_can": 12.5, "walls": [["north", 8.2, 2.6], ["south", 10.4, 2.6]]})["unchecked"] == ["[].cans"]  # 2 and 3


LOAN = """
    def calculate(principal, rate_pct, repay_pct, years):
        payment = principal * (rate_pct + repay_pct) / 1200
        q = 1 + rate_pct / 1200
        return {"payment": payment, "rest": principal * q ** (12 * years) - payment * (q ** (12 * years) - 1) / (q - 1)}

    def check(result, principal, rate_pct, repay_pct, years):
        debt = principal
        for _ in range(12 * years):
            debt = debt * (1 + rate_pct / 1200) - result["payment"]
        assert isclose(debt, result["rest"])
"""


def test_figures_that_are_only_checked_against_each_other():
    """Paid back with any other payment the loan comes to the rest that belongs to it."""
    given = {"principal": 280000, "rate_pct": 3.6, "repay_pct": 2, "years": 10}
    told = calc(LOAN, given)
    assert told == {"check": "passed", "unchecked": ["payment", "rest"], "mistake": ["repay_pct * 10", "repay_pct"]}
    told = calc(LOAN + "        assert isclose(result['payment'] * 12 / principal, 0.056)\n", given)
    assert round(told["result"]["payment"], 2) == 1306.67 and "unchecked" not in told


def test_a_check_that_only_calculates_again_checks_nothing():
    source = "def calculate(a, b):\n    return {'x': a * b}\ndef check(result, a, b):\n    assert result == calculate(a, b)"
    assert calc(source, {"a": 7, "b": 6}) == {"check": "passed", "unchecked": ["x"], "mistake": ["a * 10", "a"]}


def test_a_given_value_that_is_wrong_wherever_it_is_used():
    """A price in ct taken for one in EUR in every line: the figures agree with each other."""
    source = """
        def calculate(kwh, price_ct):
            return {"eur": kwh * price_ct / 100, "eur_per_day": kwh * price_ct / 100 / 365}
        def check(result, kwh, price_ct):
            assert isclose(result["eur_per_day"] * 365, result["eur"]) and isclose(result["eur"] / kwh, 0.31, abs_tol=5)
    """
    told = calc(source, {"kwh": 2385.2, "price_ct": 31})
    assert told == {"check": "passed", "unchecked": ["eur", "eur_per_day"], "mistake": ["kwh * 10", "kwh"]}


@pytest.mark.parametrize("source, given, result", [
    ("""
        def calculate(total, ratio):
            part = total / sum(ratio)
            return {"part": part, "shares": [part * r for r in ratio]}
        def check(result, total, ratio):
            assert isclose(sum(result["shares"]), total)
            for share, r in zip(result["shares"], ratio):
                assert isclose(share / r, result["part"])
     """, {"total": 48000, "ratio": [5, 4, 3]}, {"part": 4000, "shares": [20000, 16000, 12000]}),
    ("""
        def calculate(costs_eur, areas_m2):
            per_m2 = costs_eur / sum(areas_m2)
            return {"eur_per_m2": per_m2, "flats": [{"m2": m2, "eur": m2 * per_m2} for m2 in areas_m2]}
        def check(result, costs_eur, areas_m2):
            assert isclose(sum(flat["eur"] for flat in result["flats"]), costs_eur)
            for flat, m2 in zip(result["flats"], areas_m2):
                assert isclose(flat["eur"] / m2, result["eur_per_m2"])
     """, {"costs_eur": 5500, "areas_m2": [50, 80, 120]},
     {"eur_per_m2": 22, "flats": [{"m2": 50, "eur": 1100}, {"m2": 80, "eur": 1760}, {"m2": 120, "eur": 2640}]}),
    ("""
        def calculate(items):
            rows = [{"item": name, "eur": eur * pieces} for name, eur, pieces in items]
            return {"total_eur": sum(row["eur"] for row in rows), "items": rows}
        def check(result, items):
            for row, (name, eur, pieces) in zip(result["items"], items):
                assert row["item"] == name and isclose(row["eur"] / pieces, eur)
            assert isclose(result["total_eur"], sum(row["eur"] for row in result["items"]))
     """, {"items": [["sand", 3.5, 4], ["gravel", 5.25, 2]]},
     {"total_eur": 24.5, "items": [{"item": "sand", "eur": 14}, {"item": "gravel", "eur": 10.5}]}),
    ("""
        def calculate(*hours):
            return {"hours": sum(hours), "percent": [100 * h / sum(hours) for h in hours]}
        def check(result, *hours):
            for percent, h in zip(result["percent"], hours):
                assert isclose(percent / 100 * result["hours"], h)
     """, {"hours": [2, 3, 6.5, 1]}, {"hours": 12.5, "percent": [16, 24, 52, 8]}),
], ids=["ratio", "floor areas", "invoice", "star arguments"])
def test_a_list_that_was_given_does_not_get_longer(source, given, result):
    """`ratio * 10` is a list of thirty. The check() here goes through the three that were given and meets no more, so the
    right program had no result: "check() also passes with a wrong value for part, shares"."""
    assert calc(source, given) == {"result": result, "check": "passed"}


def test_a_table_that_both_functions_look_up_in_does_not_get_other_numbers():
    """With another rate in the one function that calculate() and check() use, both agree on the wrong price."""
    source = """
        def rate_for(country, rates):
            return next(percent for name, percent in rates if name == country)
        def calculate(orders, rates):
            rows = [{"order": order, "gross_eur": net * (1 + rate_for(country, rates) / 100)} for order, country, net in orders]
            return {"orders": rows, "total_eur": sum(row["gross_eur"] for row in rows)}
        def check(result, orders, rates):
            for row, (order, country, net) in zip(result["orders"], orders):
                assert row["order"] == order and isclose(row["gross_eur"] / net, 1 + rate_for(country, rates) / 100)
            assert isclose(result["total_eur"], sum(row["gross_eur"] for row in result["orders"]))
    """
    told = calc(source, {"orders": [["A1", "DE", 100], ["A2", "AT", 250]], "rates": [["DE", 19], ["AT", 20]]})
    assert told == {"check": "passed", "result": {"orders": [{"order": "A1", "gross_eur": 119}, {"order": "A2", "gross_eur": 300}], "total_eur": 419}}


def test_a_list_by_default_does_not_get_longer_either():
    source = """
        def calculate(total, shares=(2, 3, 7)):
            unit = total / sum(shares)
            return {"unit": unit, "parts": [unit * share for share in shares]}
        def check(result, total, shares=(2, 3, 7)):
            assert isclose(sum(result["parts"]), total)
            for part, share in zip(result["parts"], shares):
                assert isclose(part / share, result["unit"])
    """
    assert calc(source, {"total": 1200}) == {"result": {"unit": 100, "parts": [200, 300, 700]}, "check": "passed"}


@pytest.mark.parametrize("source, given, unchecked, mistake", [
    ("""
        def calculate(amount_eur, ratio):
            return {"shares_eur": [amount_eur / len(ratio) for _ in ratio]}
        def check(result, amount_eur, ratio):
            assert isclose(sum(result["shares_eur"]), amount_eur)
     """, {"amount_eur": 1250, "ratio": [2, 3, 5]}, ["shares_eur"], ["ratio * 10", "ratio"]),
    ("""
        def calculate(costs_eur, flats):
            persons = sum(living for _, _, living in flats)
            return {"flats": [{"flat": name, "eur": costs_eur * living / persons} for name, area, living in flats]}
        def check(result, costs_eur, flats):
            assert [row["flat"] for row in result["flats"]] == [name for name, _, _ in flats]
            assert isclose(sum(row["eur"] for row in result["flats"]), costs_eur)
     """, {"costs_eur": 4860, "flats": [["ground floor", 92, 2], ["first floor", 78, 4], ["attic", 54, 1]]},
     ["flats[].eur"], ["first number in flats[][2] * 10", "flats"]),
    ("""
        def calculate(invoices, paid):
            unpaid = [{"no": no, "eur": eur} for no, eur in invoices[1:] if no not in paid]
            return {"open": unpaid, "sum_eur": sum(row["eur"] for row in unpaid)}
        def check(result, invoices, paid):
            assert not {row["no"] for row in result["open"]} & set(paid)
            assert isclose(sum(row["eur"] for row in result["open"]), result["sum_eur"])
     """, {"invoices": [["R-101", 250], ["R-102", 980], ["R-103", 75], ["R-104", 320]], "paid": ["R-103"]},
     ["sum_eur"], ["invoices * 10", "invoices"]),
], ids=["equal parts for a ratio", "heating by persons instead of by area", "the first invoice forgotten"])
def test_a_check_that_adds_up_the_result_reaches_no_share_and_no_total(source, given, unchecked, mistake):
    """All three are wrong, and came back as checked. The first check() does not read the list at all, the second one only
    the names in it, for which any persons will do, and the third one another list."""
    told = calc(source, given)
    assert told["unchecked"] == unchecked and told["mistake"] == mistake


OPEN_INVOICES = """
        def calculate(invoices, paid):
            unpaid = [{"no": no, "eur": eur} for no, eur in invoices[1:] if no not in paid]
            return {"open": unpaid, "sum_eur": sum(row["eur"] for row in unpaid)}
        def check(result, invoices, paid):
            given = dict(invoices)
            for row in result["open"]:
                assert row["no"] not in paid and given[row["no"]] == row["eur"]
            assert isclose(sum(row["eur"] for row in result["open"]), result["sum_eur"])
"""


@pytest.mark.parametrize("source, given, told", [
    (OPEN_INVOICES, {"invoices": [["R-101", 250], ["R-102", 980], ["R-103", 75], ["R-104", 320]], "paid": ["R-103"]},
     {"unchecked": ["sum_eur"], "mistake": ["invoices * 10", "invoices"]}),
    (OPEN_INVOICES, {"invoices": [["R-101", 250]], "paid": []}, {"unchecked": ["sum_eur"], "mistake": ["invoices * 10", "invoices"]}),
    ("""
        def calculate(shifts):
            days = [{"day": day, "hours": end - start - rest / 60} for day, start, end, rest in shifts if end - start >= 6]
            return {"days": days, "hours": sum(row["hours"] for row in days)}
        def check(result, shifts):
            given = {day: (end - start) * 60 - rest for day, start, end, rest in shifts}
            for row in result["days"]:
                assert isclose(row["hours"] * 60, given[row["day"]])
            assert isclose(sum(row["hours"] for row in result["days"]), result["hours"])
     """, {"shifts": [["Mon", 8, 16.5, 30], ["Tue", 9, 13, 0], ["Wed", 8, 17, 45]]},
     {"result": {"days": [{"day": "Mon", "hours": 8}, {"day": "Wed", "hours": 8.25}]},
      "unchecked": ["hours"], "mistake": ["shifts * 10", "shifts"]}),
], ids=["the first invoice forgotten", "the only invoice forgotten", "a short day forgotten"])
def test_a_check_that_looks_up_the_shown_rows_misses_the_one_that_is_not(source, given, told):
    """These read the given list, but only for the rows of the result. So the sum of the open invoices came back as
    checked with 1300 instead of 1550, the only one with 0, and the hours with 16.25 instead of 20.25."""
    assert calc(source, given) == {"check": "passed", **told}


@pytest.mark.parametrize("source, given, unchecked, mistake", [
    ("""
        def calculate(weights):
            return {"sum": sum(weights), "mean": statistics.fmean(weights)}
        def check(result, weights):
            assert isclose(result["mean"] * len(weights), result["sum"])
     """, {"weights": [3.5, 4, 7.25]}, ["sum", "mean"], ["numbers in weights, each * 10", "weights"]),
    ("""
        def calculate(legs):
            rows = [{"leg": name, "km": math.hypot(east, north)} for name, east, north in legs]
            return {"km": sum(row["km"] for row in rows), "legs": rows}
        def check(result, legs):
            assert isclose(result["km"], sum(row["km"] for row in result["legs"]))
     """, {"legs": [["out", 6, 8], ["back", 5, 12]]}, ["km", "legs[].km"], ["numbers in legs[][1], each * 10", "legs"]),
    ("""
        def calculate(days):
            km = [day["km"] for day in days]
            return {"km": sum(km), "km_per_day": statistics.fmean(km)}
        def check(result, days):
            assert isclose(result["km_per_day"] * len(days), result["km"])
     """, {"days": [{"day": 4, "km": 12.5}, {"day": 6, "km": 20}]}, ["km", "km_per_day"], ["numbers in days[].km, each * 10", "days"]),
], ids=["numbers", "rows", "rows with names"])
def test_a_list_ten_times_as_large_is_shown_as_it_was_tried(source, given, unchecked, mistake):
    assert calc(source, given) == {"check": "passed", "unchecked": unchecked, "mistake": mistake}


@pytest.mark.parametrize("value, nth, larger", [
    (7, 0, 70),
    ([5, 4.5, Decimal("1.2"), Fraction(1, 3)], 0, [50, 45, Decimal("12"), Fraction(10, 3)]),
    ((5, 4), 0, (50, 40)),
    ([["Mara", 2, True, None], ("Jonas", [3, 5]), {"eur": 4, "paid": False}], 0, [["Mara", 20, True, None], ("Jonas", [30, 50]), {"eur": 4, "paid": False}]),
    ([["Mara", 2, True, None], ("Jonas", [3, 5]), {"eur": 4, "paid": False}], 1, [["Mara", 2, True, None], ("Jonas", [3, 5]), {"eur": 40, "paid": False}]),
    ([{"trips": [[1, 120], [2, 85]]}, {"trips": [[3, 40]]}], 1, [{"trips": [[1, 1200], [2, 850]]}, {"trips": [[3, 400]]}]),
    ([[2024, 80], [2023, 99.5]], 0, [[20240, 80], [2023, 99.5]]),  # the result shows 2023
    ([[2024, 80], [2023, 99.5]], 2, [[2024, 800], [2023, 99.5]]),  # there is no third column
    ([[2024, 80], [2023, 99.5]], 3, [[2024, 80], [2023, 99.5]] * 10),
    ([list(range(1, 21)), list(range(1, 21))], 10, [[*range(1, 11), 110, *range(12, 21)]] * 2),
    ([list(range(1, 21)), list(range(1, 21))], 11, [list(range(1, 21))] * 20),  # tried in the end, however many columns
    ([["Jan", "120.50"], ["Feb", "7"]], 0, [["Jan", "1205.00"], ["Feb", "70"]]),
    (["08:15", "16:45"], 0, ["08:15", "16:45"] * 10),  # that is no number, nor are the next two
    ([True, None], 0, [True, None] * 10),
    ([2023], 0, [2023] * 10),
    ([], 0, []),
])
def test_ten_times_a_value(value, nth, larger):
    from calc_mcp.child import tenfold

    before = repr(value)
    assert tenfold(["values * 10", "values"], {2023}.__contains__, nth, value) == larger
    assert repr(value) == before  # the function that handed it on still has the right one


def test_a_list_without_a_number_gets_longer_where_that_makes_no_rows():
    """The hours of a week were left out for `days * 10`: that makes days nobody gave, which check() does not meet. The
    same list has another name in the function that makes the rows."""
    source = """
        def minutes(clock):
            hours, rest = clock.split(":")
            return int(hours) * 60 + int(rest)
        def table(shifts):
            return [{"day": day, "minutes": minutes(end) - minutes(start)} for day, start, end in shifts]
        def calculate(days):
            rows = table(days)
            return {"hours": sum(row["minutes"] for row in rows) / 60, "days": rows}
        def check(result, days):
            for row, (_, start, end) in zip(result["days"], days):
                start, end = (datetime.datetime.strptime(clock, "%H:%M") for clock in (start, end))
                assert start + timedelta(minutes=row["minutes"]) == end
            assert isclose(result["hours"] * 60, sum(row["minutes"] for row in result["days"]))
    """
    told = calc(source, {"days": [["Mon", "08:15", "16:45"], ["Tue", "07:30", "15:10"]]})
    assert told == {"check": "passed", "result": {
        "hours": 16.1666666666667, "days": [{"day": "Mon", "minutes": 510}, {"day": "Tue", "minutes": 460}]}}
    source = """
        def calculate(votes):
            yes, no = votes.count("yes"), votes.count("no")
            return {"yes": yes, "no": no, "yes_percent": 100 * yes / (yes + no)}
        def check(result, votes):
            assert isclose(result["yes_percent"] / 100 * (result["yes"] + result["no"]), result["yes"])
    """
    told = calc(source, {"votes": ["yes", "no", "yes", "yes", "no"]})
    assert told["unchecked"] == ["yes", "no"] and told["mistake"] == ["votes * 10", "votes"]
    # More rows because of a number are a mistake as before: this check() does not look at how many years there are.
    source = """
        def calculate(capital, years):
            rests = [capital * 1.02 ** year for year in range(1, years + 1)]
            return {"final": rests[-1], "rests": rests}
        def check(result, capital, years):
            for before, after in zip([capital, *result["rests"]], result["rests"]):
                assert isclose(after / before, 1.02)
            assert result["final"] == result["rests"][-1]
    """
    assert calc(source, {"capital": 5000, "years": 3})["unchecked"] == ["final"]


def test_a_number_in_a_list_may_make_the_rows():
    """Two plans to pay by instalments, and the last one of each is forgotten: 34 instead of 36. With ten times the months
    there are more rows too, but not because the list got longer, and the wrong number came back as checked."""
    source = """
        def calculate(plans):
            longest = max(months for _, months in plans)
            rows = [{"month": month, "due": sum(month < months for _, months in plans)} for month in range(1, longest + 1)]
            return {"rows": rows, "instalments": sum(row["due"] for row in rows)}
        def check(result, plans):
            assert sum(row["due"] for row in result["rows"]) == result["instalments"]
    """
    told = calc(source, {"plans": [["phone", 24], ["sofa", 12]]})
    assert told == {"check": "passed", "unchecked": ["instalments", "rows[].due"], "mistake": ["numbers in plans[][1], each * 10", "plans"]}


@pytest.mark.parametrize("label, amount", [
    ("month", float), ("f'{month}/2026'", float), ("datetime.date(2026, month, 1)", float), ("month", str),
], ids=["number", "text", "date", "amounts as text"])
def test_the_amounts_in_a_given_table_get_larger_without_the_months(label, amount):
    """Asked for the expenses of each month the program adds up all months until then. With ten times the month beside ten
    times the amount the rows were about other months, so nothing was asked, and 621.40 came back for 300.40."""
    source = f"""
        def calculate(expenses):
            rows = [{{"month": {label}, "eur": sum(float(eur) for other, eur in expenses if other <= month)}} for month, _ in expenses]
            return {{"rows": rows, "total_eur": sum(row["eur"] for row in rows)}}
        def check(result, expenses):
            assert isclose(sum(row["eur"] for row in result["rows"]), result["total_eur"])
    """
    told = calc(source, {"expenses": [[month, amount(eur)] for month, eur in ((1, 120.5), (2, 80), (3, 99.9))]})
    assert told == {"check": "passed", "unchecked": ["total_eur", "rows[].eur"], "mistake": ["numbers in expenses[][1], each * 10", "expenses"]}


@pytest.mark.parametrize("returns, asks", [
    ("[{'item': name, 'price': price, 'pieces': pieces, 'eur': price * pieces} for name, price, pieces in items]",
     "all(isclose(row['eur'] / row['pieces'], row['price']) for row in result)"),
    ("[[name, price, pieces, price * pieces] for name, price, pieces in items]", "all(isclose(eur / pieces, price) for _, price, pieces, eur in result)"),
    ("{name: {'price': float(price), 'pieces': pieces, 'eur': price * pieces} for name, price, pieces in items}",
     "all(isclose(one['eur'] / one['pieces'], one['price']) for one in result.values())"),
    ("{'prices': [price for _, price, _ in items], 'pieces': [n for *_, n in items], 'eur': [price * n for _, price, n in items]}",
     "all(isclose(eur / n, price) for price, n, eur in zip(result['prices'], result['pieces'], result['eur']))"),
], ids=["rows", "rows without names", "by name", "columns"])
def test_a_check_may_take_a_given_number_from_the_result(returns, asks):
    """With ten times the price in the row, and the amount beside it worked out with that price, a check() that divides the
    one by the other is right to pass. The program got no result for it."""
    source = f"def calculate(items):\n    return {returns}\ndef check(result, items):\n    assert {asks}"
    told = calc(source, {"items": [["sand", 3.5, 1], ["gravel", 5, 2], ["lime", 0.8, 3]]})
    assert told["check"] == "passed" and "unchecked" not in told, told


def test_how_many_numbers_a_list_has_is_asked_about_too():
    """Ten times as large they are as many as before. And 8 h of work are not on show because there is a day 8."""
    source = """
        def calculate(hours):
            return {"days": len(hours), "hours": sum(hours), "mean": sum(hours) / len(hours)}
        def check(result, hours):
            assert isclose(result["mean"] * result["days"], result["hours"])
    """
    hours = {"hours": [8, 7, 9, 8, 6, 8, 5, 7, 3, 4]}
    assert calc(source, hours) == {"check": "passed", "unchecked": ["days", "hours", "mean"], "mistake": ["hours * 10", "hours"]}
    source = """
        def calculate(hours):
            rows = [{"day": day, "until_then": 0.5 + sum(hours[:day])} for day in range(1, len(hours) + 1)]
            return {"days": rows, "hours": rows[-1]["until_then"]}
        def check(result, hours):
            assert result["days"][-1]["until_then"] == result["hours"]
    """
    assert calc(source, hours)["mistake"] == ["numbers in hours, each * 10", "hours"]


def test_a_function_both_use_is_part_of_the_calculation():
    source = """
        def year(eur, months):
            return eur * months
        def calculate(eur, months):
            return {"year_eur": year(eur, months)}
        def check(result, eur, months):
            assert result["year_eur"] == year(eur, months)
    """
    assert calc(source, {"eur": 49, "months": 12}) == {"check": "passed", "unchecked": ["year_eur"], "mistake": ["eur * 10", "eur"]}
    only_in_check = source.replace("return {\"year_eur\": year(eur, months)}", "return {\"year_eur\": eur * months}")
    assert calc(only_in_check, {"eur": 49, "months": 12}) == {"result": {"year_eur": 588}, "check": "passed"}


def test_a_table_built_beside_the_functions_is_part_of_it_too():
    source = """
        def factors(rate_pct, years):
            return [(1 + rate_pct / 100) ** y for y in range(years + 1)]
        FACTOR = factors(4, 10)
        def calculate(capital):
            return {"final": capital * FACTOR[-1], "gain": capital * (FACTOR[-1] - 1)}
        def check(result, capital):
            assert isclose(result["final"] - result["gain"], capital)
    """
    assert calc(source, {"capital": 5000}) == {"check": "passed", "unchecked": ["final", "gain"], "mistake": ["rate_pct * 10", "rate_pct"]}


def test_a_value_picked_out_of_a_series_is_a_figure():
    """`months[-2]` as the last month went out as a given value, and with it what was calculated from it."""
    source = """
        def calculate(months):
            last = months[-1]
            return {"last": last, "below_best_pct": 100 - 100 * last / max(months)}
        def check(result, months):
            assert isclose(max(months) * (1 - result["below_best_pct"] / 100), result["last"])
    """
    months = {"months": [48210.5, 51990, 60112.25, 58840, 49999.99]}
    assert calc(source, months) == {"check": "passed", "unchecked": ["last", "below_best_pct"], "mistake": ["months[-2]", "months[-1]"]}
    told = calc(source + "        assert result['last'] == months[len(months) - 1]", months)
    assert told["result"]["last"] == 49999.99 and "unchecked" not in told


def test_two_ways_inside_calculate_share_a_mistake_made_before_them():
    source = """
        def calculate(litres, kw, efficiency):
            power = kw * efficiency
            hours = litres * 4186 * 45 / 3.6e6 / power
            return {"hours": hours, "hours_too": litres * 4186 * 45 / (power * 1000) / 3600, "litres_per_hour": litres / hours}
        def check(result, litres, kw, efficiency):
            assert isclose(result["hours"], result["hours_too"]) and isclose(result["hours"] * result["litres_per_hour"], litres)
    """
    told = calc(source, {"litres": 750, "kw": 9, "efficiency": 0.9})
    assert told["unchecked"] == ["hours", "hours_too", "litres_per_hour"] and told["mistake"] == ["kw * 10", "kw"]


def test_a_figure_that_only_some_rows_have():
    """Left out of the rows it stands in. The others were taken for an answer somebody had tampered with."""
    source = """
        def calculate(a):
            plan = [{"month": k, "rest": a / k} for k in (1, 2, 3)]
            plan[-1]["repaid_pct"] = 66.5
            return {"plan": plan, "offers": [[a + 0.5, "x"], [a + 1.5, "y", a * 7]], "extra": [{"b": a / 8}, {"b": a / 16, "c": a + 9}]}
        def check(result, a):
            assert all(isclose(row["rest"] * row["month"], a) for row in result["plan"])
            assert [row[0] - a for row in result["offers"]] == [0.5, 1.5] and result["extra"][1]["c"] - a == 9
    """
    told = calc(source, {"a": 40})
    assert told["unchecked"] == ["plan[].repaid_pct", "offers[][2]", "extra[].b"]
    assert told["result"] == {"plan": [{"month": 1, "rest": 40}, {"month": 2, "rest": 20}, {"month": 3, "rest": 13.3333333333333}],
                              "offers": [[40.5, "x"], [41.5, "y", None]], "extra": [None, {"c": 49}]}


OFFERS = """
    def calculate(principal, offers, years):
        compared = []
        for name, rate_pct in offers:
            q = 1 + rate_pct / 1200
            payment = principal * (q - 1) / (1 - q ** (-12 * years))
            plan = [{"year": y, "rest": principal * q ** (12 * y) - payment * (q ** (12 * y) - 1) / (q - 1)} for y in range(1, years + 1)]
            compared.append({"offer": name, "payment": payment, "plan": plan})
        return {"offers": compared}

    def check(result, principal, offers, years):
        for (name, rate_pct), offer in zip(offers, result["offers"]):
            debt, rest = principal, {}
            for month in range(1, 12 * years + 1):
                debt += debt * rate_pct / 1200 - offer["payment"]
                rest[month / 12] = debt
            assert abs(debt) < 1e-6
            for row in offer["plan"]:
                assert isclose(row["rest"], rest[row["year"]], abs_tol=1e-6)
"""


def test_a_table_inside_a_table():
    """Two loans with a plan each: the years are the rows of the plans, and a plan of fewer years is no wrong one."""
    given = {"principal": 18000, "offers": [["A", 5.9], ["B", 6.4]], "years": 4}
    told = calc(OFFERS, given)
    assert "unchecked" not in told and [[row["year"] for row in offer["plan"]] for offer in told["result"]["offers"]] == [[1, 2, 3, 4]] * 2
    told = calc(OFFERS.replace("zip(offers,", "zip(offers[:1],"), given)
    assert told["unchecked"] == ["offers[].payment", "offers[1].plan[].rest"]
    a, b = told["result"]["offers"]
    assert a.keys() == {"offer", "plan"} and a["plan"][0].keys() == {"year", "rest"} and b == {"offer": "B", "plan": [{"year": y} for y in (1, 2, 3, 4)]}


def test_a_table_inside_a_row_moves_with_it():
    """The mistake is in what the offers are sorted by, and every figure is right in its own offer."""
    source = """
        def calculate(offers, months):
            rows = [{"offer": name, "plan": [{"month": m, "paid": once + monthly * m} for m in (1, 2, 12)]} for name, once, monthly in offers]
            total = {name: once + monthly * months for name, once, monthly in offers}
            return sorted(rows, key=lambda row: total[row["offer"]])
        def check(result, offers, months):
            for row in result:
                once, monthly = next(rest for name, *rest in offers if name == row["offer"])
                assert all(isclose((at["paid"] - once) / at["month"], monthly) for at in row["plan"])
    """
    assert "unchecked" not in calc(source, {"months": 6, "offers": [["A", 0, 45], ["B", 299, 10]]})


def test_the_parts_of_a_row_are_no_rows():
    """[name, [mean, largest], [both limits]]: what one part holds is no column with the others."""
    source = """
        def calculate(groups):
            return [(name, (statistics.mean(v), max(v) / 2), (min(v) - 1.5, max(v) + 1.5)) for name, v in groups]
        def check(result, groups):
            for (name, values), row in zip(groups, result):
                assert isclose(row[1][0] * len(values), math.fsum(values)) and row[1][1] * 2 == sorted(values)[-1]
    """
    told = calc(source, {"groups": [["A", [4.5, 5.25, 6]], ["B", [7.5, 6.5, 8.5]]]})
    assert told["unchecked"] == ["[][2][0]", "[][2][1]"] and told["result"] == [["A", [5.25, 3], None], ["B", [7.5, 4.25], None]]


def test_a_total_is_asked_about_before_its_rows():
    source = "def calculate(a):\n    rows = [{'day': k, 'eur': a * k * 1.5} for k in range(1, 31)]\n    return {'rows': rows, 'total': sum(row['eur'] for row in rows), 'x': a * 2}\ndef check(result, a):\n    assert result['x'] == a + a"
    assert calc(source, {"a": 5})["unchecked"] == ["total", "rows[].eur"]


def test_the_dates_of_a_schedule_are_its_result():
    source = """
        def calculate(start, every):
            return [{"nr": k + 1, "when": date.fromisoformat(start) + k * timedelta(days=every), "day": "Monday"} for k in range(4)]
        def check(result, start, every):
            assert len(result) == 4
    """
    given = {"start": "2027-01-04", "every": 14}
    assert calc(source, given) == {"check": "passed", "unchecked": ["[].when"]}
    told = calc(source + "        assert [(row['when'] - date.fromisoformat(start)).days for row in result] == [0, every, 2 * every, 3 * every]", given)
    assert told["result"][3] == {"nr": 4, "when": "2027-02-15", "day": "Monday"} and "unchecked" not in told


@pytest.mark.parametrize("rows, asks", [
    ("[{'after_years': n, 'eur': a * n} for n in (5, 10, 15, 25)]", "row['eur'] / row['after_years'] == a"),  # other cases, not mistakes
    ("[{'km': 5 * k, 'eur': a * 5 * k} for k in range(1, 5)]", "isclose(row['eur'] / row['km'], a)"),
    ("[{'loan': a, 'month': m, 'rest': a - m} for m in range(1, 40)]", "row['rest'] + row['month'] == a"),
    ("[{'persons': n, 'each': 930 / n} for n in range(2, 9, 2)]", "isclose(930 / row['each'], 2 * k + 2)"),  # what a row is about
    ("[{'persons': n, 'each': 930 / n} for n in (3, 7)]", "isclose(930 / row['each'], (3, 7)[k])"),
    ("[{'year': k, 'interest': a * k} for k in range(4)]", "k == 0 or row['interest'] / k == a"),  # nothing to check in year 0
    ("[{'month': f'{10 + k}/2026', 'rest': a - k} for k in range(1, 3)]", "row['rest'] + k + 1 == a"),
    ("[{'nr': k, 'season': f'{2023 + k}/{24 + k}', 'rest': a - k} for k in range(1, 3)]", "row['rest'] + k + 1 == a"),
    ("[{'month': f'{10 + k}.2026', 'rest': a - k} for k in range(1, 3)]", "row['rest'] + k + 1 == a"),
])
def test_a_table_keeps_what_a_row_is_about(rows, asks):
    source = f"def calculate(a):\n    return {rows}\ndef check(result, a):\n    for k, row in enumerate(result):\n        assert {asks}"
    told = calc(source, {"a": 70})
    assert told["check"] == "passed" and "unchecked" not in told, told


def test_a_figure_that_compares_the_rows_is_about_the_same_cases():
    source = """
        def calculate(capital, years):
            rows = [{"rate_pct": p, "final": capital * (1 + p / 100) ** years} for p in (2, 4, 6)]
            return {"rows": rows, "spread": rows[-1]["final"] - rows[0]["final"]}
        def check(result, capital, years):
            first, *_, last = result["rows"]
            for row in result["rows"]:
                assert isclose((row["final"] / capital) ** (1 / years), 1 + row["rate_pct"] / 100)
    """
    given = {"capital": 10000, "years": 10}
    assert calc(source, given)["unchecked"] == ["spread"]
    assert "unchecked" not in calc(source + "        assert isclose(first['final'] + result['spread'], last['final'])", given)


@pytest.mark.parametrize("rows", [
    "[[a * 2.5 * k, k] for k in range(1, 5)]",  # beside the numbers of the rows
    "[[a * 2.5 * k] for k in range(1, 5)]",  # with nothing beside it
    "[[a * 2.5 * k, f'offer {k}'] for k in range(1, 5)]",  # with no other figure beside it
    "[[x, 'net'] for x in (a * 2.5,)]",  # a single row
    "[[a - 100 * k, k, 100.5 * k] for k in range(1, 6)]",  # evenly spaced, beside the numbers of the rows and a figure
    "[[k * 12, a * 2.5] for k in (1,)]",  # worked out, and by chance a number of the program
])
def test_a_figure_in_the_first_column_is_one(rows):
    source = f"def calculate(a):\n    return {{'rows': {rows}, 'x': a + 0.5}}\ndef check(result, a):\n    assert result['x'] == a + 0.5"
    assert calc(source, {"a": 7})["unchecked"][0] == "rows[][0]"


def test_an_amount_written_as_text_is_a_figure_in_a_table_too():
    source = "def calculate(a):\n    return {'x': a * 2, 'plan': [{'month': k, 'rest': f'{a / k:.2f}'} for k in (1, 2, 3)]}\ndef check(result, a):\n    assert result['x'] == a + a"
    assert calc(source, {"a": 7})["unchecked"] == ["plan[].rest"]


def test_a_ranking_in_another_order_is_asked_about_where_a_row_kept_its_place():
    """With ten times the months B and C change places. A stays the dearest, with another total."""
    source = """
        OFFERS = [["A", 41, 45], ["B", 299, 30], ["C", 649, 18]]
        def calculate(months):
            rows = sorted(({"name": name, "eur": once + monthly * months} for name, once, monthly in OFFERS), key=lambda row: row["eur"])
            return {"rows": rows, "saving": rows[-1]["eur"] - rows[0]["eur"]}
        def check(result, months):
            eur = [row["eur"] for row in result["rows"]]
            assert eur == sorted(eur) and isclose(max(eur) - result["saving"], min(eur))
    """
    told = calc(source, {"months": 24})
    assert told["unchecked"] == ["rows[].eur"] and told["mistake"] == ["months * 10", "months"]


def test_a_month_written_as_text_is_another_one_when_it_changes():
    """10/2036 and 10/2126 are two dates, not two fractions four percent apart."""
    source = """
        def calculate(month, year, years):
            last = (year + years) * 12 + month - 1
            return {"months": years * 12, "paid_off": f"{last % 12 + 1:02d}/{last // 12}"}
        def check(result, month, year, years):
            m, y = map(int, result["paid_off"].split("/"))
            assert (y - year) * 12 + m - month == result["months"]
    """
    assert calc(source, {"month": 10, "year": 2026, "years": 10})["unchecked"] == ["months", "paid_off"]


def test_a_mistake_every_row_shares_is_still_one():
    """The rows are about the same offers, and the price in them is wrong with the cost."""
    source = """
        def calculate(kwh):
            return [{"offer": name, "cost": kwh * ct / 100, "ct": ct + 0.0} for name, ct in (("A", 31.5), ("B", 29.4))]
        def check(result, kwh):
            for row in result:
                assert isclose(row["cost"] / row["ct"] * 100, kwh)
    """
    told = calc(source, {"kwh": 3100})
    assert told == {"check": "passed", "unchecked": ["[].cost", "[].ct"], "mistake": ["315.0", "31.5"]}


@pytest.mark.parametrize("returns, asks", [
    ("{'share': 0.507297}", "abs(result['share'] - 0.5) < 0.015"),  # a simulation is right to one or two percent
    ("{'arrival': '17:12'}", "abs(int(result['arrival'][:2]) * 60 + int(result['arrival'][3:]) - 1032) <= 1"),
    ("{'end': datetime.datetime.strptime('13:35', '%H:%M') + timedelta(minutes=a)}", "result['end'].hour * 60 + result['end'].minute == 1106"),
    ("{'left': 3.1e-08}", "abs(result['left']) < 0.01"),  # of a loan at its end
    ("{'years': 17}", "abs(result['years'] - 17.6) < 1"),  # one year is six percent of it
    ("{'h': a // 60, 'min': a % 60}", "result['h'] * 60 + result['min'] == a"),
    ("dict(zip(('h', 'min'), divmod(a, 60)))", "result['h'] * 60 + result['min'] == a"),
    ("{'h': (h := a // 60), 'min': a - h * 60}", "result['h'] * 60 + result['min'] == a"),
    ("{'protein': 0.1 * 3 * 200 - 1e-14}", "True"),  # the 60 that were given
    ("{'price': 5.5, 'unit': '€/100 km'}", "result['price'] == 5.5"),
])
def test_a_check_need_not_be_closer_than_it_can(returns, asks):
    source = f"def calculate(a, need=60):\n    return {returns}\ndef check(result, a):\n    assert {asks}"
    told = calc(source, {"a": 291})
    assert told["check"] == "passed" and "unchecked" not in told, told


@pytest.mark.parametrize("shown", ["day", "day.isoformat()"])
def test_a_friday_has_as_many_working_days_before_it_as_the_saturday_after(shown):
    source = """
        def calculate(start, days):
            day = date.fromisoformat(start)
            while days:
                day += timedelta(days=1)
                days -= day.weekday() < 5
            return {"end": SHOWN}
        def check(result, start, days):
            first, last = date.fromisoformat(start), date.fromisoformat(str(result["end"]))
            assert sum((first + timedelta(days=k)).weekday() < 5 for k in range(1, (last - first).days + 1)) == days
    """
    assert calc(source.replace("SHOWN", shown), {"start": "2027-01-11", "days": 9}) == {"result": {"end": "2027-01-22"}, "check": "passed"}


def test_text_is_changed_by_more_than_its_rounding():
    """An arrival cut to the second is checked to the second, and 1/3 is the checked 0.333..."""
    source = """
        def calculate(km, kmh):
            at = datetime.datetime(2027, 1, 1, 13, 55) + timedelta(hours=km / kmh)
            return {"arrival": at.strftime("%H:%M:%S"), "share": km / 936, "as_text": str(Fraction(km, 936))}
        def check(result, km, kmh):
            at = datetime.datetime.strptime("2027-01-01 " + result["arrival"], "%Y-%m-%d %H:%M:%S")
            assert abs((at - datetime.datetime(2027, 1, 1, 13, 55)).total_seconds() / 3600 * kmh - km) <= kmh / 3600
            assert isclose(result["share"] * 936, km)
    """
    assert calc(source, {"km": 312, "kmh": 95}) == {"result": {"arrival": "17:12:03", "share": 0.333333333333333, "as_text": "1/3"}, "check": "passed"}


def test_a_mistake_that_changes_no_figure_says_nothing():
    """The accuracy of a search, the index of a list, a constant check() uses too."""
    source = """
        WATER = 4186
        def calculate(a, prices):
            x, step = a, 1.0
            while abs(step) > 1e-12:
                step = (x * x - a) / (2 * x)
                x -= step
            return {"root": x, "third": prices[2] + 0.5, "heat": a * WATER, "word": "3 " + "x"}
        def check(result, a, prices):
            assert isclose(result["root"] ** 2, a) and result["third"] - 0.5 == prices[-1] and result["heat"] / a == WATER
            assert result["word"][0] == "3"
    """
    told = calc(source, {"a": 7, "prices": [5, 6, 8]})
    assert "unchecked" not in told and round(told["result"]["root"], 6) == 2.645751, told


def test_a_table_that_a_mistake_makes_shorter_has_no_wrong_figure():
    source = "def calculate(n):\n    return {'rows': [k * 1.5 for k in range(3, n + 3)]}\ndef check(result, n):\n    assert all(isclose(row / 1.5, k) for k, row in enumerate(result['rows'], 3))"
    assert "unchecked" not in calc(source, {"n": 5})


def test_what_should_be_nothing_is_checked_by_a_tolerance():
    source = "def calculate(a):\n    x = math.sqrt(a)\n    return {'x': x, 'left': x * x - a}\ndef check(result, a):\n    assert isclose(result['x'] ** 2, a) and abs(result['left']) < 1e-9"
    told = calc(source, {"a": 2})
    assert 0 < told["result"]["left"] < 1e-15 and "unchecked" not in told


def test_a_limit_on_one_side_is_no_check():
    source = "def calculate(a):\n    return {'x': a * 2, 'y': a * 3}\ndef check(result, a):\n    assert result['x'] == a + a and result['y'] <= 6"
    assert calc(source, {"a": 2})["unchecked"] == ["y"]


def test_each_trial_starts_from_the_same_values():
    source = """
        def calculate(flows):
            return {"sum": sum(flows), "flows": [f * 2 for f in flows], "count": len(flows) + 10}
        def check(result, flows):
            assert result["sum"] == sum(flows) and result.pop("count") - 10 == len(flows)
            while flows:
                assert result["flows"].pop() == flows.pop() * 2
    """
    assert calc(source, {"flows": [1.5, 2.5, 4]}) == {"result": {"sum": 8, "flows": [3, 5, 8], "count": 13}, "check": "passed"}


def test_a_search_that_never_ends_with_another_value_has_noticed_it():
    source = """
        def calculate(debt, payment):
            return {"months": debt // payment, "rest": debt % payment}
        def check(result, debt, payment):
            while debt != result["rest"]:
                debt -= payment
            assert result["months"] == 5
    """
    start = time.monotonic()
    assert calc(source, {"debt": 53, "payment": 10}) == {"result": {"months": 5, "rest": 3}, "check": "passed"} and time.monotonic() - start < 3


def test_a_calculation_that_never_ends_with_a_mistake_in_it_is_no_pass():
    source = """
        def calculate(debt, payment):
            months = 0
            while debt > 0:
                debt, months = debt - payment, months + 1
            return {"months": months, "over": -debt}
        def check(result, debt, payment):
            assert result["months"] * payment == debt + result["over"] and 0 <= result["over"] < payment
    """
    start = time.monotonic()
    assert calc(source, {"debt": 57, "payment": 10}) == {"result": {"months": 6, "over": 3}, "check": "passed"} and time.monotonic() - start < 3


@pytest.mark.parametrize("line", ["time.sleep(0.9)", "try:\n        time.sleep(0.9)\n    except Exception:\n        pass"])
def test_a_slow_check_is_asked_as_long_as_there_is_time(line):
    source = f"import time\ndef calculate(a):\n    return {{k: a * k + 0.5 for k in range(2, 9)}}\ndef check(result, a):\n    {line}\n    assert result[2] == a + a + 0.5"
    start = time.monotonic()
    told = calc(source, {"a": 5})
    assert told["result"]["2"] == 10.5 and told["unchecked"] == ["3"] and told["cut"] and time.monotonic() - start < 6


def test_a_program_slow_to_set_up_is_asked_all_the_same():
    """The units of pint take 0.3 s, longer than one trial may, and every mistake counted as noticed."""
    source = """
        import time
        time.sleep(0.4)
        def calculate(km, minutes):
            return {"kmh": km / minutes * 60, "ms": km * 1000 / (minutes * 60)}
        def check(result, km, minutes):
            assert isclose(result["kmh"] / 3.6, result["ms"])
    """
    assert calc(source, {"km": 12, "minutes": 10}) == {"check": "passed", "unchecked": ["kmh", "ms"], "mistake": ["km * 10", "km"]}


def test_a_mistake_nothing_can_stop_leaves_what_was_found_before():
    """Thirty dice instead of three: a loop inside C, which hears no alarm. The person waited 20 s for a wrong figure."""
    source = """
        import itertools
        from collections import Counter
        def calculate(dice):
            ways = Counter(map(sum, itertools.product(range(1, 7), repeat=dice)))
            return {"ways": ways[10], "one_in": 80.5}
        def check(result, dice):
            assert result["ways"] == sum(a + b + c == 10 for a in range(1, 7) for b in range(1, 7) for c in range(1, 7))
    """
    start = time.monotonic()
    assert calc(source, {"dice": 3}) == {"result": {"ways": 27}, "check": "passed", "cut": True, "unchecked": ["one_in"]} and time.monotonic() - start < 8


def test_results_of_the_libraries():
    """Their parts have names, and each of them is a figure."""
    test = """
        from scipy import stats
        import numpy as np, sympy
        def calculate(a, b):
            return {"r": WHAT, "x": 2.5}
        def check(result, a, b):
            assert result["x"] == 2.5
    """
    given = {"a": [5.1, 4.9, 6.2, 5.8], "b": [6.8, 7.1, 6.5, 7.4]}
    correlation = calc(test.replace("WHAT", "stats.pearsonr(a, b)") + "        assert isclose(result['r'].statistic, np.corrcoef(a, b)[0][1])", given)
    assert set(correlation["result"]["r"]) == {"statistic"} and correlation["unchecked"] == ["r.pvalue"]
    for what, first in (("stats.linregress(a, b)", "r.slope"), ("np.linalg.eig(np.array([[2, 1.5], [1.5, 3]]))", "r.eigenvalues"),
                        ("stats.ttest_ind(a, b)", "r.statistic")):  # the last holds a module and cannot be copied
        told = calc(test.replace("WHAT", what), given)
        assert told["result"] == {"x": 2.5} and told["unchecked"][0] == first, told
    line = calc(test.replace("WHAT", "stats.linregress(a, b)") + "        assert result['r'].intercept_stderr > 0", given)
    assert line["unchecked"][0] == "r.slope", line  # it has more than its parts, and check() may use that
    # Its rows are matrices again, without end: nothing can be tried, and the result stands.
    told = calc(test.replace("WHAT", "np.matrix([[1.5, 2], [3, 4]])"), given)
    assert told == {"result": {"r": [[1.5, 2], [3, 4]], "x": 2.5}, "check": "passed", "cut": True}
    start = time.monotonic()
    told = calc(test.replace("WHAT", "sympy.solve(2 * sympy.Symbol('x') ** 3 - 4 * sympy.Symbol('x') ** 2 - 3 * sympy.Symbol('x') + 1)"), given)
    assert told["unchecked"] == ["r"] and time.monotonic() - start < 10


@pytest.mark.parametrize("line", ["os._exit(1)", "sys.exit(1)", "time.sleep(60)", "bytearray(10 ** 10)"])
def test_whatever_happens_in_a_trial_the_result_stands(line):
    source = f"import os, sys, time\ndef calculate(a):\n    return a * 2\ndef check(result, a):\n    if result != 4: {line}\n    assert result == 4"
    assert calc(source, {"a": 2}, seconds=2) == {"result": 4, "check": "passed", **({"cut": True} if "_exit" in line else {})}


@pytest.mark.parametrize("line", ["[1]", "{}", "{'cut': 0, 'noticed': 1, 'unnoticed': [[['y']]]}", "{'cut': 0, 'noticed': 1, 'unnoticed': 5}", "x", "{'result': 7}"])
def test_a_trial_written_by_the_function_itself_is_refused(line):
    source = "import os, sys\ndef calculate():\n    os.write(int(sys.argv[1]), LINES)\n    os._exit(0)"
    lines = '{"result": {"x": 5}, "check": "passed"}\n' + line.replace("'", '"') + "\n"
    assert calc(source.replace("LINES", repr(lines.encode())))["error"] == {"type": "Crashed", "message": "the calculation wrote over its own answer"}


def test_a_flood_of_names_in_it_costs_no_time():
    """The process has ended by then, and no clock runs: ten thousand names in a long table took minutes."""
    source = """
        import json, os, sys
        def calculate():
            told = {"result": [{"a": 1}] * 9000, "check": "passed"}, {"cut": 0, "noticed": 1, "mistake": None, "unnoticed": [[None, "b", k] for k in range(4000)]}
            text = "".join(json.dumps(line) + "\\n" for line in told).encode()
            while text:
                text = text[os.write(int(sys.argv[1]), text):]
            os._exit(0)
    """
    start = time.monotonic()
    assert len(calc(source)["result"]) == 9000 and time.monotonic() - start < 3


def test_a_program_may_say_that_it_has_no_check():
    """What the gateway works out a second time is compared with the answer there (calculation-recheck.ts)."""
    assert calc("def calculate():\n    return {'F1': 2 * 21}\n\ncheck = None") == {"result": {"F1": 42}, "check": "waived"}


def test_the_example_in_the_readme():
    text = Path(__file__).parents[1].joinpath("README.md").read_text(encoding="utf8")
    code, given, shown = re.search(r"```python\n(.*?)```\n\nwith `inputs` `(.*?)` answers\n\n```\nresult: (.*?)\ncheck: passed\n```", text, re.S).groups()
    assert run(code, json.loads(given)) == {"result": json.loads(shown), "check": "passed"}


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
            assert isclose(result["part"], 0.25) and result["day"] - timedelta(days=a) == date(2026, 12, 22)
            assert result["sum"] - a == Decimal("0.1") and result["mean"] * 2 - 2 == a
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
