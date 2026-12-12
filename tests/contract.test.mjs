/**
 * Chronofold API contract-matrix suite (ESM, zero dependencies).
 *
 * Self-spawning: when BASE_URL is not set, this suite spawns
 * server/server.js with PORT=18972 and an isolated
 * CHRONO_DATA_FILE=<repo>/data/.contract-test.json (deleted before and
 * after), waits up to 10s for /api/healthz, runs the full contract
 * matrix, then stops the child in a finally block. With BASE_URL set
 * it runs against that instance instead and never spawns or cleans up.
 *
 * Output: one "PASS: <name>" or "FAIL: <name> — <detail>" line per test,
 * final line "CONTRACT OK (passed/total)". Exit 0 iff all tests pass,
 * 2 when server/server.js is missing and BASE_URL is unset.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(REPO_ROOT, "server", "server.js");
const DATA_FILE = path.join(REPO_ROOT, "data", ".contract-test.json");
const SELF_PORT = 18972;

let BASE = "";
let spawnedByUs = false;

/* ------------------------------ harness ------------------------------ */

const results = [];
let failures = 0;

function record(name, ok, detail) {
  if (ok) {
    console.log(`PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${name} — ${detail}`);
  }
  results.push({ name, ok });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertEq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method, pathname, body) {
  const opts = { method };
  if (body !== undefined) {
    opts.headers = { "Content-Type": "application/json" };
    opts.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, opts);
  const raw = await res.text();
  let json = null;
  if (raw.length > 0) {
    try {
      json = JSON.parse(raw);
    } catch {
      json = undefined; // body present but not JSON
    }
  }
  return { status: res.status, headers: res.headers, raw, json };
}

async function runTest(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, (err && err.message) || String(err));
  }
}

/* -------------------------- server lifecycle -------------------------- */

function spawnServer() {
  fs.rmSync(DATA_FILE, { force: true });
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PORT: String(SELF_PORT), CHRONO_DATA_FILE: DATA_FILE },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const stderrTail = [];
  child.stderr.on("data", (chunk) => {
    stderrTail.push(String(chunk));
    if (stderrTail.length > 50) stderrTail.shift();
  });
  child.stderrTail = () => stderrTail.join("").slice(-1500).trim();
  return child;
}

async function waitHealthy(child) {
  const start = Date.now();
  for (;;) {
    if (child && child.exitCode !== null) {
      const tail = child.stderrTail ? child.stderrTail() : "";
      throw new Error(
        `server exited early with code ${child.exitCode}${tail ? ` — stderr: ${tail}` : ""}`,
      );
    }
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      await res.text().catch(() => {});
      if (res.status === 200) return;
    } catch {
      /* not accepting connections yet */
    }
    if (Date.now() - start > 10000) {
      throw new Error("no 200 from /api/healthz within 10s");
    }
    await delay(150);
  }
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const hard = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      resolve();
    }, 1500);
    child.once("exit", () => {
      clearTimeout(hard);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(hard);
      resolve();
    }
  });
}

function cleanDataFile() {
  try { fs.rmSync(DATA_FILE, { force: true }); } catch { /* best effort */ }
  try {
    const dir = path.dirname(DATA_FILE);
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(".contract-test.json")) {
        try { fs.rmSync(path.join(dir, entry), { force: true }); } catch { /* best effort */ }
      }
    }
  } catch { /* best effort */ }
}

/* ------------------------------ state ------------------------------ */
/* Seeded events, created out of chronological order (middle, newest, oldest). */

const S = { mid: null, newest: null, oldest: null };

/* ------------------------------ matrix ------------------------------ */

