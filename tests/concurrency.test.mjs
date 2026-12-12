#!/usr/bin/env node
/*
 * Chronofold — concurrency & persistence torture suite (tests/concurrency.test.mjs).
 *
 * Zero-dependency ESM script (Node 20+). Hammers the Chronofold API
 * (server/server.js) with parallel load and hostile process kills:
 *
 *   1. STORM-WRITES       50 parallel POSTs -> all 201, +50 events, all titles
 *                         present, zero duplicate ids
 *   2. RACE-UPDATE        30 parallel PUTs on one event -> no 5xx (400/409
 *                         tolerated), final title is a successful write, and
 *                         the JSON DB file on disk still parses
 *   3. DELETE-RACE        20 DELETEs + 20 PUTs racing on the same ids at the
 *                         same instant -> no 5xx, no hang, and afterwards every
 *                         id is either fully present or fully absent
 *   4. RESTART-DURABILITY 10 events, 1.5s debounce flush, SIGKILL, respawn on
 *                         the same port + data file -> all 10 intact
 *   5. CRASH-MIDWRITE     POST storm force-killed ~200ms in, respawn -> server
 *                         healthy AND (data file parses OR a .corrupt-* backup
 *                         of the corrupt file exists)
 *   6. DEBOUNCE-SWEEP     5 rapid POSTs -> 1.2s later all 5 are in the JSON
 *                         file on disk (read directly, not via the API)
 *
 * Modes:
 *   - BASE_URL unset (default): the suite spawns `node server/server.js` itself
 *     with PORT=18973 and CHRONO_DATA_FILE=<repo>/data/.conc-test.json. It
 *     deletes that data file (and stale .conc-test.json.corrupt-* leftovers)
 *     before the run and kills the child in a finally block. Scenarios 4 and 5
 *     run, because the suite owns the process.
 *   - BASE_URL=<url>: attach to an already-running server. No spawn/kill;
 *     scenarios 4 and 5 are SKIPped with a reason (the suite does not own the
 *     process). Set CHRONO_DATA_FILE too to enable the on-disk checks in
 *     scenarios 2 and 6.
 *
 * Output: one "PASS/SKIP/FAIL: <name> — <detail>" line per scenario, then
 * "CONCURRENCY OK (P pass / S skip / F fail)". Exit code 0 iff F == 0, 1 on any
 * failure, and 2 (with a dedicated message) when server/server.js is missing.
 * Every scenario runs regardless of earlier failures.
 *
 * Usage:
 *   node tests/concurrency.test.mjs
 *   BASE_URL=http://127.0.0.1:8080 CHRONO_DATA_FILE=/path/events.json \
 *     node tests/concurrency.test.mjs
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Paths & run mode
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const SERVER_PATH = path.join(REPO_ROOT, "server", "server.js");
const DATA_DIR = path.join(REPO_ROOT, "data");
const DATA_FILE = path.join(DATA_DIR, ".conc-test.json");
const DATA_BASENAME = path.basename(DATA_FILE);

const SELF_PORT = 18973;
const SELF_BASE_URL = `http://127.0.0.1:${SELF_PORT}`;
const RAW_BASE_URL = (process.env.BASE_URL || "").trim().replace(/\/+$/, "");
const OWNS_SERVER = RAW_BASE_URL === ""; // BASE_URL unset -> spawn our own server
const BASE_URL = OWNS_SERVER ? SELF_BASE_URL : RAW_BASE_URL;
// On-disk checks need a data file path: always known in self-spawn mode,
// taken from CHRONO_DATA_FILE when attaching to an external server.
const KNOWN_DATA_FILE = OWNS_SERVER
  ? DATA_FILE
  : ((process.env.CHRONO_DATA_FILE || "").trim() || null);

const WATCHDOG_MS = 240000; // last-resort guard so the suite can never hang

// ---------------------------------------------------------------------------
// Result accounting & output contract
// ---------------------------------------------------------------------------

const results = [];
let finished = false;
let watchdog = null;

function oneLine(s) {
  return String(s).replace(/\s+/g, " ").trim().slice(0, 400);
}

function record(name, status, detail) {
  results.push({ name, status });
  console.log(`${status}: ${name} — ${oneLine(detail)}`);
}

function countOf(status) {
  return results.reduce((n, r) => (r.status === status ? n + 1 : n), 0);
}

function finish() {
  if (finished) {
    return;
  }
  finished = true;
  if (watchdog) {
    clearTimeout(watchdog);
    watchdog = null;
  }
  console.log(
    `CONCURRENCY OK (${countOf("PASS")} pass / ${countOf("SKIP")} skip / ${countOf("FAIL")} fail)`
  );
  process.exitCode = countOf("FAIL") === 0 ? 0 : 1;
}

function onWatchdog() {
  try {
    if (child) child.kill("SIGKILL");
  } catch {
    /* best effort */
  }
  console.log("FAIL: WATCHDOG — suite exceeded 240s; forcing exit");
  console.log(
    `CONCURRENCY OK (${countOf("PASS")} pass / ${countOf("SKIP")} skip / ${countOf("FAIL") + 1} fail)`
  );
  process.exit(1);
}

