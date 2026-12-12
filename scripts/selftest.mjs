/* Chronofold selftest — zero-dependency smoke test for the API server.
 * Boots server/server.js on a scratch data file, exercises the REST surface,
 * and prints PASS/FAIL per check. Exits 0 only if every check passes.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_FILE = path.join(REPO_ROOT, "server", "server.js");
const DATA_FILE = path.join(REPO_ROOT, "data", ".selftest-events.json");
const PORT = 18971;
const BASE = `http://127.0.0.1:${PORT}`;
const HEALTH_TIMEOUT_MS = 10000;

if (!fs.existsSync(SERVER_FILE)) {
  console.error("SELFTEST SKIP: server/server.js not found — server not implemented yet.");
  process.exit(2);
}

let passed = 0;
let failed = 0;
let child = null;

function check(name, ok, detail) {
  if (ok) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.log(`FAIL: ${name} — ${detail}`);
  }
  return ok;
}

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.status === 200) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function api(method, url, body) {
  return fetch(`${BASE}${url}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

function childExitedEarly() {
  return child && child.exitCode !== null;
}

function safeJson(res) {
  return res.json().catch(() => null);
}

async function main() {
  try {
    fs.rmSync(DATA_FILE, { force: true });

    child = spawn(process.execPath, [SERVER_FILE], {
      cwd: REPO_ROOT,
      env: { ...process.env, PORT: String(PORT), CHRONO_DATA_FILE: DATA_FILE },
      stdio: ["ignore", "inherit", "inherit"]
    });
    child.on("error", (err) => {
      console.log(`FAIL: server spawn — ${err.message}`);
    });

    const healthy = await waitForHealth(HEALTH_TIMEOUT_MS);
    if (!check("healthz reachable", healthy, `no 200 from ${BASE}/api/healthz within ${HEALTH_TIMEOUT_MS}ms`)) {
      return;
    }

    // 1. healthz body
    {
      const res = await api("GET", "/api/healthz");
      const body = await safeJson(res);
      check(
        "healthz ok===true",
        res.status === 200 && body && body.ok === true,
        `status=${res.status} body=${JSON.stringify(body)}`
      );
    }

    // 2. POST valid event
    let createdId = null;
    {
      const res = await api("POST", "/api/events", {
        date: "2026-05-01",
        title: "Selftest moment",
        text: "A moment created by the automated selftest.",
        mood: "note",
        tags: ["selftest"]
      });
      const body = await safeJson(res);
      createdId = body && typeof body.id === "string" ? body.id : null;
      check(
        "POST valid event -> 201 with id",
        res.status === 201 && createdId !== null,
        `status=${res.status} body=${JSON.stringify(body)}`
      );
    }

    // 3. POST invalid date
    {
      const res = await api("POST", "/api/events", {
        date: "2026-02-30",
        title: "Impossible date",
        text: "February never has thirty days.",
        mood: "note",
        tags: []
      });
      check("POST invalid date 2026-02-30 -> 400", res.status === 400, `status=${res.status}`);
    }

    // 4. POST empty title
    {
      const res = await api("POST", "/api/events", {
        date: "2026-05-02",
        title: "",
        text: "A title must not be empty.",
        mood: "note",
        tags: []
      });
      check("POST empty title -> 400", res.status === 400, `status=${res.status}`);
    }

    // 5. GET list contains posted event
    {
      const res = await api("GET", "/api/events");
      const body = await safeJson(res);
      const found = Array.isArray(body) && createdId !== null && body.some((e) => e && e.id === createdId);
      check(
        "GET /api/events contains posted event",
        found,
        `status=${res.status} isArray=${Array.isArray(body)} id=${createdId}`
      );
    }

    // 6. PUT changes title
    {
      const res = await api("PUT", `/api/events/${createdId}`, {
        title: "Selftest moment (edited)"
      });
      check("PUT changes title -> 200", res.status === 200, `status=${res.status}`);
      if (res.status === 200) {
        const after = await (await api("GET", "/api/events")).json().catch(() => null);
        const ev = Array.isArray(after) ? after.find((e) => e && e.id === createdId) : null;
        check(
          "PUT persisted new title",
          ev !== null && ev.title === "Selftest moment (edited)",
          `title=${ev ? ev.title : "<event missing>"}`
        );
      }
    }

    // 7. stats
    {
      const res = await api("GET", "/api/stats");
      const body = await safeJson(res);
      check(
        "GET /api/stats total>=1",
        res.status === 200 && body && typeof body.total === "number" && body.total >= 1,
        `status=${res.status} body=${JSON.stringify(body)}`
      );
    }

    // 8. DELETE
    {
      const res = await api("DELETE", `/api/events/${createdId}`);
      check("DELETE -> 204", res.status === 204, `status=${res.status}`);
    }

    // 9. deleted is gone
    {
      const res = await api("GET", `/api/events/${createdId}`);
      check("GET deleted -> 404", res.status === 404, `status=${res.status}`);
    }

    // 10. sorted date desc
    {
      const res = await api("GET", "/api/events");
      const body = await safeJson(res);
      const isArray = Array.isArray(body);
      const dates = isArray ? body.map((e) => e && e.date).filter((d) => typeof d === "string") : [];
      const sortedDesc = dates.every((d, i) => i === 0 || dates[i - 1] >= d);
      check(
        "GET /api/events sorted date desc",
        isArray && sortedDesc,
        `isArray=${isArray} dates=${JSON.stringify(dates)}`
      );
    }

    // 11. static root
    {
      const res = await fetch(`${BASE}/`);
      const html = await res.text().catch(() => "");
      check(
        "GET / returns HTML containing Chronofold",
        res.status === 200 && html.includes("Chronofold") && html.includes("</html>"),
        `status=${res.status} containsBrand=${html.includes("Chronofold")}`
      );
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      // give the process a moment to die before we touch the data file
      await new Promise((r) => setTimeout(r, 200));
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    try {
      fs.rmSync(DATA_FILE, { force: true });
    } catch {
      // best effort cleanup
    }
  }

  if (failed > 0) {
    console.log(`SELFTEST FAILED (${failed} failed, ${passed} passed)`);
    process.exit(1);
  }
  console.log(`SELFTEST OK (${passed} checks)`);
}

main().catch((err) => {
  console.log(`FAIL: selftest crashed — ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
