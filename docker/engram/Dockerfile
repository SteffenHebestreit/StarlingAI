# engram agent-memory / document-RAG service — built from the upstream repo, run
# against the embedded engramdb store, the primary model server's embeddings/LLM,
# and the shared TEI-format reranker sidecar.
# Mirrors the docker/fastapi-mcp-template pattern: clone a pinned ref + install.
FROM python:3.14-slim-trixie AS base

ARG ENGRAM_REPO=https://github.com/SteffenHebestreit/engram.git
# Pinned to an immutable ref (a commit SHA, or a release tag) — NOT the moving `main` —
# so the build is reproducible AND a bump actually re-clones (Docker caches the fetch layer,
# so tracking `main` would silently freeze on whatever version first built). The fetch below
# accepts a SHA, tag, or branch. To update engram: bump this to the new SHA/tag (or pass
# --build-arg ENGRAM_REF=…).
#
# Pinned to the v0.12.0 release tag. What the gateway uses of it: the `sources` filter on
# POST /search (retrieval.documentRag.serverSideScopeFilter), which finds everything in a small
# scope since v0.10.0, the model endpoints that GET /health lists, and KEYWORD_LANGUAGE (v0.12.0).
# There is no way back to v0.9.0 with the data: v0.10.0 rewrites the store's file in a format
# that v0.9.0 cannot read. Before the first start of v0.10.0 or later on documents that matter:
# `docker compose stop -t 120 engram`, then copy the file out of the volume engram-data.
ARG ENGRAM_REF=v0.12.0

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DEBIAN_FRONTEND=noninteractive \
    PORT=8088

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv/engram

# Shallow fetch of the exact ref. `git fetch origin <ref>` accepts a commit SHA (GitHub allows
# fetching a reachable SHA), a tag, or a branch — unlike `clone --branch`, which rejects a SHA.
RUN git init -q /srv/engram \
    && cd /srv/engram \
    && git remote add origin "${ENGRAM_REPO}" \
    && git fetch --depth 1 origin "${ENGRAM_REF}" \
    && git checkout -q FETCH_HEAD \
    && rm -rf /srv/engram/.git

RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt

EXPOSE 8088

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8088/health')" || exit 1

CMD ["uvicorn", "engram.interfaces.main:app", "--host", "0.0.0.0", "--port", "8088"]
