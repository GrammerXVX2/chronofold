"use strict";

/**
 * Chronofold API — main server (modular wiring).
 *
 * Wires together the lib modules (written in parallel by the team):
 *   ./lib/validate.js  → validateEvent(input, {partial})
 *   ./lib/store.js     → createStore({file, installSignals})
 *   ./lib/router.js    → createRouter(), readBody(req, {limit})
 *   ./lib/statics.js   → createStatics({root})
 *
 * Integration conventions (agreed contract):
 *   - router.add(method, pattern, handler): ":name" segments become path
 *     params; handler invoked as handler({req, res, params, query, body})
 *     and returns { status, body?, headers? } (response-object contract)
 *   - router.use(fn): middleware fn({req, res}); may return a response
 *     object to short-circuit, otherwise passes through
 *   - router.handle(req, res) / statics.handle(req, res) resolve to a
 *     response object when handled, null to pass through
 */

const http = require("http");
const path = require("path");
const crypto = require("crypto");

const { validateEvent } = require("./lib/validate");
const { createStore } = require("./lib/store");
const { createRouter, readBody } = require("./lib/router");
const { createStatics } = require("./lib/statics");

const PORT = Number.parseInt(process.env.PORT, 10) || 8080;
const HOST = "0.0.0.0";
const DATA_FILE =
  process.env.CHRONO_DATA_FILE || path.join(__dirname, "..", "data", "events.json");
const BODY_LIMIT = 1024 * 1024; // 1 MB

const store = createStore({ file: DATA_FILE, installSignals: true });
const router = createRouter();
// STATIC_ROOT: where index.html/css/js live. Locally the server/ dir sits
// inside the site root; in the container the app is laid out as /app/public.
const STATIC_ROOT = process.env.STATIC_ROOT || path.join(__dirname, "..");
const statics = createStatics({ root: STATIC_ROOT });

/* ------------------------------------------------------------------ */
/* Response helpers — router contract: handlers return {status, body?} */
/* ------------------------------------------------------------------ */

function notFound() {
  return { status: 404, body: { error: "not found" } };
}

function badRequest(errors) {
  const list = Array.isArray(errors) ? errors : [String(errors)];
  return { status: 400, body: { error: list.join("; ") } };
}

function errorText(err, fallback) {
  return err && typeof err.message === "string" && err.message ? err.message : fallback;
}

/** Sort events date DESC, then id DESC (plain string compares). */
function sortEventsDesc(events) {
  const list = Array.isArray(events) ? events.slice() : [];
  list.sort((a, b) => {
    const ad = a && typeof a.date === "string" ? a.date : "";
    const bd = b && typeof b.date === "string" ? b.date : "";
    if (ad !== bd) return ad < bd ? 1 : -1;
    const aid = a && a.id != null ? String(a.id) : "";
    const bid = b && b.id != null ? String(b.id) : "";
    if (aid !== bid) return aid < bid ? 1 : -1;
    return 0;
  });
  return list;
}

/** Normalize a validation result into { ok, value, errors }. */
function checkValidation(result) {
  if (result && result.ok) {
    return { ok: true, value: result.value || result.event || {}, errors: [] };
  }
  const errors = (result && Array.isArray(result.errors) && result.errors.length)
    ? result.errors
    : [(result && result.error) || "invalid event"];
  return { ok: false, value: null, errors };
}

/* ------------------------------------------------------------------ */
/* Middleware (router.use) — contract: fn({req,res}) -> response | void */
/* ------------------------------------------------------------------ */

// (1) Request logger: one line "METHOD /path STATUS ms" (status reported by
// the pipeline after the handler returns; logged on response finish).
router.use(function logRequests(ctx) {
  const started = Date.now();
  const { res } = ctx;
  res.on("finish", () => {
    const routePath = String(ctx.req.url || "").split("?")[0];
    console.log(`${ctx.req.method} ${routePath} ${res.statusCode} ${Date.now() - started}ms`);
  });
  // no return -> pass through
});

// (2) Body reader: for JSON-bodied requests populate req.body via readBody.
// Throws-as-response: returns a response object to short-circuit the chain.
router.use(async function readJsonBody(ctx) {
  const { req } = ctx;
  const method = String(req.method || "GET").toUpperCase();
  if (method !== "POST" && method !== "PUT" && method !== "DELETE") {
    return; // pass through
  }
  const contentType = String((req.headers && req.headers["content-type"]) || "");
  if (contentType.indexOf("application/json") === -1) {
    return;
  }
  try {
    const parsed = await readBody(req, { limit: BODY_LIMIT });
    req.body = parsed && typeof parsed === "object" && "raw" in parsed ? parsed.raw : parsed;
  } catch (err) {
    if (err && typeof err.statusCode === "number") {
      return { status: err.statusCode, body: { error: errorText(err, "bad request") } };
    }
    return { status: 400, body: { error: "invalid JSON body" } };
  }
});

