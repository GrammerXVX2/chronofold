"use strict";

const fs = require("fs");
const path = require("path");

const FLUSH_DELAY_MS = 400;

const signalStores = new Set();
let signalsInstalled = false;

function installSignalHandlers() {
  if (signalsInstalled) return;
  signalsInstalled = true;
  const shutdown = () => {
    for (const store of signalStores) {
      try {
        store.flush();
      } catch (_) {
        console.error("store: flush during shutdown failed");
      }
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function createStore(options) {
  const { file, installSignals = false } = options || {};
  if (!file) throw new Error("createStore: file is required");

  let events = [];
  let loaded = false;
  let dirty = false;
  let timer = null;
  const listeners = new Set();

  function notify(source) {
    const snapshot = events.slice();
    for (const fn of Array.from(listeners)) fn(snapshot, source);
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    let raw = null;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) events = parsed;
      } catch (_) {
        // Unparseable file: move it aside rather than destroy it, start empty.
        try {
          fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
        } catch (_) {}
        events = [];
      }
    }
    notify("load");
  }

  function atomicWrite() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(events, null, 2));
    fs.renameSync(tmp, file);
  }

  function persistNow() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      atomicWrite();
      dirty = false;
    } catch (err) {
      dirty = true;
      throw err;
    }
  }

  function schedulePersist() {
    dirty = true;
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        persistNow();
      } catch (err) {
        console.error(`store: debounced write failed: ${err && err.message}`);
      }
    }, FLUSH_DELAY_MS);
    timer.unref();
  }

  function all() {
    ensureLoaded();
    return events.slice();
  }

  function get(id) {
    ensureLoaded();
    const found = events.find((e) => e && e.id === id);
    return found === undefined ? null : found;
  }

  function add(ev) {
    ensureLoaded();
    events.push(ev);
    schedulePersist();
    notify("add");
    return ev;
  }

  function update(id, patch) {
    ensureLoaded();
    const idx = events.findIndex((e) => e && e.id === id);
    if (idx === -1) return null;
    const next = Object.assign({}, events[idx], patch || {});
    next.id = events[idx].id;
    events[idx] = next;
    schedulePersist();
    notify("update");
    return next;
  }

  function remove(id) {
    ensureLoaded();
    const idx = events.findIndex((e) => e && e.id === id);
    if (idx === -1) return false;
    events.splice(idx, 1);
    schedulePersist();
    notify("remove");
    return true;
  }

  function replaceAll(arr) {
    ensureLoaded();
    events = Array.isArray(arr) ? arr.slice() : [];
    schedulePersist();
    notify("replace");
    return events.slice();
  }

  function count() {
    ensureLoaded();
    return events.length;
  }

  function flush() {
    ensureLoaded();
    if (dirty) persistNow();
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  const store = { all, get, add, update, remove, replaceAll, count, flush, onChange };

  if (installSignals) {
    signalStores.add(store);
    installSignalHandlers();
  }

  return store;
}

module.exports = { createStore };