function hardCrash(kind, e) {
  try {
    if (child) child.kill("SIGKILL");
  } catch {
    /* best effort */
  }
  console.log(`FAIL: ${kind} — ${oneLine((e && e.message) || String(e))}`);
  console.log(
    `CONCURRENCY OK (${countOf("PASS")} pass / ${countOf("SKIP")} skip / ${countOf("FAIL") + 1} fail)`
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// HTTP helpers (every request carries an abort deadline: the suite must
// never hang on a wedged server)
// ---------------------------------------------------------------------------

async function api(method, p, body, timeoutMs = 10000) {
  try {
    const res = await fetch(BASE_URL + p, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text(); // always drain the body
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  } catch (error) {
    return { status: 0, json: null, text: "", error };
  }
}

function netDesc(r) {
  const e = r && r.error;
  return `network error (${e ? `${e.name || "Error"}: ${e.message}` : "unknown"})`;
}

function describeStatuses(list) {
  const tally = new Map();
  for (const r of list) {
    const key = r.error ? netDesc(r) : `HTTP ${r.status}`;
    tally.set(key, (tally.get(key) || 0) + 1);
  }
  return [...tally.entries()].map(([k, n]) => `${k} x${n}`).join(", ");
}

async function getEvents() {
  const r = await api("GET", "/api/events");
  if (r.error) throw new Error(`GET /api/events -> ${netDesc(r)}`);
  if (r.status !== 200) throw new Error(`GET /api/events -> HTTP ${r.status}`);
  const body = r.json;
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.events)) return body.events;
  throw new Error("GET /api/events returned a body that is neither an array nor {events:[...]}");
}

function makeEvent(title) {
  return {
    date: "2026-12-12",
    title,
    text: `concurrency torture event: ${title}`,
    mood: "note",
    tags: ["conc-test"],
  };
}

async function createEvent(title) {
  const r = await api("POST", "/api/events", makeEvent(title));
  if (r.error) throw new Error(`POST /api/events (${title}) -> ${netDesc(r)}`);
  if (r.status !== 200 && r.status !== 201) {
    throw new Error(`POST /api/events (${title}) -> HTTP ${r.status}`);
  }
  const j = r.json;
  const id =
    j && typeof j === "object"
      ? typeof j.id === "string"
        ? j.id
        : j.event && typeof j.event.id === "string"
          ? j.event.id
          : null
      : null;
  if (id) return { id };
  // Fallback: resolve the id by title from the list endpoint.
  const list = await getEvents();
  const matches = list.filter((e) => e && e.title === title && typeof e.id === "string");
  const last = matches[matches.length - 1];
  if (!last) {
    throw new Error(`could not resolve id for created event "${title}" (no id in POST response, not findable by title)`);
  }
  return { id: last.id };
}

function tallyIds(list) {
  const m = new Map();
  for (const e of list) {
    if (e && typeof e.id === "string") {
      m.set(e.id, (m.get(e.id) || 0) + 1);
    }
  }
  return m;
}

function newDuplicates(beforeTally, afterList) {
  const after = tallyIds(afterList);
  const dups = [];
  for (const [id, n] of after) {
    if (n > 1 && (beforeTally.get(id) || 0) < n) dups.push(`${id} x${n}`);
  }
  return dups;
}

// ---------------------------------------------------------------------------
// Server process management (self-spawn mode only)
// ---------------------------------------------------------------------------

let child = null;

function spawnChild() {
  const c = spawn(process.execPath, [SERVER_PATH], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(SELF_PORT), CHRONO_DATA_FILE: DATA_FILE },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let outTail = "";
  let errTail = "";
  c.stdout.on("data", (d) => {
    outTail = (outTail + d).slice(-4000);
  });
  c.stderr.on("data", (d) => {
    errTail = (errTail + d).slice(-4000);
  });
  c.logTail = () => `stdout: ${outTail.trim() || "(empty)"} | stderr: ${errTail.trim() || "(empty)"}`;
  return c;
}

async function killChild(c, signal = "SIGTERM") {
  if (!c || c.exitCode !== null || c.signalCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(escalate);
      resolve();
    };
    // If the signal is ignored, escalate to SIGKILL after 3s.
    const escalate = setTimeout(() => {
      if (c.exitCode !== null || c.signalCode !== null) {
        done();
        return;
      }
      try {
        c.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      setTimeout(done, 500);
    }, 3000);
    c.once("exit", done);
    try {
      c.kill(signal);
    } catch {
      done();
    }
  });
}

