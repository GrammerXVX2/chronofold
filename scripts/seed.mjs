#!/usr/bin/env node
/*
 * Chronofold — seed script.
 *
 * Populates a running Chronofold API from data/seed.json (or a file given
 * as the first positional argument / --file). ESM, zero dependencies,
 * Node 20+.
 *
 * Uses node:http/node:https (not fetch) on purpose: undici's pooled
 * keep-alive sockets + process.exit() trip a libuv assertion on Windows
 * ("Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)", async.c).
 * One socket per request, agent: false, so exit is always deterministic.
 *
 * API surface consumed (see js/modules/apibridge.js for the browser twin):
 *   GET    /api/healthz      -> { ok: true }
 *   GET    /api/events       -> array of events (or { events: [...] })
 *   POST   /api/events       -> create an event
 *   DELETE /api/events/:id   -> remove an event
 *   GET    /api/stats        -> server-side counters (parsed liberally)
 *
 * Usage:
 *   node scripts/seed.mjs [--url http://localhost:18974] [--file data/seed.json] [--replace]
 *
 * Exit codes: 0 = seeded without failures, 1 = seed/validation failures,
 * 2 = API not reachable or bad arguments.
 */

import http from "node:http";
import https from "node:https";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const DEFAULT_URL = "http://localhost:8080";
const DEFAULT_FILE = path.join(REPO_ROOT, "data", "seed.json");

const HEALTH_RETRIES = 3;
const HEALTH_RETRY_MS = 500;
const HEALTH_TIMEOUT_MS = 2500;
const REQUEST_TIMEOUT_MS = 10000;
const POST_GAP_MS = 150;
const BODY_LOG_LIMIT = 300;

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(err) {
  if (err && (err.code === "ABORT_ERR" || err.name === "AbortError" || err.name === "TimeoutError")) {
    return "request timed out";
  }
  if (err && err.message) return err.message;
  return String(err);
}

function truncate(text) {
  const t = String(text === undefined || text === null ? "" : text).trim();
  if (t === "") return "";
  return t.length > BODY_LOG_LIMIT ? t.slice(0, BODY_LOG_LIMIT) + "..." : t;
}

// Minimal HTTP client on node:http/node:https, shaped like a subset of
// fetch's Response (ok, status, text(), json()) so call sites stay simple.
function request(method, pathAndQuery, body, base, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(pathAndQuery, base);
    } catch (err) {
      reject(new Error(`invalid URL ${base}${pathAndQuery}: ${errorMessage(err)}`));
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      reject(new Error(`unsupported protocol: ${url.protocol}`));
      return;
    }
    const transport = url.protocol === "https:" ? https : http;

    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { Accept: "application/json" };
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }

    const req = transport.request(url, {
      method,
      headers,
      agent: false, // one socket per request; no pooled keep-alive on exit
      signal: AbortSignal.timeout(timeoutMs),
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode || 0,
          text: () => Promise.resolve(text),
          json: () => {
            try {
              return Promise.resolve(JSON.parse(text));
            } catch (err) {
              return Promise.reject(err);
            }
          },
        });
      });
    });
    req.on("error", reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function printUsage() {
  console.log(
    "Usage: node scripts/seed.mjs [--url URL] [--file PATH] [--replace]\n" +
      "\n" +
      "Populates a running Chronofold API from a seed file (default:\n" +
      "data/seed.json at the repository root; a bare path as the first\n" +
      "argument also works).\n" +
      "\n" +
      "  --url URL      Base URL of the Chronofold API (default: " + DEFAULT_URL + ")\n" +
      "  --file PATH    Seed file to read (default: data/seed.json)\n" +
      "  --replace      Delete every existing event on the server before seeding\n" +
      "  -h, --help     Show this help\n" +
      "\n" +
      "Exit codes: 0 = seeded without failures, 1 = seed/validation failures,\n" +
      "2 = API not reachable or bad arguments."
  );
}

// ------------------------------------------------------------------- argv

function parseArgs(argv) {
  const opts = { url: DEFAULT_URL, file: DEFAULT_FILE, replace: false, help: false };
  let positionalFile = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--replace") {
      opts.replace = true;
    } else if (arg === "--url" || arg === "--file") {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error(`missing value for ${arg}`);
      }
      if (arg === "--url") {
        opts.url = value;
      } else {
        opts.file = value;
      }
    } else if (arg.startsWith("--url=")) {
      opts.url = arg.slice("--url=".length);
    } else if (arg.startsWith("--file=")) {
      opts.file = arg.slice("--file=".length);
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (positionalFile === null) {
      positionalFile = arg; // bare file path, e.g. argv[2]
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }

  if (positionalFile !== null) {
    opts.file = positionalFile;
  }
  // Default file is already repo-root absolute; explicit relative paths
  // resolve against the caller's cwd (absolute values pass through).
  opts.file = path.resolve(opts.file);
  opts.url = opts.url.replace(/\/+$/, "");
  try {
    const parsed = new URL(opts.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("URL protocol must be http: or https:");
    }
  } catch (err) {
    throw new Error(`invalid --url "${opts.url}": ${errorMessage(err)}`);
  }
  return opts;
}

