# Chronofold

**Chronofold** — an interactive personal timeline. Capture the moments of your life or
project, tag them, and watch them fold into a living stream. What started as a pure
static site is now a full-stack app: a zero-dependency Node API with durable storage,
Docker packaging, and a frontend that syncs automatically whenever a server is present.

## Features

Frontend:

- Add, edit and delete moments (date, title, story, mood, tags)
- Five moods with distinct colors: milestone, joy, idea, loss, note
- Live search and tag filtering
- Export / import your timeline as JSON
- Pure static files, no build step, no dependencies

Backend and operations:

- Zero-dependency Node.js API (`server/server.js`): no npm install, nothing to audit
- JSON file storage with atomic writes — safe against partial writes and crashes
- Dual-mode frontend: auto-detects the API and syncs, or falls back to localStorage
- Docker image: `node:22-alpine`, non-root user, built-in healthcheck, named volume
- Test suites for chaos, contract and concurrency; lint and selftest scripts; CI
  running quality checks, image build and GitHub Pages deploy

## Quick start

A) Static only (no server, data stays in your browser):

```bash
python -m http.server 8000
# open http://localhost:8000 — status dot is gray: "local mode"
```

B) Full stack with Docker (recommended):

```bash
docker compose up -d --build
# open http://localhost:8090 — status dot is green: "API connected"
# health: http://localhost:8090/api/healthz
```

C) Bare Node (no Docker):

```bash
node server/server.js                      # defaults: PORT=8080, in-repo data file
PORT=9000 CHRONO_DATA_FILE=/tmp/events.json node server/server.js
```

The server serves both the API and the static frontend, so opening
`http://localhost:9000` gives you the full synced app with no other steps.

## API reference

| Method | Path              | Description                          | Success |
|--------|-------------------|--------------------------------------|---------|
| GET    | `/api/healthz`    | Liveness probe                       | 200 |
| GET    | `/api/events`     | List events (filterable via query)   | 200 |
| POST   | `/api/events`     | Create an event                      | 201 |
| GET    | `/api/events/:id` | Fetch one event                      | 200 |
| PUT    | `/api/events/:id` | Replace an event                     | 200 |
| DELETE | `/api/events/:id` | Delete an event                      | 204 |
| GET    | `/api/stats`      | Aggregate counts and coverage        | 200 |

Configuration: `PORT` (default `8080`), `CHRONO_DATA_FILE` (path of the JSON store).

```bash
# create
curl -s -X POST http://localhost:8090/api/events \
  -H 'Content-Type: application/json' \
  -d '{"date":"2026-12-12","title":"First swim","mood":"joy","tags":["sea"]}'

# list
curl -s http://localhost:8090/api/events

# stats
curl -s http://localhost:8090/api/stats
```

## Architecture

```
            +--------------------------- Docker / host ---------------------------+
 browser -->| [ nginx (deploy/nginx.conf, optional) ] --> node server/server.js   |
            |                                            |  zero-dependency API   |
            |                                            +--> JSON file (atomic   |
            |                                                 writes, /data)     |
            +---------------------------------------------------------------------+
```

The Node process serves the REST endpoints and the static frontend from one place.
Events live in a single JSON file; every write is atomic, so the file is always
readable even after a crash. `deploy/nginx.conf` is a prepared reverse-proxy variant
for deployments that want TLS termination or caching in front of Node.

### Frontend module contract

`js/store.js` defines `ChronoStore` (state + events) and `ChronoRegistry` (module
contract). Each feature module in `js/modules/` registers itself and receives the
context on boot — humans can add a module by writing one self-contained IIFE file and
one `<script>` tag. Modules currently include rendering, editing dialog, filters,
effects, stats, and `apibridge.js`, which probes `GET /api/healthz` on start: when the
API answers, the status dot turns green ("API connected"), localStorage and the server
converge on load, and every local edit is reconciled to the server after a debounce.
When it does not answer, the dot stays gray ("local mode") and everything continues
to work purely in the browser.

## Tests

| Suite | What it covers |
|-------|----------------|
| `tests/chaos.test.mjs`     | Malformed payloads, wrong methods, hostile headers — the server must survive everything |
| `tests/contract.test.mjs`  | Endpoint contract: status codes, shapes, validation rules for all 7 endpoints |
| `tests/concurrency.test.mjs` | Parallel writers hammering the API — no lost updates, no corrupt file |

Run a suite against a live instance (it spawns its own server if none is running):

```bash
node tests/chaos.test.mjs
BASE_URL=http://localhost:8090 node tests/contract.test.mjs
BASE_URL=http://localhost:8090 node tests/concurrency.test.mjs
```

Quality scripts: `node scripts/lint.mjs` (syntax and structure sanity) and
`node scripts/selftest.mjs` (API integration test). To populate a fresh instance with
demo data:

```bash
node scripts/seed.mjs --url http://localhost:8090 --replace   # 12 demo events from data/seed.json
```

## Deployment

- **GitHub Pages** — static-only mode: the timeline works, but everything stays in
  localStorage and the status dot remains gray. Ideal for a public demo with no ops.
- **Docker** — full mode: `docker compose up -d --build` (or pull the published image
  from GHCR, `ghcr.io/grammerxvx2/chronofold:latest`). Data persists in the named
  volume `chronofold-data`; the container healthcheck probes `/api/healthz`.

CI (`.github/workflows/ci.yml`) runs the quality job (lint + selftest) on every push,
then builds and pushes the Docker image to GHCR and deploys the static site to
GitHub Pages.
