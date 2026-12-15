# syntax=docker/dockerfile:1.7
#
# One image = the static export + the API on one origin.
#
# Build from the repo root:  docker build -f web/Dockerfile -t yourpdf-web .

# ---------------------------------------------------------------------------
# Stage 1: build the frontend export
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim AS web

WORKDIR /build
# Pinned npm on purpose: the lockfile was generated with npm 11.6 and older npm resolves the
# optional platform deps differently, failing `npm ci` with "Missing: @emnapi/runtime".
RUN npm i -g npm@11.6.1

COPY frontend/package.json frontend/package-lock.json ./
# postinstall (copy-pdf-worker.mjs) runs during npm ci, so the script must exist first.
COPY frontend/scripts ./scripts
RUN npm ci

COPY frontend/ ./
# Empty API base = same origin, which is how the service is deployed.
ENV NEXT_PUBLIC_API_URL=""
# Absolute base for og:image/twitter metadata; the export bakes it, so it must be set here rather
# than at runtime. Empty leaves Next's relative default (fine for local builds).
ARG NEXT_PUBLIC_SITE_URL=""
ENV NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
# Tells the UI it is served behind Identity-Aware Proxy, which is the only place the
# "switch account" link (IAP's cookie-clear parameter) does anything.
ARG NEXT_PUBLIC_IAP_ENABLED=""
ENV NEXT_PUBLIC_IAP_ENABLED=${NEXT_PUBLIC_IAP_ENABLED}
# Fail the build, not the deploy, if the export is missing or incomplete. `frontend/out` is
# git-ignored, so a container built without this step would serve an API with no UI.
RUN npm run build && test -f out/index.html && test -d out/_next && node scripts/precompress-out.mjs out

# ---------------------------------------------------------------------------
# Stage 2: runtime
# ---------------------------------------------------------------------------
FROM python:3.12-slim-bookworm AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/tmp \
    TMPDIR=/tmp \
    TMP=/tmp \
    YOURPDF_TMP=/tmp \
    YOURPDF_OUT=/app/frontend/out \
    PORT=8080 \
    MAX_FILE_SIZE_MB=30 \
    MAX_TOTAL_UPLOAD_MB=30 \
    MAX_RENDER_PAGES=100 \
    MAX_SOURCE_PAGES=300 \
    HEAVY_TASK_TIMEOUT_SEC=60 \
    WORKFLOW_TIMEOUT_SEC=60 \
    WEB_LOG_LEVEL=info

