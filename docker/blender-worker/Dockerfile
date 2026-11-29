# Headless Blender for the model3d_* tools (docker/blender-worker/server.py + ops.py): repairs,
# sizes and exports 3D models (STL and 3MF for printing, GLB, FBX, USDZ, OBJ, PLY) and renders
# previews with Cycles on the CPU. No GPU, no network at run time: it reads the model it is sent
# and answers with the result.
#
# Blender 5.2 LTS, pinned by version and checksum (download.blender.org/release/Blender5.2/
# blender-5.2.5.sha256). Its own Python runs ops.py; Debian's runs the small HTTP server.

FROM debian:trixie-slim AS fetch
ARG BLENDER_VERSION=5.2.5
ARG BLENDER_SHA256=6a93f1316ea794dec3027129fbc05f48b368184be25a8f993dd0301a6020a204
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/blender.tar.xz \
      "https://download.blender.org/release/Blender${BLENDER_VERSION%.*}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
    && echo "${BLENDER_SHA256}  /tmp/blender.tar.xz" | sha256sum -c - \
    && mkdir /opt/blender \
    && tar -xJf /tmp/blender.tar.xz -C /opt/blender --strip-components=1 \
    && rm /tmp/blender.tar.xz

FROM debian:trixie-slim
# The X11/GL client libraries Blender links against even in background mode; no display runs.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 libx11-6 libxi6 libxxf86vm1 libxfixes3 libxrender1 libxkbcommon0 libsm6 libice6 \
      libgl1 libegl1 libglu1-mesa libxext6 libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 worker
COPY --from=fetch /opt/blender /opt/blender
WORKDIR /srv/worker
COPY server.py ops.py ./
USER worker
ENV PORT=8095 BLENDER_BIN=/opt/blender/blender
EXPOSE 8095
HEALTHCHECK --interval=30s --timeout=10s --retries=5 --start-period=60s \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8095/health', timeout=8)"
CMD ["python3", "server.py"]