async function waitForHealthy(base, totalMs = 10000) {
  const deadline = Date.now() + totalMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/healthz`, { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) {
        let body = null;
        try {
          body = await res.json();
        } catch {
          body = null; // a plain 200 still means "up"
        }
        if (!body || body.ok === undefined || body.ok === true) return;
        lastErr = new Error("healthz reported ok=false");
      } else {
        lastErr = new Error(`healthz -> HTTP ${res.status}`);
      }
    } catch (e) {
      lastErr = e;
    }
    await sleep(150);
  }
  throw new Error(
    `server not healthy within ${totalMs}ms (last: ${lastErr ? lastErr.message : "no attempts"})`
  );
}

async function waitPortGone(base, maxMs = 4000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`${base}/api/healthz`, { signal: AbortSignal.timeout(800) });
    } catch {
      return true; // connection refused -> port released
    }
    await sleep(120);
  }
  return false; // still answering; carry on and let health-waiting handle it
}

// Remove the suite's data file plus stale .corrupt-* backups so scenario 5's
// backup assertion only ever sees artifacts from THIS run.
function scrubDataFiles() {
  let entries = [];
  try {
    entries = fs.readdirSync(DATA_DIR);
  } catch {
    return;
  }
  for (const name of entries) {
    const isTmp = name === `${DATA_BASENAME}.tmp`;
    const isMain = name === DATA_BASENAME;
    const isCorruptBackup = name.startsWith(`${DATA_BASENAME}.corrupt-`);
    if (!isTmp && !isMain && !isCorruptBackup) continue;
    const full = path.join(DATA_DIR, name);
    try {
      if (fs.statSync(full).isFile()) fs.rmSync(full, { force: true });
    } catch {
      /* ignore */
    }
  }
}

// Respawn the child if it died in a previous scenario (self-spawn mode only).
async function ensureAlive() {
  if (!OWNS_SERVER) return;
  if (child && child.exitCode === null && child.signalCode === null) return;
  child = spawnChild();
  await waitForHealthy(BASE_URL, 10000);
}

// ---------------------------------------------------------------------------
// Scenario 1: STORM-WRITES
// ---------------------------------------------------------------------------

async function scenarioStormWrites() {
  await ensureAlive();
  const beforeList = await getEvents();
  const beforeTally = tallyIds(beforeList);

  const responses = await Promise.all(
    Array.from({ length: 50 }, (_, i) => api("POST", "/api/events", makeEvent(`storm-${i}`)))
  );
  const bad = responses.filter((r) => r.error || r.status !== 201);
  if (bad.length > 0) {
    throw new Error(`${bad.length}/50 POSTs did not return 201: ${describeStatuses(bad)}`);
  }

  const afterList = await getEvents();
  const titles = new Set(afterList.map((e) => String((e || {}).title)));
  const missing = [];
  for (let i = 0; i < 50; i++) {
    if (!titles.has(`storm-${i}`)) missing.push(`storm-${i}`);
  }
  if (missing.length > 0) {
    throw new Error(`missing titles after storm: ${missing.join(", ")}`);
  }
  if (afterList.length - beforeList.length !== 50) {
    throw new Error(
      `event count went ${beforeList.length} -> ${afterList.length}, expected exactly +50`
    );
  }
  const dups = newDuplicates(beforeTally, afterList);
  if (dups.length > 0) {
    throw new Error(`duplicate ids after storm: ${dups.join(", ")}`);
  }
  const noId = afterList.filter((e) => !e || typeof e.id !== "string").length;
  record(
    "STORM-WRITES",
    "PASS",
    `50/50 parallel POSTs -> 201; events ${beforeList.length} -> ${afterList.length}; all 50 titles present; ids unique` +
      (noId > 0 ? ` (note: ${noId} events lack a string id)` : "")
  );
}

// ---------------------------------------------------------------------------
// Scenario 2: RACE-UPDATE
// ---------------------------------------------------------------------------

async function scenarioRaceUpdate() {
  await ensureAlive();
  const { id } = await createEvent("race-base");

  const putResults = await Promise.all(
    Array.from({ length: 30 }, (_, j) =>
      api("PUT", `/api/events/${encodeURIComponent(id)}`, { ...makeEvent(`race-${j}`), id })
    )
  );
  const okTitles = new Set();
  const hardFailures = [];
  for (let j = 0; j < 30; j++) {
    const r = putResults[j];
    if (r.error || r.status >= 500) {
      hardFailures.push(`race-${j}: ${r.error ? netDesc(r) : `HTTP ${r.status}`}`);
    } else if (r.status === 200) {
      okTitles.add(`race-${j}`);
    } else if (r.status !== 400 && r.status !== 409) {
      hardFailures.push(`race-${j}: HTTP ${r.status} (unexpected; only 200/400/409 allowed)`);
    }
  }
  if (hardFailures.length > 0) {
    throw new Error(
      `${hardFailures.length}/30 racing PUTs failed hard (5xx/network/unexpected status): ` +
        hardFailures.slice(0, 5).join("; ")
    );
  }
  if (okTitles.size === 0) {
    throw new Error("no racing PUT succeeded (0 x 200), so no write landed at all");
  }

  const finalList = await getEvents();
  const finalEvent = finalList.find((e) => e && e.id === id);
  if (!finalEvent) throw new Error("the event vanished from GET /api/events after the PUT race");
  if (!okTitles.has(String(finalEvent.title))) {
    throw new Error(
      `final title ${JSON.stringify(finalEvent.title)} is not one of the ${okTitles.size} ` +
        `successfully written titles (${[...okTitles].sort().join(", ").slice(0, 200)})`
    );
  }

  let diskNote = "disk parse check skipped (attach mode, CHRONO_DATA_FILE not set)";
  if (KNOWN_DATA_FILE) {
    await sleep(1200); // let the ~500ms debounced write-back land
    let raw = null;
    try {
      raw = fs.readFileSync(KNOWN_DATA_FILE, "utf8");
    } catch (e) {
      throw new Error(`could not read data file ${KNOWN_DATA_FILE}: ${e.message}`);
    }
    try {
      JSON.parse(raw);
      diskNote = `DB file on disk (${KNOWN_DATA_FILE}) parses as JSON`;
    } catch (e) {
      throw new Error(`DB file on disk (${KNOWN_DATA_FILE}) does not parse as JSON: ${e.message}`);
    }
  }

  const n200 = okTitles.size;
  const nTolerated = putResults.filter(
    (r) => !r.error && (r.status === 400 || r.status === 409)
  ).length;
  record(
    "RACE-UPDATE",
    "PASS",
    `30 parallel PUTs: ${n200} x200, ${nTolerated} tolerated (400/409), 0 x5xx; ` +
      `final title ${JSON.stringify(finalEvent.title)} is a successful write; ${diskNote}`
  );
}

// ---------------------------------------------------------------------------
// Scenario 3: DELETE-RACE
// ---------------------------------------------------------------------------

async function scenarioDeleteRace() {
  await ensureAlive();

  const created = await Promise.all(
    Array.from({ length: 20 }, (_, i) => createEvent(`dr-${i}`))
  );
  const ids = created.map((c) => c.id);

  // 20 DELETEs + 20 PUTs on the same ids, all in flight simultaneously.
  const ops = [];
  ids.forEach((id, i) => {
    ops.push(api("DELETE", `/api/events/${encodeURIComponent(id)}`, undefined, 10000));
    ops.push(api("PUT", `/api/events/${encodeURIComponent(id)}`, { ...makeEvent(`dr-upd-${i}`), id }, 10000));
  });
  const hung = await Promise.race([
    Promise.all(ops).then(() => false),
    sleep(25000).then(() => true),
  ]);
  if (hung) {
    throw new Error("hang detected: the DELETE+PUT wave did not settle within 25s");
  }
  const hard = ops.filter((r) => r.error || r.status >= 500);
  if (hard.length > 0) {
    throw new Error(`${hard.length}/40 racing ops returned 5xx or network errors: ${describeStatuses(hard)}`);
  }

  const events = await getEvents();
  const problems = [];
  ids.forEach((id, i) => {
    const matches = events.filter((e) => e && e.id === id);
    if (matches.length > 1) {
      problems.push(`${id}: ${matches.length} copies in the list`);
      return;
    }
    if (matches.length === 1) {
      const t = String(matches[0].title || "");
      if (t !== `dr-${i}` && t !== `dr-upd-${i}`) {
        problems.push(`${id}: half-applied write? title ${JSON.stringify(t)}`);
      }
    }
  });
  if (problems.length > 0) {
    throw new Error(`inconsistent state after race: ${problems.join("; ")}`);
  }
  record(
    "DELETE-RACE",
    "PASS",
    "40 concurrent DELETE+PUT ops settled, no 5xx, no hang; each of the 20 ids is fully present or fully absent"
  );
}

// ---------------------------------------------------------------------------
// Scenario 4: RESTART-DURABILITY (self-spawn mode only)
// ---------------------------------------------------------------------------

async function scenarioRestartDurability() {
  if (!OWNS_SERVER) {
    record(
      "RESTART-DURABILITY",
      "SKIP",
      "attach mode (BASE_URL set): the suite does not own the server process, so it cannot SIGKILL and respawn it"
    );
    return;
  }
  await ensureAlive();

  const created = await Promise.all(
    Array.from({ length: 10 }, (_, i) => createEvent(`dur-${i}`))
  );
  const ids = created.map((c) => c.id);

  await sleep(1500); // give the ~500ms debounced write-back time to flush

  const dying = child;
  child = null;
  await killChild(dying, "SIGKILL");
  await waitPortGone(BASE_URL);

  child = spawnChild();
  await waitForHealthy(BASE_URL, 10000);

  const events = await getEvents();
  const present = new Set(events.map((e) => e && e.id).filter(Boolean));
  const missing = ids.filter((id) => !present.has(id));
  if (missing.length > 0) {
    throw new Error(
      `after SIGKILL + respawn only ${ids.length - missing.length}/10 events survived; missing: ${missing.join(", ")}`
    );
  }
  record(
    "RESTART-DURABILITY",
    "PASS",
    "SIGKILL after 1.5s debounce flush; respawned on the same port + data file; all 10 events intact"
  );
}

// ---------------------------------------------------------------------------
// Scenario 5: CRASH-MIDWRITE (self-spawn mode only)
// ---------------------------------------------------------------------------

async function scenarioCrashMidwrite() {
  if (!OWNS_SERVER) {
    record(
      "CRASH-MIDWRITE",
      "SKIP",
      "attach mode (BASE_URL set): the suite does not own the server process, so it cannot crash it mid-write"
    );
    return;
  }
  await ensureAlive();

  let killRequested = false;
  let posted = 0;
  let attempts = 0;

  // Force-kill the server ~200ms into the write storm.
  const killer = sleep(200).then(async () => {
    killRequested = true;
    const dying = child;
    child = null;
    await killChild(dying, "SIGKILL");
  });

  while (!killRequested && attempts < 2000) {
    attempts += 1;
    const r = await api("POST", "/api/events", makeEvent(`crash-${attempts}`), 2000);
    if (!r.error && (r.status === 200 || r.status === 201)) posted += 1;
  }
  await killer; // kill completes even if the loop hit its attempt cap first
  await waitPortGone(BASE_URL);

  child = spawnChild();
  await waitForHealthy(BASE_URL, 10000); // server MUST boot healthy afterwards

  // Force the store to load (and thus quarantine a corrupt file into a
  // .corrupt-* backup) regardless of whether healthz touches the data file.
  await getEvents().catch(() => {});
  await sleep(300);

  const exists = fs.existsSync(DATA_FILE);
  let parses = null;
  if (exists) {
    try {
      JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      parses = true;
    } catch {
      parses = false;
    }
  }
  let backup = null;
  try {
    backup =
      fs.readdirSync(DATA_DIR).find((f) => f.startsWith(`${DATA_BASENAME}.corrupt-`)) || null;
  } catch {
    backup = null;
  }

  if (exists && parses === false && !backup) {
    throw new Error(
      `data file is corrupt after the mid-write crash and no .corrupt-* backup exists ` +
        `(posted ${posted} events before SIGKILL)`
    );
  }
  const diskState = !exists
    ? backup
      ? `no main data file on disk: the truncated/corrupt file was quarantined as ${backup} at boot`
      : "no data file on disk (nothing had been flushed) — boots fresh"
    : parses
      ? "data file on disk parses as JSON"
      : `corrupt data file was backed up as ${backup}`;
  record(
    "CRASH-MIDWRITE",
    "PASS",
    `posted ${posted} events into the ~200ms crash window, then SIGKILL; respawn healthy; ${diskState}`
  );
}

// ---------------------------------------------------------------------------
// Scenario 6: DEBOUNCE-SWEEP
// ---------------------------------------------------------------------------

async function scenarioDebounceSweep() {
  if (!KNOWN_DATA_FILE) {
    record(
      "DEBOUNCE-SWEEP",
      "SKIP",
      "attach mode without CHRONO_DATA_FILE: the data file path is unknown, so the on-disk check cannot run"
    );
    return;
  }
  await ensureAlive();

  await Promise.all(
    Array.from({ length: 5 }, (_, i) => api("POST", "/api/events", makeEvent(`sweep-${i}`)))
  );
  await sleep(1200);
  const probe = await api("GET", "/api/events");
  if (probe.error || probe.status !== 200) {
    throw new Error(`GET /api/events after sweep -> ${probe.error ? netDesc(probe) : `HTTP ${probe.status}`}`);
  }

  let raw = null;
  try {
    raw = fs.readFileSync(KNOWN_DATA_FILE, "utf8");
  } catch (e) {
    throw new Error(`could not read data file ${KNOWN_DATA_FILE}: ${e.message}`);
  }
  let events = null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) events = parsed;
    else if (parsed && Array.isArray(parsed.events)) events = parsed.events;
    else if (parsed && typeof parsed === "object") {
      // map-shaped store: { id: event, ... }
      events = Object.values(parsed).filter(
        (v) => v && typeof v === "object" && ("title" in v || "id" in v)
      );
    }
  } catch {
    events = null;
  }
  if (events === null) {
    throw new Error(`data file ${KNOWN_DATA_FILE} on disk is not valid JSON with a readable event collection`);
  }

  const missing = [];
  for (let i = 0; i < 5; i++) {
    const n = events.filter((e) => e && e.title === `sweep-${i}`).length;
    if (n < 1) missing.push(`sweep-${i}`);
  }
  if (missing.length > 0) {
    throw new Error(
      `1.2s after the rapid POSTs the debounced write-back had not landed all 5 events on disk; missing: ${missing.join(", ")}`
    );
  }
  record(
    "DEBOUNCE-SWEEP",
    "PASS",
    `5 rapid POSTs; data file ${KNOWN_DATA_FILE} read directly contains all 5 sweep titles (${events.length} events on disk)`
  );
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

const SCENARIOS = [
  ["STORM-WRITES", scenarioStormWrites],
  ["RACE-UPDATE", scenarioRaceUpdate],
  ["DELETE-RACE", scenarioDeleteRace],
  ["RESTART-DURABILITY", scenarioRestartDurability],
  ["CRASH-MIDWRITE", scenarioCrashMidwrite],
  ["DEBOUNCE-SWEEP", scenarioDebounceSweep],
];

async function main() {
  if (!fs.existsSync(SERVER_PATH)) {
    console.log("CONCURRENCY: server not present, suite ready (not run)");
    process.exitCode = 2;
    return;
  }

  watchdog = setTimeout(onWatchdog, WATCHDOG_MS);
  if (watchdog.unref) watchdog.unref();

  if (OWNS_SERVER) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    scrubDataFiles(); // fresh slate: in this mode the suite owns the data file
    child = spawnChild();
  }

  try {
    await waitForHealthy(BASE_URL, 10000);
    await getEvents(); // probe that the real API surface is there
  } catch (e) {
    const logs = OWNS_SERVER && child ? ` | server log tail: ${child.logTail()}` : "";
    for (const [name] of SCENARIOS) {
      record(name, "FAIL", `server unreachable at ${BASE_URL}: ${e.message}${logs}`);
    }
    finish();
    return;
  }

  for (const [name, fn] of SCENARIOS) {
    try {
      await fn();
    } catch (e) {
      record(name, "FAIL", e && e.message ? e.message : String(e));
    }
  }
  finish();
}

process.on("unhandledRejection", (e) => hardCrash("unhandled rejection", e));
process.on("uncaughtException", (e) => hardCrash("uncaught exception", e));
process.on("SIGINT", () => hardCrash("interrupted (SIGINT)", new Error("SIGINT")));
process.on("SIGTERM", () => hardCrash("terminated (SIGTERM)", new Error("SIGTERM")));

(async () => {
  try {
    await main();
  } catch (e) {
    record("SUITE", "FAIL", (e && e.message) || String(e));
    finish();
  } finally {
    if (OWNS_SERVER && child) {
      const dying = child;
      child = null;
      await killChild(dying, "SIGTERM");
    }
  }
  // Keep-alive sockets from fetch can hold the event loop open for a few
  // seconds; give stdout a moment to flush, then exit with the final code.
  await sleep(120);
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error("concurrency.test.mjs crashed:", e);
  process.exit(1);
});
