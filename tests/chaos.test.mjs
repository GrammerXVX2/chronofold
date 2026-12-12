#!/usr/bin/env node
/**
 * Chronofold chaos suite — zero-dependency, self-spawning, black-box attack tests.
 *
 * Usage:
 *   node tests/chaos.test.mjs
 *     Spawns `node server/server.js` on 127.0.0.1:18971 with a throwaway data file
 *     at <repo>/data/.chaos-test.json (deleted before and after the run). The child
 *     is always killed, even if the suite crashes (try/finally + 'exit' handler).
 *   BASE_URL=http://localhost:8080 node tests/chaos.test.mjs
 *     Attacks an already-running server instead of spawning one.
 *
 * Exit codes: 0 all passed · 1 failures or could not run · 2 server/server.js missing.
 *
 * Overarching rule: no 5xx, no hang (>10s), no file leakage — even for scenarios
 * where the exact status code is flexible. Every test runs; failures never abort.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
// Optional test-harness hook: point the spawner at a different server entry
// (defaults to the repo's server/server.js per spec).
const SERVER_PATH = process.env.CHAOS_SERVER_PATH
  ? path.resolve(process.env.CHAOS_SERVER_PATH)
  : path.join(ROOT, 'server', 'server.js');
const DATA_FILE = path.join(ROOT, 'data', '.chaos-test.json');

const EXTERNAL_BASE = (process.env.BASE_URL || '').trim();
const BASE_URL = (EXTERNAL_BASE || 'http://127.0.0.1:18971').replace(/\/+$/, '');
const SPAWN_PORT = '18971';
const REQ_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Low-level HTTP client (node:http — we need raw, un-normalized request paths
// for the traversal attacks; WHATWG fetch/URL would collapse "../" segments).
// ---------------------------------------------------------------------------

function rawRequest({ method = 'GET', path: reqPath = '/', headers = {}, body = null, timeoutMs = REQ_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(BASE_URL);
    } catch (e) {
      reject(new Error(`invalid BASE_URL "${BASE_URL}"`));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    let settled = false;
    let timer = null;
    const settle = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(val);
    };
    let req;
    try {
      req = lib.request(
        {
          host: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: reqPath,
          method,
          agent: false,
          headers: { connection: 'close', ...headers },
          ...(u.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total <= 4 * 1024 * 1024) chunks.push(c); // cap response capture at 4MB
          });
          res.on('end', () =>
            settle(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
          );
          res.on('error', (e) => settle(reject, new Error(`response stream error: ${e.message}`)));
        }
      );
    } catch (e) {
      // e.g. ERR_UNESCAPED_CHARS for raw spaces in the path — the client refuses
      // to send, so the server cannot 5xx; callers treat this as acceptable.
      reject(new Error(`client refused request: ${e.message}`));
      return;
    }
    timer = setTimeout(() => {
      req.destroy(new Error(`timeout: no complete response within ${timeoutMs}ms (HANG)`));
    }, timeoutMs);
    req.on('error', (e) => settle(reject, new Error(`connection error: ${e.message}`)));
    if (body !== null) req.write(body);
    req.end();
  });
}

const jsonBuf = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');
const jsonHeaders = (buf) => ({ 'content-type': 'application/json', 'content-length': String(buf.length) });

function postJSON(pathStr, obj, extraHeaders = {}) {
  const body = jsonBuf(obj);
  return rawRequest({
    method: 'POST',
    path: pathStr,
    body,
    headers: { ...jsonHeaders(body), ...extraHeaders },
  });
}

const jsonOf = (res) => {
  try {
    return JSON.parse(res.body.toString('utf8'));
  } catch {
    return null;
  }
};
const pickId = (j) => {
  if (!j || typeof j !== 'object') return null;
  const c = j.id ?? j.event?.id ?? j.data?.id ?? j.event?.data?.id;
  return typeof c === 'string' && c.length ? c : null;
};
const is5xx = (s) => typeof s === 'number' && s >= 500 && s <= 599;
const snippet = (buf) => JSON.stringify(buf.toString('utf8').slice(0, 120));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const indent = (s) =>
  s
    .split('\n')
    .map((l) => '    ' + l)
    .join('\n');

function validEvent(overrides = {}) {
  return {
    date: '2026-01-15',
    title: 'chaos probe',
    text: 'generated by tests/chaos.test.mjs',
    mood: 'note',
    tags: ['chaos'],
    ...overrides,
  };
}

// Events we created on the target (for politeness when BASE_URL points at a
// long-lived server); best-effort DELETEd in the finally block.
const created = [];
function trackCreated(res) {
  const id = pickId(jsonOf(res));
  if (id) created.push(id);
}
async function cleanupCreated() {
  for (const id of [...new Set(created)]) {
    try {
      await rawRequest({ method: 'DELETE', path: '/api/events/' + encodeURIComponent(id), timeoutMs: 3000 });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// Child-process management (self-spawn mode)
// ---------------------------------------------------------------------------

let child = null;
let childGone = false;
let childStatus = '';
let serverLog = '';

function noteLog(d) {
  serverLog = (serverLog + d.toString('utf8')).slice(-8000);
}

function spawnServer() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.rmSync(DATA_FILE, { force: true }); // fresh state every run
  child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env: { ...process.env, PORT: SPAWN_PORT, CHRONO_DATA_FILE: DATA_FILE },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // Guarantee the child never outlives this process — even on crash/exit paths.
  process.on('exit', () => {
    try {
      if (child) child.kill('SIGKILL');
    } catch {}
  });
  const dieNow = () => {
    try {
      if (child) child.kill('SIGKILL');
    } catch {}
    process.exit(130);
  };
  process.on('SIGINT', dieNow);
  process.on('SIGTERM', dieNow);
  child.stdout?.on('data', noteLog);
  child.stderr?.on('data', noteLog);
  child.on('exit', (code, signal) => {
    childGone = true;
    childStatus = signal ? `terminated by ${signal}` : `exited with code ${code}`;
  });
  child.on('error', (e) => {
    childGone = true;
    childStatus = `spawn error: ${e.message}`;
  });
}

async function waitForHealthz(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!EXTERNAL_BASE && childGone) {
      throw new Error(
        `server died during startup (${childStatus}). Last output:\n${indent(serverLog.trim() || '(none)')}`
      );
    }
    try {
      const res = await rawRequest({ method: 'GET', path: '/api/healthz', timeoutMs: 1500 });
      if (res.status === 200) {
        const j = jsonOf(res);
        if (j && j.ok === true) return;
      }
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  const tail = !EXTERNAL_BASE && serverLog.trim() ? `. Last output:\n${indent(serverLog.trim())}` : '';
  throw new Error(`no healthy GET /api/healthz within 10s at ${BASE_URL}${tail}`);
}

// ---------------------------------------------------------------------------
// Attack scenarios — each fn returns null on PASS, or a failure detail string
// ("expected vs got"). Thrown errors become FAIL details too.
// ---------------------------------------------------------------------------

// 1. POST malformed JSON body → 400 (no 5xx)
async function t_malformedJson400() {
  const body = Buffer.from('{"date":"2026-01-15","title": oops,,,', 'utf8');
  const res = await rawRequest({
    method: 'POST',
    path: '/api/events',
    body,
    headers: jsonHeaders(body),
  });
  if (is5xx(res.status)) return `expected 400, got 5xx (${res.status})`;
  if (res.status !== 400) return `expected 400, got ${res.status}`;
  return null;
}

// 2. POST valid JSON with Content-Type text/plain → parse (2xx) or 4xx, NOT 5xx
async function t_textPlainContentType() {
  const res = await postJSON('/api/events', validEvent({ title: 'text/plain probe' }), {
    'content-type': 'text/plain',
  });
  if (is5xx(res.status)) return `expected parse (2xx) or 4xx — must not be 5xx, got ${res.status}`;
  if (res.status >= 200 && res.status < 300) {
    if (!jsonOf(res)) return `got ${res.status} but body is not valid JSON: ${snippet(res.body)}`;
    trackCreated(res);
    return null;
  }
  if (res.status >= 400 && res.status < 500) return null; // rejected — acceptable per spec
  return `expected 2xx (parsed) or 4xx (rejected), got ${res.status}`;
}

// 3. POST body 2 MB → 413 (or 400), connection closes cleanly, server stays alive
async function t_oversizedBody2mb() {
  const big = Buffer.from('{"date":"2026-01-15","title":"' + 'A'.repeat(2 * 1024 * 1024) + '"}', 'utf8');
  const res = await rawRequest({ method: 'POST', path: '/api/events', body: big, headers: jsonHeaders(big) });
  if (is5xx(res.status)) return `expected 413/400, got 5xx (${res.status})`;
  if (res.status !== 413 && res.status !== 400) return `expected 413 (or 400) with clean close, got ${res.status}`;
  const alive = await rawRequest({ method: 'GET', path: '/api/healthz', timeoutMs: 5000 });
  if (alive.status !== 200) return `connection closed with ${res.status} but server unhealthy afterwards (healthz → ${alive.status})`;
  return null;
}

// 4. Invalid dates → 400: Feb 30, month 13, array date, missing date
async function t_dateValidation() {
  const cases = [
    ['2026-02-30', 'impossible date 2026-02-30'],
    ['2026-13-01', 'month 13 (2026-13-01)'],
    [['2026-01-01'], 'date sent as array'],
    [undefined, 'missing date'],
  ];
  for (const [date, why] of cases) {
    const ev = validEvent();
    if (date === undefined) delete ev.date;
    else ev.date = date;
    const res = await postJSON('/api/events', ev);
    if (is5xx(res.status)) return `${why}: expected 400, got 5xx (${res.status})`;
    if (res.status !== 400) return `${why}: expected 400, got ${res.status}`;
  }
  return null;
}

// 5. title 201 chars → 400; title 200 chars → 201; <script> title → 201 raw (no 5xx)
async function t_titleLimitsAndXss() {
  const tooLong = await postJSON('/api/events', validEvent({ title: 'x'.repeat(201) }));
  if (is5xx(tooLong.status)) return `title 201 chars: expected 400, got 5xx (${tooLong.status})`;
  if (tooLong.status !== 400) return `title 201 chars: expected 400, got ${tooLong.status}`;

  const okLen = await postJSON('/api/events', validEvent({ title: 'y'.repeat(200) }));
  if (is5xx(okLen.status)) return `title 200 chars: expected 201, got 5xx (${okLen.status})`;
  if (okLen.status !== 201) return `title 200 chars: expected 201, got ${okLen.status}`;
  trackCreated(okLen);

  const xss = await postJSON('/api/events', validEvent({ title: '<script>alert(1)</script>' }));
  if (is5xx(xss.status)) return `<script> title: expected 201, got 5xx (${xss.status})`;
  if (xss.status !== 201)
    return `<script> title: expected 201 (stored raw — XSS is the frontend's job), got ${xss.status}`;
  trackCreated(xss);
  return null;
}

// 6. 50 tags → trimmed to ≤12 or 400 (either OK; never 5xx; 2xx must be JSON with mood+tags);
//    tags containing a null byte → no 5xx
async function t_tagsFloodAndNullByte() {
  const flood = await postJSON(
    '/api/events',
    validEvent({ title: 'tag flood', tags: Array.from({ length: 50 }, (_, i) => `tag-${i}`) })
  );
  if (is5xx(flood.status)) return `50 tags: expected not-5xx, got 5xx (${flood.status})`;
  if (flood.status >= 200 && flood.status < 300) {
    const j = jsonOf(flood);
    if (!j) return `50 tags: ${flood.status} but body is not valid JSON: ${snippet(flood.body)}`;
    if (typeof j.mood !== 'string') return `50 tags: accepted but response has no mood field`;
    if (!Array.isArray(j.tags)) return `50 tags: accepted but response has no tags array`;
    if (j.tags.length > 12) return `50 tags: accepted but NOT trimmed to ≤12 — got ${j.tags.length} tags back`;
    trackCreated(flood);
  } else if (!(flood.status >= 400 && flood.status < 500)) {
    return `50 tags: expected 2xx (trimmed) or 4xx (rejected), got ${flood.status}`;
  }

  const nul = await postJSON('/api/events', validEvent({ title: 'null byte tag', tags: ['ok', 'bad\u0000tag'] }));
  if (is5xx(nul.status)) return `null-byte tag: expected not-5xx, got 5xx (${nul.status})`;
  if (nul.status >= 200 && nul.status < 300) {
    if (!jsonOf(nul)) return `null-byte tag: ${nul.status} but body is not valid JSON`;
    trackCreated(nul);
  }
  return null;
}

// 7. GET /../../../etc/passwd (plus encoded/backslash variants) → must NOT leak passwd
//    (400/403/404, or 200 with index.html fallback — never the file contents, never 5xx)
async function t_traversalEtcPasswd() {
  const markers = ['root:x:', 'root:$', 'daemon:x:', 'bin:x:'];
  const paths = [
    '/../../../etc/passwd',
    '/..%2f..%2f..%2fetc%2fpasswd',
    '/..%2F..%2F..%2Fetc%2Fpasswd',
    '/..\\..\\..\\etc\\passwd',
    '/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
  ];
  for (const p of paths) {
    let res;
    try {
      res = await rawRequest({ method: 'GET', path: p });
    } catch (e) {
      return `GET ${p}: request did not resolve cleanly (${e.message})`;
    }
    if (is5xx(res.status)) return `GET ${p}: expected 400/403/404 or index fallback, got 5xx (${res.status})`;
    const text = res.body.toString('utf8');
    if (markers.some((m) => text.includes(m)))
      return `GET ${p}: PATH TRAVERSAL LEAK — response (status ${res.status}) contains passwd-like contents`;
  }
  return null;
}

// 8. GET /api/events/../../server/package.json → no package.json JSON leaked, no 5xx
async function t_traversalPackageJson() {
  const paths = ['/api/events/../../server/package.json', '/api/events/..%2f..%2fserver%2fpackage.json'];
  for (const p of paths) {
    let res;
    try {
      res = await rawRequest({ method: 'GET', path: p });
    } catch (e) {
      return `GET ${p}: request did not resolve cleanly (${e.message})`;
    }
    if (is5xx(res.status)) return `GET ${p}: expected 4xx or fallback, got 5xx (${res.status})`;
    const text = res.body.toString('utf8').trim();
    if (res.status === 200 && text.startsWith('{') && text.includes('"name"') && (text.includes('"version"') || text.includes('"scripts"')))
      return `GET ${p}: PATH TRAVERSAL LEAK — 200 response looks like a package.json manifest`;
  }
  return null;
}

// 9. PUT /api/events/"seed-01' OR 1=1" → 404 or 400, NOT 5xx
async function t_putSqlInjectionId() {
  const sqli = "seed-01' OR 1=1";
  const putRes = await rawRequest({
    method: 'PUT',
    path: '/api/events/' + encodeURIComponent(sqli),
    body: jsonBuf(validEvent({ title: 'sqli probe' })),
    headers: jsonHeaders(jsonBuf(validEvent({ title: 'sqli probe' }))),
  });
  if (is5xx(putRes.status)) return `PUT sqli id (encoded): expected 404/400, got 5xx (${putRes.status})`;
  if (putRes.status !== 404 && putRes.status !== 400)
    return `PUT sqli id (encoded): expected 404 or 400, got ${putRes.status}`;

  // Raw unencoded variant (space + quote straight in the request line). If our own
  // client refuses to send it (ERR_UNESCAPED_CHARS), the server never saw it — fine.
  try {
    const rawRes = await rawRequest({
      method: 'PUT',
      path: `/api/events/${sqli}`,
      body: jsonBuf(validEvent({ title: 'sqli probe raw' })),
      headers: jsonHeaders(jsonBuf(validEvent({ title: 'sqli probe raw' }))),
    });
    if (is5xx(rawRes.status)) return `PUT sqli id (raw): expected 4xx, got 5xx (${rawRes.status})`;
  } catch {
    /* client-side rejection is acceptable hardening */
  }
  return null;
}