// ------------------------------------------------------------ seed file

function sanitizeEvent(item, index) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    console.error(`Seed item ${index}: expected an object with "title" and "date"`);
    process.exit(1);
  }
  if (typeof item.title !== "string" || item.title === "") {
    console.error(`Seed item ${index}: "title" must be a non-empty string`);
    process.exit(1);
  }
  if (typeof item.date !== "string" || item.date === "") {
    console.error(`Seed item ${index} ("${item.title}"): "date" must be a non-empty string`);
    process.exit(1);
  }
  return {
    id: typeof item.id === "string" && item.id !== "" ? item.id : `imp-${index}`,
    date: item.date,
    title: item.title,
    text: typeof item.text === "string" ? item.text : "",
    mood: typeof item.mood === "string" && item.mood !== "" ? item.mood : "note",
    tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string") : [],
  };
}

function loadSeedFile(file) {
  if (!existsSync(file)) {
    console.error(`Seed file not found: ${file}`);
    process.exit(1);
  }
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    console.error(`Cannot read seed file ${file}: ${errorMessage(err)}`);
    process.exit(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`Seed file ${file} is not valid JSON: ${errorMessage(err)}`);
    process.exit(1);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    console.error(`Seed file ${file} must contain a non-empty JSON array of events`);
    process.exit(1);
  }
  return parsed.map(sanitizeEvent);
}

// ------------------------------------------------------------------- API

async function checkHealth(base) {
  for (let attempt = 1; attempt <= HEALTH_RETRIES; attempt++) {
    try {
      const res = await request("GET", "/api/healthz", undefined, base, HEALTH_TIMEOUT_MS);
      if (res.ok) {
        const body = await res.json().catch(() => null);
        if (body && body.ok === true) {
          return true;
        }
      }
    } catch {
      // fall through to the retry below
    }
    if (attempt < HEALTH_RETRIES) {
      await sleep(HEALTH_RETRY_MS);
    }
  }
  return false;
}

