# calc-mcp

Runs a calculation written as a Python function and returns what it computes. A language model that
adds, converts or compounds in its head is usually right and sometimes confidently wrong; here it writes
the function and the interpreter does the arithmetic.

One tool, `run_calculation`:

```python
# code
def calculate(principal_eur, rate_percent, repayment_percent, years):
    i = rate_percent / 1200
    rate = principal_eur * (rate_percent + repayment_percent) / 1200
    q = (1 + i) ** (12 * years)
    return {"monthly_rate_eur": rate, "remaining_debt_eur": principal_eur * q - rate * (q - 1) / i}

def check(result, principal_eur, rate_percent, repayment_percent, years):
    first_repayment = result["monthly_rate_eur"] - principal_eur * rate_percent / 1200
    assert math.isclose(first_repayment * 1200 / principal_eur, repayment_percent)
    debt = principal_eur
    for _ in range(12 * years):
        debt -= result["monthly_rate_eur"] - debt * rate_percent / 1200
    assert math.isclose(debt, result["remaining_debt_eur"], rel_tol=1e-6)
```

with `inputs` `{"principal_eur": 280000, "rate_percent": 3.6, "repayment_percent": 2, "years": 10}` answers

```
result: {
 "monthly_rate_eur": 1306.66666666667,
 "remaining_debt_eur": 212713.329219003
}
check: passed
```

`calculate` takes the keys of `inputs` and rounds nothing: a rounded value fails its own check, and whoever
reads the result can round it. `check` takes the result and those of the inputs it names, and reaches every figure
another way. A comparison that fails in an `assert`, in `calculate` too, is an error that shows both its values, anything
else one that names the line.

Only a figure that `check` is about comes back. After `check` has passed, the service makes the figures wrong and runs it
again: each one alone, by ten percent up and down (a date by five days), and all that follow from one mistake in
`calculate` or a function it uses (a given value ten times as large wherever it is used, times for divided by, plus for
minus, a number ten times as large, a single digit one larger). A figure that could be wrong without `check` noticing is left out of the result and
only named:

```
result: {
 "cost_year_eur": 739.412
}
check: passed
left out: cost_per_100km_eur. check() also passes with a wrong value there, even when it is 10 % off. [...]
```

If no figure remains, there is no result. Nor is there one without a `check`, or with one that has a slip of its own (a
missing import, `Decimal` times float) or returns something other than yes or no.

A column of a table counts as one figure, and in a table inside a row as one of that row. Not asked about are values that
were given (one picked out of a given series is), what the rows of a table are about (their number, 5, 10 and 15 years,
names, dates beside other figures), a zero beside other values, a figure equal to a checked one, and what is no figure:
yes and no, symbols, infinity, text that does not begin with a number or has more than 40 characters.

This takes milliseconds. With a slow program it ends after 3 s, at the latest 4, and `check: passed (not every figure
could be tried on it)` says that the rest came back untried. What it cannot see is a `check` that repeats a mistake of
`calculate`. A program that is itself the second way, like those of the gateway's recheck (below), says so with
`check = None` and gets its result with `check: none was written`.

A parameter `*values` takes a list. A long whole number goes into `inputs` as text: JSON numbers are rounded on the way by
most clients, and one above 2^53 that arrives with more than 12 digits is refused rather than calculated with. `math`, `statistics`, `decimal`, `fractions` and `datetime`,
and `Decimal`, `Fraction`, `date`, `timedelta` and `isclose`, are there without an import;
dateutil, numpy, scipy, sympy and pint can be imported.

## What a function can and cannot do

The code is written by a model, so it is treated as hostile. Each call runs in a process of its own that
locks itself before it reads the code (`calc_mcp/child.py`):

- system calls: no sockets, no new process or thread, no program start, no file opened for writing, no signal
  to another process (also not through a pipe), no change to another process's limits or scheduling (seccomp);
- limits: 20 s, 768 MB, 20,000 characters of code, 200,000 characters of input, 24,000 of answer, whole
  numbers of 20,000 digits;
- nothing of the server: its environment, the token included, and its open files are not passed on, and
  other processes cannot be read. For that the Python program in the image can be run but not read, which
  keeps the kernel from showing one such process to another. A container with capabilities undoes it, so
  `--cap-drop ALL` is not optional.

At start, and before it accepts a request, the service checks that this lock holds, and exits when it does
not (another architecture or kernel, or a Python that can be read). Around it, `docker-compose.yml` gives the container a read-only file system, no
capabilities, 64 processes, 2.5 GB, and a network that only the gateway shares and that has no way out.

## StarlingAI

The gateway runs it as the `calc-mcp` service (`mcp.servers.calc` in `config/tooling/10-platform.jsonc`)
and needs the token `pnpm sai setup` or `sai start` generates (`SAI_CALC_MCP_TOKEN`). The `calculator` agent
holds the tool, and so do the specialists that write figures into their own results. An answer that
calculated without it is caught by `orchestration.calculationGuard`
(`packages/core/src/agent/calculation-guard.ts`); figures it adds beside a result are worked out here by one
short function (`calculation-recheck.ts`).

## Claude Code and Claude Desktop

```sh
docker build -t starlingai/calc-mcp:dev docker/calc-mcp
claude mcp add calc -- docker run -i --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges starlingai/calc-mcp:dev --stdio
```

| Variable | Meaning |
|---|---|
| `CALC_MCP_TOKEN` | the token every HTTP request must carry; without it the service does not start |
| `CALC_MCP_ALLOW_OPEN` | `1` starts it over HTTP without a token |
| `CALC_MCP_PARALLEL` | calculations at once (3) |

## Tests

They check the lock itself, so they run in the image, under the limits compose gives it:

```sh
printf 'FROM starlingai/calc-mcp:dev\nUSER root\nRUN pip install -q pytest\nUSER calc\nENTRYPOINT []\n' | docker build -t calc-mcp-test -
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 2560m \
  --network none --tmpfs /tmp -v "$PWD/docker/calc-mcp:/srv/calc-mcp:ro" calc-mcp-test python -m pytest -q
```
