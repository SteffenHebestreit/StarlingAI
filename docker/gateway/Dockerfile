FROM node:26-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
    && npm install -g pnpm@12.31.0
WORKDIR /app

# Dependencies — copy manifests + lockfile first for layer caching.
# The lockfile MUST be copied so the in-container install resolves the SAME
# dependency versions as the host/CI lockfile. Without it, pnpm re-resolves from
# the manifests and a stale cached layer can serve an incompatible version (e.g.
# a `docx` build whose v9 exports are missing), breaking `tsc` only inside Docker.
#
# Install with --frozen-lockfile (pnpm's CI default), NOT --no-frozen-lockfile:
# the build must be reproducible. --frozen-lockfile installs the EXACT versions
# pinned in pnpm-lock.yaml and fails fast if the lockfile is out of sync with the
# manifests. --no-frozen-lockfile instead SILENTLY re-resolves the drifting deps,
# which is what produced the intermittent `tsc` exit 2 here: whenever BuildKit
# rebuilt this layer it could pick a version set that doesn't typecheck, so the
# same source builds on one run and fails on the next. If this step ever fails
# with "lockfile is not up to date", run `pnpm install` on the host to regenerate
# pnpm-lock.yaml and commit it — do not paper over it by relaxing the flag.
FROM base AS deps
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/web/package.json ./packages/web/
COPY packages/mail-service/package.json ./packages/mail-service/
RUN pnpm install --frozen-lockfile

# Test — runs vitest inside the container, exits non-zero on failure
FROM deps AS test
COPY packages/core ./packages/core
# Stub a minimal config so config-dependent tools don't fail to import
RUN echo '{"workspacePath":"/tmp/test-workspace"}' > /app/starlingai.json && \
    mkdir -p /tmp/test-workspace
ENV SAI_CONFIG_PATH=/app/starlingai.json
ENV NODE_ENV=test
CMD ["pnpm", "--filter", "@starlingai/core", "test"]

# Build
FROM deps AS build
COPY scripts/clean-path.mjs ./scripts/clean-path.mjs
COPY packages/core ./packages/core
RUN cd /app/packages/core \
    && node ../../scripts/clean-path.mjs dist \
    && pnpm exec tsc -p tsconfig.build.json --pretty false

# Shared runtime filesystem
FROM node:26-slim AS runtime-base
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl docker-cli openssh-client sshpass \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/core/package.json ./packages/core/

# Bake default config into image — can be overridden by bind-mounting a file to /config/starlingai.json
RUN mkdir -p /config
COPY starlingai.json /config/starlingai.json

ENV NODE_ENV=production
ENV LOG_LEVEL=info

# Gateway runtime
FROM runtime-base AS runtime

# NOTE: the gateway deliberately runs as root. Running it as an unprivileged user
# (USER node) was tried and backed out: the gateway owns its credential store,
# audit log, and caches under the host-bind zones /workspace/.starlingai and /app,
# whose files are root-created (credentials.enc is mode 600 root) — a non-root
# gateway can't even READ the connected Claude token, and can't write audit/cache.
# Reconciling that would require chowning host-bind state and is fragile (any root
# write re-breaks it). The real blast-radius reduction here comes from
# docker-socket-proxy: the raw docker socket is NOT mounted (see docker-compose.yml),
# so a gateway compromise — root or not — reaches the host's Docker only through
# the proxy's filter: no escape-shaped container (privileged / host-ns / host
# bind / socket bind are all rejected at the proxy), and no exec or attach into a
# container that holds the engine (the proxy's own included) or is privileged, in
# a host namespace, with host devices, with a capability added beyond NET_RAW and
# NET_ADMIN, with seccomp or AppArmor unconfined, with a bind of the host's /etc,
# /root, /proc, /sys or /dev, or in the PID or IPC namespace of the proxy's own. It
# still reaches every other container on the host, and any named volume
# (docs/security.md, "What The Docker Socket Proxy Refuses"). A host bind under the
# workspace, which the gateway can write (/workspace), is also checked on the disk,
# which the proxy sees read-only: a source that passes through a symlink there is
# refused, as the daemon would follow it on the host. A symlink swapped in between
# that check and the daemon's mount is not seen. Gateway uid does not change any of
# that, and the gateway's secrets live in its own process env regardless of uid.

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -sf http://127.0.0.1:8765/healthz || exit 1

# Inside the container the gateway binds every interface: the port publish and the web
# container reach it on the container's own address, not its loopback. gateway.host defaults to
# 127.0.0.1 for runs outside Docker. The HOST interface is chosen by SAI_BIND_HOST in compose.
ENV SAI_GATEWAY_HOST=0.0.0.0
EXPOSE 8765

# The commit this image is built from and whether the tree had uncommitted changes, passed in by
# `sai start` (empty when built another way). The e2e harness reads them off the running image
# (`pnpm e2e:env status`) to name the build a run measured: twice (2026-09-05, 2026-10-06) the
# stack ran an image older than the code under test, and only grepping the baked dist showed it.
# scripts/build-provenance.mjs holds the arg and label names for both sides. Declared last, so a
# new commit re-runs no build step.
ARG SAI_BUILD_SHA=
ARG SAI_BUILD_DIRTY=
LABEL org.opencontainers.image.revision="${SAI_BUILD_SHA}" \
      starlingai.build.dirty="${SAI_BUILD_DIRTY}"

CMD ["node", "packages/core/dist/index.js"]

# Remote access sidecar runtime
FROM runtime-base AS computer-remote-runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb freerdp3-x11 xdotool imagemagick \
        && rm -rf /var/lib/apt/lists/*

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -sf http://localhost:8890/health || exit 1

EXPOSE 8890
CMD ["node", "packages/core/dist/computer-remote-main.js"]
