# Off-Brand Stream Tools (cloud mode) - Node 20, SQLite on a volume at /data.
#   docker build -t off-brand-stream-tools .
#   docker run -p 3000:3000 -v off-brand-stream-tools-data:/data -e APP_SECRET=... -e PUBLIC_URL=https://... off-brand-stream-tools
# (Upgrading an existing container? Keep mounting your existing volume, e.g. stream-alerts-data; the DB file name is unchanged.)
# Railway: railway.json points here; add a Volume mounted at /data and set APP_SECRET + PUBLIC_URL + TRUST_PROXY=x-real-ip.
# The app runs as the non-root user "node": scripts/docker-entrypoint.sh starts as root only to chown the (root-owned)
# volume, then drops to "node" with setpriv (util-linux, part of the base image).

FROM node:20-bookworm-slim AS deps
WORKDIR /app
# build tools: better-sqlite3 12.11.x ships no prebuilt binary for Node 20 (only Node 22+), so it compiles here
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# --omit=dev: no Electron / electron-builder in the server image
RUN npm ci --omit=dev && npm cache clean --force

FROM node:20-bookworm-slim
LABEL org.opencontainers.image.title="Off-Brand Stream Tools" \
      org.opencontainers.image.source="https://github.com/MattDank3eyes/Off-Brand-Stream-Tools"
# espeak-ng: free offline server-side chat TTS (optional engine, ~10 MB); tini: proper signal handling
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng tini && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    APP_MODE=cloud \
    DATA_DIR=/data \
    PORT=3000 \
    HOST=0.0.0.0
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.js ./
COPY src ./src
COPY public ./public
COPY vendor/obstcut ./vendor/obstcut
COPY scripts ./scripts
RUN mkdir -p /data && chown node:node /data && chmod 755 scripts/docker-entrypoint.sh
# no VOLUME instruction: Railway rejects it (use a Railway Volume at /data); with Docker, mount one: -v <name>:/data
# USER node is set by the entrypoint (setpriv) after fixing volume ownership; root is only used for that chown.
# (Running with --user node also works if the volume is already writable.)
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/app/scripts/docker-entrypoint.sh"]
CMD ["node", "server.js"]