const TESTS = [
  ["healthz: 200 with ok===true and numeric events count", async () => {
    const r = await call("GET", "/api/healthz");
    assert(r.status === 200, `expected status 200, got ${r.status}`);
    assert(r.json && typeof r.json === "object", `expected JSON object, got ${r.raw.slice(0, 120)}`);
    assert(r.json.ok === true, `expected ok===true, got ${JSON.stringify(r.json.ok)}`);
    assert(typeof r.json.events === "number", `expected numeric events count, got ${JSON.stringify(r.json.events)}`);
  }],

  ["GET /api/events: 200 with JSON array body", async () => {
    const r = await call("GET", "/api/events");
    assert(r.status === 200, `expected status 200, got ${r.status}`);
    assert(Array.isArray(r.json), `expected JSON array, got ${r.raw.slice(0, 120)}`);
  }],

  ["seed: 3 events created out of chronological order (201 each)", async () => {
    const payloads = [
      { date: "2021-06-15", title: "Seed middle", text: "created first", mood: "idea", tags: ["seed", "mid"] },
      { date: "2024-02-29", title: "Seed newest", text: "created second", mood: "milestone", tags: ["seed", "new"] },
      { date: "1999-01-01", title: "Seed oldest", text: "created third", mood: "loss", tags: ["seed", "old"] },
    ];
    for (const p of payloads) {
      const r = await call("POST", "/api/events", p);
      assert(r.status === 201, `POST "${p.title}": expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
      assert(r.json && typeof r.json.id === "string", `POST "${p.title}": no id in response`);
      if (p.title === "Seed middle") S.mid = r.json;
      if (p.title === "Seed newest") S.newest = r.json;
      if (p.title === "Seed oldest") S.oldest = r.json;
    }
    assert(S.mid && S.newest && S.oldest, "seed event ids not captured");
  }],

  ["POST /api/events: 201 full event with server-generated id prefixed 'e'", async () => {
    const payload = { date: "2021-03-03", title: "Contract probe", text: "probe body", mood: "joy", tags: ["probe"] };
    const r = await call("POST", "/api/events", payload);
    assert(r.status === 201, `expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
    const b = r.json;
    assert(b && typeof b === "object", `expected JSON object, got ${r.raw.slice(0, 120)}`);
    for (const key of ["id", "date", "title", "text", "mood", "tags"]) {
      assert(key in b, `response missing field "${key}"`);
    }
    assert(typeof b.id === "string" && b.id.length > 1 && b.id[0] === "e",
      `id ${JSON.stringify(b.id)} is not server-generated with prefix "e"`);
    assertEq(b.date, payload.date, "date");
    assertEq(b.title, payload.title, "title");
    assertEq(b.text, payload.text, "text");
    assertEq(b.mood, payload.mood, "mood");
    assertEq(b.tags, payload.tags, "tags");
  }],

  ["sort: events listed date DESC (creations were out of chronological order)", async () => {
    const r = await call("GET", "/api/events");
    assert(r.status === 200 && Array.isArray(r.json), `expected 200 array, got ${r.status}`);
    const list = r.json;
    const idx = (ev) => list.findIndex((e) => e && e.id === ev.id);
    const iNew = idx(S.newest);
    const iMid = idx(S.mid);
    const iOld = idx(S.oldest);
    assert(iNew !== -1 && iMid !== -1 && iOld !== -1, "seeded events missing from list");
    assert(iNew < iMid && iMid < iOld,
      `expected newest(${iNew}) before middle(${iMid}) before oldest(${iOld})`);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      if (!(typeof prev.date === "string" && typeof cur.date === "string")) continue;
      const ordered = prev.date > cur.date || (prev.date === cur.date && prev.id > cur.id);
      assert(ordered,
        `list not sorted at index ${i}: ${prev.date}/${prev.id} precedes ${cur.date}/${cur.id}`);
    }
  }],

  ["sort tie-break: equal dates ordered by id DESC", async () => {
    const a = await call("POST", "/api/events", { date: "2022-08-08", title: "Tie A", tags: ["tie"] });
    const b = await call("POST", "/api/events", { date: "2022-08-08", title: "Tie B", tags: ["tie"] });
    assert(a.status === 201 && b.status === 201, `expected 201/201, got ${a.status}/${b.status}`);
    const list = (await call("GET", "/api/events")).json;
    const iA = list.findIndex((e) => e && e.id === a.json.id);
    const iB = list.findIndex((e) => e && e.id === b.json.id);
    assert(iA !== -1 && iB !== -1, "tie events missing from list");
    const aFirst = a.json.id > b.json.id;
    assert(aFirst ? iA < iB : iB < iA,
      `equal-date events not ordered id DESC (id ${a.json.id} at index ${iA}, id ${b.json.id} at index ${iB})`);
  }],

  ["stats: total, distinct sorted tags, first/last of stored set", async () => {
    const listR = await call("GET", "/api/events");
    assert(listR.status === 200 && Array.isArray(listR.json), `expected 200 array, got ${listR.status}`);
    const list = listR.json;
    const dates = list.map((e) => e && e.date).filter((d) => typeof d === "string").sort();
    const expectedFirst = dates.length ? dates[0] : null;
    const expectedLast = dates.length ? dates[dates.length - 1] : null;
    const tagSet = new Set();
    for (const e of list) {
      if (e && Array.isArray(e.tags)) for (const t of e.tags) tagSet.add(t);
    }
    const expectedTags = [...tagSet].sort((x, y) => String(x).localeCompare(String(y)));

    const r = await call("GET", "/api/stats");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const s = r.json;
    assert(s && typeof s === "object", `expected JSON object, got ${r.raw.slice(0, 120)}`);
    assertEq(s.total, list.length, "total");
    assert(Array.isArray(s.tags), `tags must be an array, got ${JSON.stringify(s.tags)}`);
    assertEq(s.tags, expectedTags, "tags (sorted distinct union of event tags)");
    assert(new Set(s.tags).size === s.tags.length, "tags contain duplicates");
    for (let i = 1; i < s.tags.length; i++) {
      assert(String(s.tags[i - 1]).localeCompare(String(s.tags[i])) <= 0,
        `tags not sorted at index ${i}`);
    }
    assertEq(s.first, expectedFirst, "first");
    assertEq(s.last, expectedLast, "last");
    if (spawnedByUs) {
      assertEq(s.first, "1999-01-01", "first (seeded extremes)");
      assertEq(s.last, "2024-02-29", "last (seeded extremes)");
    }
  }],

  ["PUT partial patch: sending only title leaves other fields unchanged", async () => {
    const r = await call("PUT", `/api/events/${S.mid.id}`, { title: "Seed middle (renamed)" });
    assert(r.status === 200, `expected 200, got ${r.status} (${r.raw.slice(0, 120)})`);
    const b = r.json;
    assertEq(b.id, S.mid.id, "id");
    assertEq(b.title, "Seed middle (renamed)", "title");
    assertEq(b.date, "2021-06-15", "date");
    assertEq(b.text, "created first", "text");
    assertEq(b.mood, "idea", "mood");
    assertEq(b.tags, ["seed", "mid"], "tags");
    const back = await call("GET", `/api/events/${S.mid.id}`);
    assert(back.status === 200 && back.json && back.json.title === "Seed middle (renamed)",
      "renamed title not persisted");
  }],

  ["mood omitted defaults to 'note'", async () => {
    const r = await call("POST", "/api/events", { date: "2020-06-06", title: "No mood given" });
    assert(r.status === 201, `expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
    assertEq(r.json.mood, "note", "mood");
    assertEq(r.json.text, "", "text default");
    assertEq(r.json.tags, [], "tags default");
  }],

  ["tags: trimmed, deduped case-insensitively (first casing kept)", async () => {
    const r = await call("POST", "/api/events", {
      date: "2020-07-07",
      title: "Tag normalisation",
      tags: ["  A ", " a ", " B  ", "b", "a"],
    });
    assert(r.status === 201, `expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
    assertEq(r.json.tags, ["A", "B"], "tags");
  }],

  ["tags: 12 tags accepted", async () => {
    const tags = Array.from({ length: 12 }, (_, i) => `t${i}`);
    const r = await call("POST", "/api/events", { date: "2020-08-08", title: "Twelve tags", tags });
    assert(r.status === 201, `expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
    assertEq(r.json.tags, tags, "tags");
  }],

  ["tags: 13 tags rejected with 400", async () => {
    const tags = Array.from({ length: 13 }, (_, i) => `u${i}`);
    const r = await call("POST", "/api/events", { date: "2020-08-08", title: "Thirteen tags", tags });
    assert(r.status === 400, `expected 400, got ${r.status}`);
  }],

  ["text: exactly 2000 chars accepted with 201", async () => {
    const r = await call("POST", "/api/events", { date: "2021-05-05", title: "Text boundary", text: "x".repeat(2000) });
    assert(r.status === 201, `expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
    assert(r.json && r.json.text.length === 2000, "text length not preserved");
  }],

  ["text: 2001 chars rejected with 400", async () => {
    const r = await call("POST", "/api/events", { date: "2021-05-05", title: "Text over boundary", text: "x".repeat(2001) });
    assert(r.status === 400, `expected 400, got ${r.status}`);
  }],

  ["validation: impossible/non-calendar dates rejected with 400", async () => {
    for (const date of ["2023-02-29", "2023-02-30", "2023-13-01", "2023-00-10", "2023-01-00", "not-a-date", "2023/01/01", ""]) {
      const r = await call("POST", "/api/events", { date, title: "Bad date" });
      assert(r.status === 400, `date ${JSON.stringify(date)}: expected 400, got ${r.status}`);
    }
  }],

  ["validation: title empty and 201 chars rejected, 200 chars accepted", async () => {
    let r = await call("POST", "/api/events", { date: "2020-09-09", title: "" });
    assert(r.status === 400, `empty title: expected 400, got ${r.status}`);
    r = await call("POST", "/api/events", { date: "2020-09-09", title: "x".repeat(201) });
    assert(r.status === 400, `201-char title: expected 400, got ${r.status}`);
    r = await call("POST", "/api/events", { date: "2020-09-09", title: "x".repeat(200) });
    assert(r.status === 201, `200-char title: expected 201, got ${r.status} (${r.raw.slice(0, 120)})`);
    assert(r.json && r.json.title.length === 200, "200-char title not preserved");
  }],

  ["validation: mood outside enum rejected with 400", async () => {
    const r = await call("POST", "/api/events", { date: "2020-10-10", title: "Bad mood", mood: "elation" });
    assert(r.status === 400, `expected 400, got ${r.status}`);
  }],

  ["PUT with invalid payload: 400 and event unchanged", async () => {
    let r = await call("PUT", `/api/events/${S.mid.id}`, { title: "" });
    assert(r.status === 400, `empty-title PUT: expected 400, got ${r.status}`);
    r = await call("PUT", `/api/events/${S.mid.id}`, { date: "2021-02-30" });
    assert(r.status === 400, `bad-date PUT: expected 400, got ${r.status}`);
    const back = await call("GET", `/api/events/${S.mid.id}`);
    assert(back.status === 200, `re-read after rejected PUTs: expected 200, got ${back.status}`);
    assertEq(back.json.title, "Seed middle (renamed)", "title after rejected PUTs");
    assertEq(back.json.date, "2021-06-15", "date after rejected PUTs");
  }],

  ["GET /api/events/:id: 200 with the stored event", async () => {
    const r = await call("GET", `/api/events/${S.newest.id}`);
    assert(r.status === 200, `expected 200, got ${r.status}`);
    assertEq(r.json.id, S.newest.id, "id");
    assertEq(r.json.date, "2024-02-29", "date");
    assertEq(r.json.title, "Seed newest", "title");
    assertEq(r.json.mood, "milestone", "mood");
    assertEq(r.json.tags, ["seed", "new"], "tags");
  }],

  ["GET unknown event id: 404", async () => {
    const r = await call("GET", "/api/events/e0000000000000");
    assert(r.status === 404, `expected 404, got ${r.status}`);
  }],

  ["PUT unknown event id: 404", async () => {
    const r = await call("PUT", "/api/events/e0000000000000", { title: "ghost" });
    assert(r.status === 404, `expected 404, got ${r.status}`);
  }],

  ["DELETE lifecycle: 204 empty body, then 404 on GET and repeat DELETE", async () => {
    const victim = await call("POST", "/api/events", { date: "2020-12-12", title: "Doomed event", tags: ["doomed"] });
    assert(victim.status === 201, `setup POST expected 201, got ${victim.status}`);
    const id = victim.json.id;
    const del = await call("DELETE", `/api/events/${id}`);
    assert(del.status === 204, `expected 204, got ${del.status}`);
    assert(del.raw === "", `expected empty body, got ${JSON.stringify(del.raw.slice(0, 80))}`);
    const gone = await call("GET", `/api/events/${id}`);
    assert(gone.status === 404, `GET after DELETE: expected 404, got ${gone.status}`);
    const again = await call("DELETE", `/api/events/${id}`);
    assert(again.status === 404, `repeat DELETE: expected 404, got ${again.status}`);
  }],

  ["wrong methods on API endpoints: 400/404/405, never 5xx", async () => {
    const cases = [
      ["DELETE", "/api/healthz"],
      ["POST", "/api/healthz"],
      ["PUT", "/api/healthz"],
      ["DELETE", "/api/events"],
      ["PUT", "/api/events"],
      ["PATCH", "/api/events"],
      ["POST", `/api/events/${S.mid.id}`],
      ["PATCH", `/api/events/${S.mid.id}`],
      ["POST", "/api/stats"],
      ["PUT", "/api/stats"],
      ["DELETE", "/api/stats"],
    ];
    for (const [method, pathname] of cases) {
      const r = await call(method, pathname, { title: "wrong method" });
      assert([400, 404, 405].includes(r.status),
        `${method} ${pathname}: expected 400/404/405, got ${r.status}`);
    }
  }],

  ["all /api responses with a body have application/json content-type", async () => {
    const tmp = await call("POST", "/api/events", { date: "2020-11-11", title: "CT probe" });
    assert(tmp.status === 201, `setup POST expected 201, got ${tmp.status}`);
    const cases = [
      tmp,
      await call("GET", "/api/healthz"),
      await call("GET", "/api/events"),
      await call("GET", "/api/stats"),
      await call("GET", "/api/events/e0000000000000"),
      await call("POST", "/api/events", { date: "nope", title: "x" }),
      await call("PUT", "/api/events/e0000000000000", { title: "x" }),
      await call("DELETE", "/api/events/e0000000000000"),
      await call("POST", "/api/healthz", {}),
      await call("POST", `/api/events/${tmp.json.id}`, { title: "x" }),
    ];
    for (const r of cases) {
      const ct = r.headers.get("content-type") || "";
      assert(ct.startsWith("application/json"),
        `${r.status} response has content-type ${JSON.stringify(ct)}`);
    }
    const del = await call("DELETE", `/api/events/${tmp.json.id}`);
    assert(del.status === 204, `cleanup DELETE expected 204, got ${del.status}`);
  }],

  ["404 bodies are JSON objects with a string error", async () => {
    const cases = [
      await call("GET", "/api/events/e404probe"),
      await call("GET", "/api/nope"),
      await call("POST", "/api/events/e404probe", { title: "x" }),
      await call("DELETE", "/api/healthz"),
    ];
    for (const r of cases) {
      assert(r.status === 404, `expected 404, got ${r.status}`);
      assert(r.json && typeof r.json === "object" && !Array.isArray(r.json),
        `expected JSON object body, got ${r.raw.slice(0, 120)}`);
      assert(typeof r.json.error === "string" && r.json.error.length > 0,
        `expected {"error": string}, got ${r.raw.slice(0, 120)}`);
    }
  }],

  ["POST with invalid JSON body: 400", async () => {
    const r = await call("POST", "/api/events", "{not json");
    assert(r.status === 400, `expected 400, got ${r.status}`);
  }],

  ["no pagination: 25 created events all returned by GET /api/events", async () => {
    const before = await call("GET", "/api/events");
    assert(Array.isArray(before.json), "baseline list is not an array");
    const baseline = before.json.length;
    const created = [];
    for (let i = 0; i < 25; i++) {
      const r = await call("POST", "/api/events", {
        date: `2010-01-${String(i + 1).padStart(2, "0")}`,
        title: `Pagination ${i + 1}`,
        tags: [`page${i + 1}`],
      });
      assert(r.status === 201, `create #${i + 1}: expected 201, got ${r.status}`);
      created.push(r.json.id);
    }
    const after = await call("GET", "/api/events");
    assert(Array.isArray(after.json), "list after creation is not an array");
    assertEq(after.json.length, baseline + 25, "list length");
    const ids = new Set(after.json.map((e) => e && e.id));
    for (const id of created) {
      assert(ids.has(id), `created event ${id} missing from list`);
    }
  }],

  ["GET /: 200 text/html containing 'Chronofold'", async () => {
    const r = await call("GET", "/");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const ct = r.headers.get("content-type") || "";
    assert(ct.startsWith("text/html"), `expected text/html, got ${JSON.stringify(ct)}`);
    assert(r.raw.includes("Chronofold"), "response body does not contain 'Chronofold'");
    assert(r.headers.get("cache-control"), "missing Cache-Control header");
  }],

  ["GET /css/theme.css: 200 text/css with Cache-Control", async () => {
    const r = await call("GET", "/css/theme.css");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const ct = r.headers.get("content-type") || "";
    assert(ct.startsWith("text/css"), `expected text/css, got ${JSON.stringify(ct)}`);
    assert(r.headers.get("cache-control"), "missing Cache-Control header");
  }],

  ["GET /js/store.js: 200 javascript content-type with Cache-Control", async () => {
    const r = await call("GET", "/js/store.js");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const ct = r.headers.get("content-type") || "";
    assert(ct.startsWith("application/javascript") || ct.startsWith("text/javascript"),
      `expected application/javascript or text/javascript, got ${JSON.stringify(ct)}`);
    assert(r.headers.get("cache-control"), "missing Cache-Control header");
  }],

  ["extension-less unknown path: 200 index.html fallback", async () => {
    const r = await call("GET", "/some/unknown/route");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const ct = r.headers.get("content-type") || "";
    assert(ct.startsWith("text/html"), `expected text/html, got ${JSON.stringify(ct)}`);
    assert(r.raw.includes("Chronofold"), "fallback body is not index.html");
    assert(r.headers.get("cache-control"), "missing Cache-Control header");
  }],

  ["unknown .js path: 404", async () => {
    const r = await call("GET", "/js/definitely-missing.js");
    assert(r.status === 404, `expected 404, got ${r.status}`);
  }],
];

/* ------------------------------- main ------------------------------- */

async function main() {
  let child = null;

  if (process.env.BASE_URL) {
    BASE = String(process.env.BASE_URL).replace(/\/+$/, "");
  } else {
    if (!fs.existsSync(SERVER_PATH)) {
      console.log("CONTRACT: server not present, suite ready (not run)");
      process.exit(2);
    }
    BASE = `http://127.0.0.1:${SELF_PORT}`;
    spawnedByUs = true;
    child = spawnServer();
  }

  try {
    try {
      await waitHealthy(child);
    } catch (err) {
      record("harness: server healthy within 10s", false, (err && err.message) || String(err));
    }
    for (const [name, fn] of TESTS) {
      await runTest(name, fn);
    }
  } finally {
    if (child) {
      await stopServer(child);
      cleanDataFile();
    }
  }

  const total = results.length;
  console.log(`CONTRACT OK (${total - failures}/${total})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  record("harness: unexpected failure", false, (err && err.stack) || String(err));
  const total = results.length;
  console.log(`CONTRACT OK (${total - failures}/${total})`);
  process.exit(1);
});