# Native tools. libreoffice-impress is not optional: pptx→pdf and pptx→images need the
# presentation module, and without it those endpoints fail at runtime with "output PDF was not
# found" while every Word path still works. fonts-liberation supplies the font the image
# watermark loads by name; DejaVu covers LibreOffice's own rendering. WeasyPrint needs
# Pango/Cairo, gdk-pixbuf for images, and the Noto text/mono fonts (fonts-noto-core includes
# Devanagari and Bengali). TESSERACT_LANGS installs a curated tessdata_fast bundle covering
# Latin, Cyrillic, Arabic, CJK, and Indic scripts; self-hosters can override it at build time.
#
# `qpdf` is deliberately absent: nothing shells out to the CLI, and pikepdf (ocrmypdf's engine)
# bundles libqpdf. ocrmypdf's error text mentions `qpdf --decrypt` as advice to a human, not as
# a dependency.
ARG TESSERACT_LANGS="eng deu fra spa ita por nld pol ces rus ukr ara fas heb tur hin ben tam tel mar guj jpn kor chi_sim chi_tra vie tha ind"
RUN TESS_PKGS=$(for lang in $TESSERACT_LANGS; do printf 'tesseract-ocr-%s ' "$(printf '%s' "$lang" | tr '_' '-')"; done) \
    && apt-get update && apt-get install -y --no-install-recommends \
      ghostscript \
      poppler-utils \
      tesseract-ocr \
      $TESS_PKGS \
      libreoffice-writer-nogui \
      libreoffice-impress-nogui \
      libreoffice-calc-nogui \
      fonts-liberation \
      fonts-dejavu-core \
      fontconfig \
      libpango-1.0-0 \
      libpangoft2-1.0-0 \
      libpangocairo-1.0-0 \
      libgdk-pixbuf-2.0-0 \
      libffi-dev \
      shared-mime-info \
      fonts-noto-core \
      fonts-noto-mono \
      procps \
      ca-certificates \
    && fc-cache -f \
    # Documentation, the clip-art gallery, the document templates and the second copy of the
    # LibreOffice registry are never read by a headless conversion. OSD data (osd.traineddata)
    # is deliberately retained so ocrmypdf --rotate-pages works offline.
    && rm -rf /usr/share/doc/* /usr/share/man/* \
              /usr/lib/libreoffice/share/gallery /usr/lib/libreoffice/share/template \
              /usr/share/libreoffice \
    && rm -rf /var/lib/apt/lists/*

# The Linux-resolved lock generated on this base image with ocrmypdf installed.
COPY backend/requirements-image.lock /tmp/requirements.lock
#
# One RUN on purpose: deleting or rewriting files in a *later* layer does not shrink the image —
# the bytes stay in the earlier layer and the new copies are added on top. A separate "strip"
# step once made this image 300 MB bigger for exactly that reason.
#
# Bytecode IS shipped: every worker is a fresh `python -m app.workers...` process that imports
# PyMuPDF / WeasyPrint / numpy before it touches a PDF, and without .pyc each spawn re-compiles
# those packages from source (measured 2-3x slower to first work). `--no-compile` saved ~59 MB
# and cost that on every heavy job, so it is gone. `PYTHONDONTWRITEBYTECODE` stays: it stops
# writes to read-only paths at runtime, and Python still *reads* the .pyc built here.
#
# Deliberately NOT stripped: `strip` breaks numpy's bundled OpenBLAS with "ELF load command
# address/offset not page-aligned", so the 27 MB it would save is not worth the failure mode.
RUN pip install --no-cache-dir -r /tmp/requirements.lock \
    && rm /tmp/requirements.lock \
    && rm -rf /usr/local/lib/python3.12/site-packages/pip \
              /usr/local/lib/python3.12/site-packages/pip-*.dist-info

# One hardened LibreOffice profile per invocation. A killed soffice leaves a shared profile
# locked, and at concurrency 1 that means every later Office job fails until the instance is
# recycled. Seeding a locked registrymodifications.xcu disables automatic external link updates
# and macro execution even if soffice is invoked directly without the Python helper. When the
# caller already passes -env:UserInstallation=, delegate directly; otherwise create a temp
# profile (under $TMPDIR) and remove it on exit so /tmp does not fill up. The trap cannot run
# under SIGKILL (the subprocess-timeout path), so profiles orphaned that way are reaped by
# prune_tmp() in web/serve.py at instance startup.
COPY web/libreoffice-registrymodifications.xcu /etc/libreoffice/hardened-registrymodifications.xcu
RUN cat <<'EOF' > /usr/local/bin/soffice && chmod +x /usr/local/bin/soffice
#!/bin/sh
set -eu
for arg in "$@"; do
  case "$arg" in
    -env:UserInstallation=*)
      exec /usr/lib/libreoffice/program/soffice "$@"
      ;;
  esac
done
profile=$(mktemp -d "${TMPDIR:-/tmp}/lo-XXXXXX") || exit 1
trap 'rm -rf "$profile"' EXIT INT TERM
mkdir -p "$profile/user"
cp /etc/libreoffice/hardened-registrymodifications.xcu "$profile/user/registrymodifications.xcu" 2>/dev/null || true
/usr/lib/libreoffice/program/soffice "-env:UserInstallation=file://$profile" "$@"
status=$?
exit "$status"
EOF

WORKDIR /app
COPY backend/ /app/backend/
COPY web/ /app/web/
COPY --from=web /build/out /app/frontend/out

# Compile the app's own modules too — the dependency .pyc came with the install step above.
RUN python -m compileall -q /app/backend /app/web

# Cloud Run runs this as a non-root user; /tmp is the in-memory scratch for uploads and outputs,
# and it has to be world-writable because the runtime user owns nothing else.
RUN useradd -u 10001 -M app && chmod 1777 /tmp

USER 10001
EXPOSE 8080
CMD ["python", "-m", "web.serve"]