async function getEvents(base) {
  const res = await request("GET", "/api/events", undefined, base);
  if (!res.ok) {
    throw new Error(`GET /api/events -> HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => null);
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.events)) return body.events;
  return [];
}

async function deleteEvent(base, id) {
  try {
    const res = await request("DELETE", `/api/events/${encodeURIComponent(id)}`, undefined, base);
    if (res.ok || res.status === 404) {
      return true; // gone, or already gone — both fine
    }
    const bodyText = await res.text().catch(() => "");
    console.error(`  ! delete "${id}" -> HTTP ${res.status} ${truncate(bodyText)}`);
  } catch (err) {
    console.error(`  ! delete "${id}" -> ${errorMessage(err)}`);
  }
  return false;
}

// Accepts number | array | object-map under any of the given key names,
// at the top level or one level nested (e.g. { counts: { events: 12 } }).
function pickCount(body, keys) {
  if (!body || typeof body !== "object") return null;
  const scopes = [body];
  for (const value of Object.values(body)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      scopes.push(value);
    }
  }
  for (const scope of scopes) {
    for (const key of keys) {
      const value = scope[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (Array.isArray(value)) return value.length;
      if (value && typeof value === "object") return Object.keys(value).length;
    }
  }
  return null;
}

// GET /api/stats first (shape varies; parsed liberally), falling back to
// deriving both numbers from the event list itself. Never throws.
async function getStats(base) {
  try {
    const res = await request("GET", "/api/stats", undefined, base);
    if (res.ok) {
      const body = await res.json().catch(() => null);
      const total = pickCount(body, ["totalEvents", "total", "eventCount", "count", "events"]);
      const tags = pickCount(body, ["uniqueTags", "tagCount", "distinctTags", "tags"]);
      if (total !== null) {
        return { total, tags: tags === null ? "?" : tags };
      }
    }
  } catch {
    // fall through to the events-based fallback
  }
  try {
    const events = await getEvents(base);
    const tagSet = new Set();
    for (const ev of events) {
      if (ev && Array.isArray(ev.tags)) {
        for (const tag of ev.tags) {
          if (typeof tag === "string") tagSet.add(tag);
        }
      }
    }
    return { total: events.length, tags: tagSet.size };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ main

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`seed: ${errorMessage(err)}`);
    printUsage();
    process.exit(2);
  }
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  // 1. Health gate: 3 tries, 500 ms apart, then give up.
  console.log(`Chronofold seed -> ${opts.url}`);
  if (!(await checkHealth(opts.url))) {
    console.error(`API not reachable at ${opts.url}`);
    process.exit(2);
  }

  // 2. Load, validate and sanitize the seed file.
  const events = loadSeedFile(opts.file);
  console.log(`Seed file: ${opts.file} (${events.length} event(s))`);

  // 3. Existing server state: idempotent skips, or a full --replace wipe.
  const existing = await getEvents(opts.url);
  const existingIds = new Set(
    existing
      .map((ev) => (ev && typeof ev.id === "string" ? ev.id : null))
      .filter(Boolean)
  );

  if (opts.replace) {
    console.log(`--replace: deleting ${existing.length} existing event(s)...`);
    for (const ev of existing) {
      if (!ev || typeof ev.id !== "string") continue;
      await deleteEvent(opts.url, ev.id);
    }
  }

  // 4. POST sequentially, POST_GAP_MS apart, counting outcomes.
  const toPost = opts.replace ? events : events.filter((ev) => !existingIds.has(ev.id));
  const skipped = events.length - toPost.length;
  let created = 0;
  let failed = 0;

  for (let i = 0; i < toPost.length; i++) {
    const ev = toPost[i];
    if (i > 0) await sleep(POST_GAP_MS);
    try {
      const res = await request("POST", "/api/events", ev, opts.url);
      const bodyText = await res.text().catch(() => "");
      if (!res.ok) {
        failed += 1;
        console.error(`  ! "${ev.title}" -> HTTP ${res.status} ${truncate(bodyText)}`);
      } else {
        created += 1;
        console.log(`  + ${ev.id} "${ev.title}"`);
      }
    } catch (err) {
      failed += 1;
      console.error(`  ! "${ev.title}" -> ${errorMessage(err)}`);
    }
  }

  // 5. Final server state + summary.
  const stats = await getStats(opts.url);
  if (stats) {
    console.log(
      `SEEDED: +${created}, =${skipped}, !${failed}; ` +
        `server now has ${stats.total} total events, tags: ${stats.tags}`
    );
  } else {
    console.log(`SEEDED: +${created}, =${skipped}, !${failed}; server stats unavailable`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`seed: ${errorMessage(err)}`);
  process.exit(1);
});