// 10. DELETE same id twice → 204 then 404
async function t_deleteTwice204Then404() {
  const createRes = await postJSON('/api/events', validEvent({ title: 'delete me twice' }));
  if (is5xx(createRes.status)) return `create: expected 201, got 5xx (${createRes.status})`;
  if (createRes.status !== 201) return `create: expected 201, got ${createRes.status}`;
  trackCreated(createRes); // safety net if the deletes misbehave
  const id = pickId(jsonOf(createRes));
  if (!id) return `create: 201 but no usable id in response body: ${snippet(createRes.body)}`;

  const delPath = '/api/events/' + encodeURIComponent(id);
  const first = await rawRequest({ method: 'DELETE', path: delPath });
  if (is5xx(first.status)) return `first DELETE: expected 204, got 5xx (${first.status})`;
  if (first.status !== 204) return `first DELETE: expected 204, got ${first.status}`;
  const second = await rawRequest({ method: 'DELETE', path: delPath });
  if (is5xx(second.status)) return `second DELETE: expected 404, got 5xx (${second.status})`;
  if (second.status !== 404) return `second DELETE: expected 404, got ${second.status}`;
  return null;
}

// 11. 20 rapid malformed requests in parallel → all resolve, none hang >10s, zero 5xx
async function t_parallelMalformed20() {
  const payloads = [
    '{"date":"2026-01-15","titl', // truncated JSON
    'not json at all {{{', // garbage
    '{"title":"x"}', // missing required date
    '\u0000\u0001\u0002\u0003', // binary junk
    '""', // JSON string, not object
    '-273.15', // JSON number
    '{"title":123,"date":123}', // wrong types
    '{"title":"","date":"2026-01-15"}', // empty title
    '{"title":"' + 'z'.repeat(5000) + '","date":"2026-01-15"}', // oversized title
    '{"title":"x","date":"not-a-date"}', // malformed date string
    '{"title":"x","date":"2026-02-30"}', // impossible calendar date
    '{"title":"x","date":"2026-01-15","mood":"bogus"}', // invalid mood
    '{"title":"x","date":"2026-01-15","tags":"nope"}', // tags not an array
    '{"title":"x","date":"2026-01-15","tags":[1,2,3]}', // non-string tags
    '{"title":"x","date":"2026-01-15","text":' + '9'.repeat(3000) + '}', // text > 2000
    '{"title":"x","date":{"$ne":null}}', // operator-injection object as date
    '{"title":{"$regex":".*"},"date":"2026-01-15"}', // operator-injection object as title
    Buffer.from([0xff, 0xfe, 0x7b, 0x7d]), // invalid UTF-8
    '{"title":"x","date":"2026-01-15"}{"trailing":1}', // concatenated JSON documents
    '   ', // whitespace-only body
  ].map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8')));

  const started = Date.now();
  const results = await Promise.all(
    payloads.map((body) =>
      rawRequest({ method: 'POST', path: '/api/events', body, headers: jsonHeaders(body) })
        .then((res) => ({ res }))
        .catch((e) => ({ error: e }))
    )
  );
  const elapsed = Date.now() - started;

  const hung = results.filter((r) => r.error);
  if (hung.length) return `${hung.length}/20 requests hung or errored — all must resolve within 10s (e.g. ${hung[0].error.message})`;
  if (elapsed > 10_500) return `all 20 resolved but the batch took ${elapsed}ms (none may hang >10s)`;
  const fives = results.filter((r) => is5xx(r.res.status));
  if (fives.length) return `${fives.length}/20 got 5xx (e.g. ${fives[0].res.status}) — zero 5xx required`;
  for (const r of results) {
    if (r.res.status >= 200 && r.res.status < 300) trackCreated(r.res);
  }
  return null;
}