/* ------------------------------------------------------------------ */
/* API routes                                                          */
/* ------------------------------------------------------------------ */

router.add("GET", "/api/healthz", () => {
  return { status: 200, body: { ok: true, events: store.count() } };
});

router.add("GET", "/api/events", () => {
  return { status: 200, body: sortEventsDesc(store.all()) };
});

router.add("POST", "/api/events", ({ body }) => {
  const check = checkValidation(validateEvent(body, { partial: false }));
  if (!check.ok) {
    return badRequest(check.errors);
  }
  const value = check.value;
  if (!value.id) value.id = "e" + crypto.randomBytes(6).toString("hex");
  const created = store.add(value);
  return { status: 201, body: created || value };
});

router.add("GET", "/api/events/:id", ({ params }) => {
  const event = store.get(params.id);
  if (!event) {
    return notFound();
  }
  return { status: 200, body: event };
});

router.add("PUT", "/api/events/:id", ({ params, body }) => {
  const existing = store.get(params.id);
  if (!existing) {
    return notFound();
  }
  const check = checkValidation(validateEvent(body, { partial: true }));
  if (!check.ok) {
    return badRequest(check.errors);
  }
  const merged = Object.assign({}, existing, check.value);
  merged.id = params.id;
  const updated = store.update(params.id, merged);
  return { status: 200, body: updated || merged };
});

router.add("DELETE", "/api/events/:id", ({ params }) => {
  const removed = store.remove(params.id);
  if (!removed) {
    return notFound();
  }
  return { status: 204 };
});

router.add("GET", "/api/stats", () => {
  const events = store.all();
  const tagSet = new Set();
  let first = null;
  let last = null;
  for (const event of events) {
    if (event && Array.isArray(event.tags)) {
      for (const tag of event.tags) {
        if (typeof tag === "string" && tag) tagSet.add(tag);
      }
    }
    if (event && typeof event.date === "string" && event.date) {
      if (first === null || event.date < first) first = event.date;
      if (last === null || event.date > last) last = event.date;
    }
  }
  return {
    status: 200,
    body: { total: events.length, tags: Array.from(tagSet).sort(), first, last },
  };
});

/* ------------------------------------------------------------------ */
/* Request pipeline                                                    */
/* ------------------------------------------------------------------ */

// Serialize a router response object onto the raw HTTP response.
function writeResponse(res, out) {
  if (!out || res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const status = typeof out.status === "number" ? out.status : 200;
  const headers = Object.assign({ "Cache-Control": "no-store" }, out.headers);
  let body = out.body;
  if (body === undefined || body === null) {
    if (status === 204) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    body = "";
  } else if (typeof body === "string" || Buffer.isBuffer(body)) {
    // as-is
  } else {
    if (!headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    body = JSON.stringify(body);
  }
  if (headers["Content-Length"] === undefined && body !== undefined) {
    headers["Content-Length"] = Buffer.byteLength(body);
  }
  res.writeHead(status, headers);
  res.end(body);
}

async function handleRequest(req, res) {
  try {
    const routed = await router.handle(req, res);
    if (routed) {
      writeResponse(res, routed);
      return;
    }
    const served = await statics.handle(req, res);
    if (served) {
      writeResponse(res, served);
      return;
    }
    writeResponse(res, notFound());
  } catch (err) {
    if (err && typeof err.statusCode === "number") {
      writeResponse(res, { status: err.statusCode, body: { error: errorText(err, "bad request") } });
      return;
    }
    console.error("[chronofold] handler error:", err);
    writeResponse(res, { status: 500, body: { error: "internal" } });
  }
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error("[chronofold] fatal request error:", err);
    try {
      writeResponse(res, { status: 500, body: { error: "internal" } });
    } catch (respondErr) {
      console.error("[chronofold] failed to send error response:", respondErr);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Process lifecycle                                                   */
/* ------------------------------------------------------------------ */

// Log and continue — never crash on stray rejections.
process.on("unhandledRejection", (reason) => {
  console.error("[chronofold] unhandled rejection:", reason);
});

server.listen(PORT, HOST, () => {
  console.log(`chronofold api listening on :${PORT}`);
});

// Graceful shutdown: the store was created with installSignals:true (it
// flushes on signals); here we also stop accepting connections on SIGTERM.
process.on("SIGTERM", handler);
process.on("SIGINT", handler);

function handler(signal) {
  console.log(`[chronofold] ${signal} received, shutting down`);
  server.close(() => process.exit(0));
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  setTimeout(() => process.exit(0), 3000).unref();
}
