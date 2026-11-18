# ── Backend image: API (runs the in-process pipeline) and/or worker ──────────
# Single image for both services; the running service is selected by the start
# command in railway.api.json / railway.worker.json. Build context = repo root.
FROM node:22-bookworm-slim

# - openssl: required by Prisma
# - python3 / python-is-python3: the yt-dlp binary (installed below) is a Python
#   zipapp that needs python3 at runtime.
# - curl / unzip: to fetch the deno + yt-dlp runtimes below.
# - ffmpeg: the APP renders with ffmpeg-static (bundled), but YT-DLP needs a
#   system ffmpeg on PATH to merge separate video+audio streams into one file —
#   without it URL/Finder ingest fails. (ffmpeg-static stays for the app itself.)
# - fontconfig + fonts-liberation: WITHOUT these, ffmpeg's libass has no font to
#   render burned-in captions, so clips come out with the subtitles silently
#   dropped. fontconfig aliases "Arial" (our caption style) -> Liberation Sans.
# - libgomp1: OpenMP runtime required by onnxruntime-node (face-detection for the
#   opt-in reframing); without it onnxruntime fails to load and reframing silently
#   falls back to the center crop.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates python3 python-is-python3 curl unzip ffmpeg fontconfig fonts-liberation libgomp1 \
  && fc-cache -f \
  && rm -rf /var/lib/apt/lists/*

# yt-dlp: installed directly into the image rather than via youtube-dl-exec's
# postinstall, which is DENIED in pnpm-workspace.yaml (its GitHub download fails
# the builder's TLS handshake). This curl works the same way the deno one below
# does. YOUTUBE_DL_DIR (set below) points youtube-dl-exec at this binary, so
# DOWNLOAD_DRIVER=ytdlp works for URL + Finder ingest.
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod +x /usr/local/bin/yt-dlp
ENV YOUTUBE_DL_DIR=/usr/local/bin
ENV YOUTUBE_DL_SKIP_DOWNLOAD=true

# deno: yt-dlp needs a JavaScript runtime to extract video formats from sites
# whose players require JS (Vimeo and many others). Without it yt-dlp can only
# get audio. yt-dlp auto-detects deno on PATH.
RUN curl -fsSL https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip \
  && unzip -o /tmp/deno.zip -d /usr/local/bin \
  && chmod +x /usr/local/bin/deno \
  && rm /tmp/deno.zip

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

WORKDIR /app

# Copy the whole workspace (node_modules excluded via .dockerignore) and install.
# allowBuilds in pnpm-workspace.yaml lets ffmpeg-static / esbuild / prisma /
# youtube-dl-exec run their install scripts here.
COPY . .
RUN pnpm install --frozen-lockfile

# Generate the Prisma client for the Linux runtime.
RUN pnpm --filter @clipfactory/db exec prisma generate

# Runtime after install so devDeps (tsx, prisma CLI) are present for start/migrate.
ENV NODE_ENV=production
EXPOSE 3001

# Overridden per service by railway.*.json; sensible default = API.
CMD ["pnpm", "--filter", "@clipfactory/api", "start"]
