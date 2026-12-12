###############################################################################
# Chronofold — container image
#
# Single-service stack: the zero-dependency Node API in server/ serves both
# the REST endpoints and the static frontend, so no web-server sidecar is
# needed. The image is multi-stage:
#   prep    — assembles the exact file tree shipped in the image (keeps the
#             runtime layer a single clean COPY; a future bundler/minifier
#             step can slot in here without touching the runtime stage)
#   runtime — minimal node:22-alpine, unprivileged "node" user
###############################################################################

#### Stage 1 (prep): assemble the shipped file tree ---------------------------
FROM node:22-alpine AS prep

WORKDIR /out

# API server (zero-dependency: nothing to npm-install); lib/ holds the
# modular building blocks (validate, store, router, statics)
COPY server/package.json server/server.js server/
COPY server/lib/ server/lib/

# Static frontend
COPY index.html public/index.html
COPY css/ public/css/
COPY js/ public/js/

#### Stage 2 (runtime): minimal unprivileged production image -----------------
FROM node:22-alpine AS runtime

# JSON event store lives here; owned by "node" (uid/gid 1000, shipped with
# node:alpine) so the app can write it after dropping privileges.
RUN mkdir -p /data \
 && chown node:node /data

WORKDIR /app

ENV NODE_ENV=production \
    CHRONO_DATA_FILE=/data/events.json \
    STATIC_ROOT=/app/public \
    PORT=8080

# Single clean layer with the whole app, owned by the runtime user
COPY --from=prep --chown=node:node /out/ ./

# /data persists the JSON DB (events.json) across container replacement
VOLUME ["/data"]

# Never run as root
USER node

EXPOSE 8080

# Alpine ships no curl/wget — probe with Node's own http client.
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:8080/api/healthz', (res) => process.exit(res.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "server/server.js"]
