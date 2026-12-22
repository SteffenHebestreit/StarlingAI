# Calculations as an MCP server (docker/calc-mcp): runs a Python function the caller has written, each in a
# process of its own that has no network, no files and no child processes. Nothing here needs the network at
# run time.
#
#   HTTP for the gateway:   docker run -e CALC_MCP_TOKEN=... starlingai/calc-mcp:dev   (port 8097, /mcp, /health)
#   stdio for Claude:       docker run -i --rm --network none starlingai/calc-mcp:dev --stdio

FROM python:3.12-slim-trixie
# libseccomp2 is in the base image; named here because the service does not start without it.
RUN apt-get update && apt-get install -y --no-install-recommends libseccomp2 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --no-create-home --uid 10002 calc
WORKDIR /srv/calc-mcp
COPY requirements.txt ./
# Compiled ahead: the file system is read-only at run time and every calculation starts a new Python.
RUN pip install --no-cache-dir -r requirements.txt && pip check
# scipy's solver for linear programs starts a thread for every other core, whatever the environment says,
# and a calculation may start none. Its own option is the way to one thread; scipy passes no such option on.
RUN python - <<'PATCH'
import pathlib, scipy.optimize._highspy as solver
file = pathlib.Path(solver.__path__[0], "_highs_wrapper.py")
line = "    highs_options = _h.HighsOptions()\n"
text = file.read_text()
assert text.count(line) == 1, "scipy has changed: linprog and milp need another way to one thread"
file.write_text(text.replace(line, line + "    highs_options.threads = 1\n"))
PATCH
COPY calc_mcp ./calc_mcp
# Compiled here and not on first use: the file system is read-only at run time. Then Python itself may be
# run but not read by the service's user. A process of such a program cannot be read by others of the same
# user from its first instruction on (calc_mcp/run.py, self_check).
RUN python -m compileall -q calc_mcp "$(python -c 'import scipy.optimize._highspy as solver; print(solver.__path__[0])')" \
    && chmod 0711 "$(readlink -f "$(which python)")"
USER calc
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 CALC_MCP_PORT=8097
EXPOSE 8097
# Without a shell: it is given the token like the service, and unlike Python a shell can be read.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=20s \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8097/health', timeout=4)"]
ENTRYPOINT ["python", "-m", "calc_mcp"]
CMD ["--http"]
