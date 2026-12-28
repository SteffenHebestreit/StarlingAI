# The Blender Foundation's MCP server (projects.blender.org/lab/blender_mcp, GPL-3.0-or-later),
# run by the gateway per session as a stdio MCP server (`docker run -i`, like the Playwright one):
# it talks to the Blender a person has open on their own machine, through the add-on's socket
# (host.docker.internal:9876 by default). Stdio only: the server's HTTP mode has no login, no
# DNS-rebinding protection and allows every CORS origin, so any web page could drive Blender.
#
# Pinned to the v1.0.3 tag's commit, its package in mcp/; the dependencies it leaves open
# (mcp[cli]>=1.2,<2, docutils, pyyaml) are pinned here to what was current on 2026-12-28.

FROM python:3.14-slim-trixie AS build
ARG BLENDER_MCP_COMMIT=2cea8d566dde07fbac28a61d698909d69724e853
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q . \
    && git remote add origin https://projects.blender.org/lab/blender_mcp.git \
    && git fetch -q --depth 1 origin "${BLENDER_MCP_COMMIT}" \
    && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${BLENDER_MCP_COMMIT}"
RUN python -m venv /opt/blender-mcp \
    && /opt/blender-mcp/bin/pip install --no-cache-dir "mcp[cli]==1.30.0" "docutils==0.23.2" "pyyaml==6.0.5" ./mcp

FROM python:3.14-slim-trixie
COPY --from=build /opt/blender-mcp /opt/blender-mcp
RUN useradd --create-home --uid 10002 bridge
USER bridge
ENV BLENDER_MCP_HOST=host.docker.internal \
    BLENDER_MCP_PORT=9876 \
    PATH=/opt/blender-mcp/bin:$PATH
ENTRYPOINT ["blender-mcp", "--transport", "stdio"]
