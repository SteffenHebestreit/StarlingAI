# PDF tools as an MCP server (docker/pdf-mcp): create, fill forms, edit pages, stamp, protect, sign (PAdES
# with a visible signature), verify signatures, redact, render a page. Nothing here needs the network at run
# time: StarlingAI's gateway carries the files with each request; Claude Code or Desktop mount a folder.
#
#   HTTP for the gateway:   docker run -e PDF_MCP_TOKEN=... starlingai/pdf-mcp:dev   (port 8096, /mcp, /health)
#   stdio for Claude:       docker run -i --rm -v "$PWD:/work" starlingai/pdf-mcp:dev --root /work

FROM python:3.12-slim-trixie
# Pango and HarfBuzz for WeasyPrint (pdf_create); DejaVu and Liberation so text in every language that has
# glyphs there is drawn, in documents and in stamps and signature boxes alike.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 fonts-dejavu-core fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 pdf
WORKDIR /srv/pdf-mcp
COPY requirements.txt ./
RUN pip install --no-cache-dir --no-compile -r requirements.txt && pip check
COPY pdf_mcp ./pdf_mcp
USER pdf
# The font cache goes to /tmp: under compose the root file system is read-only.
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PDF_MCP_PORT=8096 XDG_CACHE_HOME=/tmp/.cache
EXPOSE 8096
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8096/health', timeout=4)"
ENTRYPOINT ["python", "-m", "pdf_mcp"]
CMD ["--http"]