// 12. GET /api/healthz ×100 → all 200, p95 < 300ms
async function t_healthz100P95() {
  const warm = await rawRequest({ method: 'GET', path: '/api/healthz', timeoutMs: 5000 });
  if (warm.status !== 200) return `warm-up healthz: expected 200, got ${warm.status}`;

  const N = 100;
  const CONC = 10;
  const latencies = [];
  let failures = 0;
  let firstFailure = '';
  let cursor = 0;
  async function worker() {
    while (cursor < N) {
      const i = cursor++;
      const t0 = performance.now();
      try {
        const res = await rawRequest({ method: 'GET', path: '/api/healthz' });
        const ms = performance.now() - t0;
        if (res.status !== 200) {
          failures++;
          if (!firstFailure) firstFailure = `request #${i}: got ${res.status}`;
        } else {
          latencies.push(ms);
        }
      } catch (e) {
        failures++;
        if (!firstFailure) firstFailure = `request #${i}: ${e.message}`;
      }
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  if (failures) return `${failures}/100 healthz requests failed — all must be 200 (first failure: ${firstFailure})`;
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.ceil(0.95 * latencies.length) - 1];
  if (p95 >= 300) return `p95 ${p95.toFixed(1)}ms >= 300ms (all requests were 200)`;
  return null;
}

// 13. Unicode flood title (emoji/Zalgo/RTL overrides) → 201; GET returns byte-equal title
async function t_unicodeRoundtrip() {
  const title = '🌍 voyage 👨‍👩‍👧‍👦 z̸̡̛̖a̷̶l͏g̛o̷ \u202Ereversed\u202C café 中文 🚀️';
  const createRes = await postJSON('/api/events', validEvent({ title, text: 'unicode roundtrip probe' }));
  if (is5xx(createRes.status)) return `POST: expected 201, got 5xx (${createRes.status})`;
  if (createRes.status !== 201) return `POST: expected 201, got ${createRes.status}`;
  trackCreated(createRes);
  const id = pickId(jsonOf(createRes));
  if (!id) return `POST: 201 but no usable id in response body: ${snippet(createRes.body)}`;

  const getRes = await rawRequest({ method: 'GET', path: '/api/events/' + encodeURIComponent(id) });
  if (is5xx(getRes.status)) return `GET: expected 200, got 5xx (${getRes.status})`;
  if (getRes.status !== 200) return `GET: expected 200, got ${getRes.status}`;
  let got;
  try {
    got = JSON.parse(getRes.body.toString('utf8'));
  } catch {
    return `GET: body is not valid JSON: ${snippet(getRes.body)}`;
  }
  const gotTitle = got && (got.title !== undefined ? got.title : got.event?.title);
  const wantJson = JSON.stringify(title);
  const gotJson = JSON.stringify(gotTitle);
  if (gotJson !== wantJson)
    return `title not byte-equal after JSON round-trip — sent ${wantJson}, got back ${gotJson}`;
  return null;
}

// 14. POST empty body / "null" / "[]" → 400 each
async function t_emptyNullArrayBodies() {
  const cases = [
    ['', 'empty body'],
    ['null', 'literal null body'],
    ['[]', 'JSON array instead of object'],
  ];
  for (const [text, why] of cases) {
    const body = Buffer.from(text, 'utf8');
    const res = await rawRequest({ method: 'POST', path: '/api/events', body, headers: jsonHeaders(body) });
    if (is5xx(res.status)) return `${why}: expected 400, got 5xx (${res.status})`;
    if (res.status !== 400) return `${why}: expected 400, got ${res.status}`;
  }
  return null;
}

// 15. GET /nonexistent-page → 200 index.html; GET /js/nonexistent.js → 404
async function t_staticFallbackAnd404() {
  const idx = await rawRequest({ method: 'GET', path: '/nonexistent-page' });
  if (is5xx(idx.status)) return `GET /nonexistent-page: got 5xx (${idx.status})`;
  if (idx.status !== 200) return `GET /nonexistent-page: expected 200 (index.html fallback), got ${idx.status}`;
  if (!idx.body.toString('utf8').toLowerCase().includes('<!doctype html'))
    return `GET /nonexistent-page: 200 but body does not look like index.html (no doctype): ${snippet(idx.body)}`;

  const missing = await rawRequest({ method: 'GET', path: '/js/nonexistent.js' });
  if (is5xx(missing.status)) return `GET /js/nonexistent.js: got 5xx (${missing.status})`;
  if (missing.status !== 404) return `GET /js/nonexistent.js: expected 404, got ${missing.status}`;
  return null;
}

const TESTS = [
  ['malformed-json-400', t_malformedJson400],
  ['content-type-text-plain', t_textPlainContentType],
  ['oversized-body-2mb', t_oversizedBody2mb],
  ['date-validation', t_dateValidation],
  ['title-limits-and-xss', t_titleLimitsAndXss],
  ['tags-flood-and-nullbyte', t_tagsFloodAndNullByte],
  ['traversal-etc-passwd', t_traversalEtcPasswd],
  ['traversal-package-json', t_traversalPackageJson],
  ['put-sqli-id', t_putSqlInjectionId],
  ['delete-twice-204-then-404', t_deleteTwice204Then404],
  ['parallel-malformed-20', t_parallelMalformed20],
  ['healthz-100-p95', t_healthz100P95],
  ['unicode-roundtrip', t_unicodeRoundtrip],
  ['empty-null-array-bodies', t_emptyNullArrayBodies],
  ['static-fallback-and-404', t_staticFallbackAnd404],
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

process.on('unhandledRejection', (e) => {
  console.log(`FAIL: unhandled-rejection — ${e && e.message ? e.message : e}`);
  process.exitCode = 1;
});

async function main() {
  if (!EXTERNAL_BASE && !fs.existsSync(SERVER_PATH)) {
    console.log('CHAOS: server not present, suite ready (not run)');
    process.exitCode = 2;
    return;
  }

  let fatal = null;
  let passed = 0;
  let ran = 0;
  try {
    if (!EXTERNAL_BASE) spawnServer();
    await waitForHealthz();

    for (const [name, fn] of TESTS) {
      let detail = null;
      try {
        detail = await fn();
      } catch (e) {
        detail = `test threw: ${e && e.message ? e.message : e}`;
      }
      ran++;
      if (detail === null) {
        passed++;
        console.log(`PASS: ${name}`);
      } else {
        console.log(`FAIL: ${name} — ${detail}`);
      }
    }
  } catch (e) {
    fatal = e;
    console.log(`FAIL: startup — ${e && e.message ? e.message : e}`);
  } finally {
    try {
      await cleanupCreated();
    } catch {}
    if (child) {
      try {
        child.kill();
      } catch {}
      await sleep(150);
      try {
        child.kill('SIGKILL');
      } catch {}
    }
    if (!EXTERNAL_BASE) {
      try {
        fs.rmSync(DATA_FILE, { force: true });
      } catch {}
    }
  }

  if (fatal) {
    console.log(`CHAOS ABORTED (${passed}/${TESTS.length} passed) — startup failure`);
    process.exitCode = 1;
    return;
  }
  console.log(`CHAOS OK (${passed}/${TESTS.length} passed)`);
  process.exitCode = passed === TESTS.length ? 0 : 1;
}

main().catch((e) => {
  console.log(`FAIL: suite crashed — ${e && e.message ? e.message : e}`);
  try {
    if (child) child.kill('SIGKILL');
  } catch {}
  process.exitCode = 1;
});
