/*
 * Chronofold — apibridge module.
 *
 * Dual-mode bridge between the localStorage store (window.ChronoStore) and
 * a Chronofold API mounted on the same origin (e.g. behind a Docker deploy):
 *
 *   GET    /api/healthz      → { ok: true } when the API is alive
 *   GET    /api/events       → array of events
 *   POST   /api/events       → create an event
 *   PUT    /api/events/:id   → replace an existing event
 *   DELETE /api/events/:id   → remove an event
 *
 * When the API answers, server truth wins on first load and every local
 * edit is reconciled up to the server (debounced). When it does not, the
 * site keeps running purely on localStorage — progressive enhancement.
 * A small status dot in the footer shows the current mode.
 *
 * Unlike the ES5-style modules above, this file may use modern browser
 * APIs (fetch, Promises, AbortController, Set) because it only ever adds
 * behaviour; it stays dependency-free.
 */
(function () {
  "use strict";

  if (window.__chronofoldApibridgeLoaded) {
    return;
  }
  window.__chronofoldApibridgeLoaded = true;

  var HEALTHZ_PATH = "/api/healthz";
  var EVENTS_PATH = "/api/events";
  var DETECT_TIMEOUT_MS = 2500;   // healthz probe timeout
  var RECONCILE_DEBOUNCE_MS = 600; // push user edits after the last change settles
  var DETECT_RETRY_MS = 30000;    // one silent detection retry, then give up

  var COLOR_ON = "#6fd08c";  // green — API connected
  var COLOR_OFF = "#8a8494"; // gray — local mode

  var booted = false;         // guard against double init via bootAll
  var apiOn = false;          // cached detection result (module flag)
  var detectRetried = false;  // initial detection retry budget: exactly one
  var warnedOffline = false;  // mid-session network failure: warn once
  var syncing = false;        // true while THIS module mutates the store / reconciles
  var reconcileTimer = null;

  var statusEl = null; // span#api-status in the footer
  var dotEl = null;    // colored dot inside it
  var labelEl = null;  // short label inside it

  // ---------- footer status indicator ----------

  function buildIndicator() {
    if (statusEl) {
      return;
    }
    var stats = document.getElementById("footer-stats");
    if (!stats || !stats.parentNode) {
      return;
    }
    statusEl = document.getElementById("api-status") || document.createElement("span");
    statusEl.id = "api-status";
    statusEl.title = "Chronofold API: checking\u2026";
    while (statusEl.firstChild) {
      statusEl.removeChild(statusEl.firstChild);
    }
    dotEl = document.createElement("span");
    dotEl.style.width = "8px";
    dotEl.style.height = "8px";
    dotEl.style.borderRadius = "50%";
    dotEl.style.display = "inline-block";
    dotEl.style.marginRight = "8px";
    dotEl.style.verticalAlign = "middle";
    dotEl.style.backgroundColor = COLOR_OFF;
    labelEl = document.createElement("span");
    labelEl.textContent = "local mode";
    statusEl.appendChild(dotEl);
    statusEl.appendChild(labelEl);
    if (statusEl.parentNode !== stats.parentNode) {
      stats.parentNode.insertBefore(statusEl, stats);
    }
  }

  function setIndicator(on) {
    if (!statusEl) {
      buildIndicator();
    }
    if (!statusEl || !dotEl || !labelEl) {
      return;
    }
    dotEl.style.backgroundColor = on ? COLOR_ON : COLOR_OFF;
    labelEl.textContent = on ? "API connected" : "local mode";
    statusEl.title = on
      ? "Chronofold API: connected \u2014 changes sync to the server"
      : "Chronofold API: not reachable \u2014 staying in local mode";
  }

  // ---------- event helpers ----------

  function normalizeEvent(raw) {
    var id = raw && typeof raw.id === "string" && raw.id
      ? raw.id
      : "srv-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    return {
      id: id,
      date: raw && typeof raw.date === "string" ? raw.date : "",
      title: raw && typeof raw.title === "string" ? raw.title : "",
      text: raw && typeof raw.text === "string" ? raw.text : "",
      mood: raw && typeof raw.mood === "string" ? raw.mood : "note",
      tags: raw && Array.isArray(raw.tags)
        ? raw.tags.filter(function (t) { return typeof t === "string"; })
        : []
    };
  }

  function getServerEvents() {
    return fetch(EVENTS_PATH, { headers: { Accept: "application/json" } })
      .then(function (res) {
        if (!res.ok) {
          throw new Error("GET " + EVENTS_PATH + " -> HTTP " + res.status);
        }
        return res.json();
      })
      .then(function (body) {
        var list = Array.isArray(body)
          ? body
          : (body && Array.isArray(body.events) ? body.events : []);
        return list.map(normalizeEvent);
      });
  }

  function sendEvent(method, path, event) {
    return fetch(path, {
      method: method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(event)
    }).then(function (res) {
      if (!res.ok) {
        throw new Error(method + " " + path + " -> HTTP " + res.status);
      }
      return res.json().catch(function () { return null; });
    });
  }

  function postEvent(event) {
    return sendEvent("POST", EVENTS_PATH, event);
  }

  function putEvent(event) {
    return sendEvent("PUT", EVENTS_PATH + "/" + encodeURIComponent(event.id), event);
  }

  function deleteEvent(id) {
    return fetch(EVENTS_PATH + "/" + encodeURIComponent(id), { method: "DELETE" })
      .then(function (res) {
        if (!res.ok) {
          throw new Error("DELETE " + EVENTS_PATH + " -> HTTP " + res.status);
        }
      });
  }

  // Mutate the store with the syncing flag raised so our own onChange
  // callback (and only ours) ignores the echo.
  function syncedReplaceAll(events) {
    syncing = true;
    try {
      window.ChronoStore.replaceAll(events);
    } finally {
      syncing = false;
    }
  }

  // ---------- failure handling ----------

  // Network died mid-session: flip to local mode, gray dot, warn once.
  function handleApiFailure(err) {
    if (!apiOn) {
      return;
    }
    apiOn = false;
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    setIndicator(false);
    if (!warnedOffline) {
      warnedOffline = true;
      console.warn("[chronofold] apibridge: API unreachable, staying in local mode", err);
    }
  }

  // ---------- initial convergence ----------

  function pushLocalUp(localEvents) {
    var failures = 0;
    var chain = Promise.resolve();
    localEvents.forEach(function (ev) {
      chain = chain.then(function () {
        return postEvent(ev).catch(function () { failures += 1; });
      });
    });
    return chain.then(function () {
      if (failures > 0) {
        console.warn("[chronofold] apibridge: " + failures + "/" + localEvents.length +
          " local events failed to upload");
      }
      // Re-read server truth (now including the uploads) and converge locally.
      return getServerEvents().then(function (serverEvents) {
        syncedReplaceAll(serverEvents);
      });
    });
  }

  function initialSync() {
    return getServerEvents().then(function (serverEvents) {
      var local = window.ChronoStore.all();
      if (serverEvents.length > 0) {
        // Server has events (local empty, or both non-empty on first run):
        // server truth wins.
        syncedReplaceAll(serverEvents);
        console.info("[chronofold] api mode: server truth loaded (" +
          serverEvents.length + " events)");
      } else if (local.length > 0) {
        // Server empty, local has moments: push local up, sequentially.
        return pushLocalUp(local);
      }
      // Both empty: nothing to converge.
    });
  }

  // ---------- user-change reconciliation ----------

  function reconcile() {
    if (!apiOn || syncing) {
      return;
    }
    syncing = true; // wrap the whole reconcile so echoes are ignored
    getServerEvents()
      .then(function (serverEvents) {
        var local = window.ChronoStore.all();
        var localIds = new Set(local.map(function (e) { return e.id; }));
        var serverIds = new Set(serverEvents.map(function (e) { return e.id; }));
        var chain = Promise.resolve();
        serverEvents.forEach(function (ev) {
          if (!localIds.has(ev.id)) {
            chain = chain.then(function () {
              return deleteEvent(ev.id).catch(function () { /* ignore individual failures */ });
            });
          }
        });
        local.forEach(function (ev) {
          var existsOnServer = serverIds.has(ev.id);
          chain = chain.then(function () {
            var req = existsOnServer ? putEvent(ev) : postEvent(ev);
            return req.catch(function () { /* ignore individual failures */ });
          });
        });
        return chain;
      })
      .then(function () {
        syncing = false;
      })
      .catch(function (err) {
        syncing = false;
        handleApiFailure(err);
      });
  }

  function scheduleReconcile() {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
    }
    reconcileTimer = setTimeout(function () {
      reconcileTimer = null;
      reconcile();
    }, RECONCILE_DEBOUNCE_MS);
  }

  function watchStore(store) {
    store.onChange(function () {
      if (!apiOn || syncing) {
        return; // API off, or the change came from our own sync
      }
      scheduleReconcile();
    });
  }

  // ---------- detection ----------

  function detectApi() {
    var timedOut = false;
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timeoutId = controller
      ? setTimeout(function () {
          timedOut = true;
          controller.abort();
        }, DETECT_TIMEOUT_MS)
      : null;

    fetch(HEALTHZ_PATH, {
      headers: { Accept: "application/json" },
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
        }
        if (!res.ok) {
          throw new Error("healthz -> HTTP " + res.status);
        }
        return res.json();
      })
      .then(function (body) {
        if (!body || body.ok !== true) {
          throw new Error("healthz body did not report ok");
        }
        apiOn = true;
        setIndicator(true);
        initialSync().catch(handleApiFailure);
      })
      .catch(function () {
        // Detection failed (or body not ok): API mode stays OFF.
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
        }
        apiOn = false;
        setIndicator(false);
        // One silent retry after 30s, then give up for good.
        if (!detectRetried) {
          detectRetried = true;
          setTimeout(detectApi, DETECT_RETRY_MS);
        }
      });
  }

  // ---------- module init ----------

  function init(ctx) {
    if (booted) {
      return;
    }
    booted = true;

    var store = (ctx && ctx.store) || window.ChronoStore;
    if (!store || typeof store.all !== "function" ||
        typeof store.replaceAll !== "function" || typeof store.onChange !== "function") {
      return;
    }

    buildIndicator(); // gray "local mode" until detection finishes
    if (typeof window.fetch !== "function") {
      setIndicator(false); // very old browser: pure localStorage mode
      return;
    }

    watchStore(store);
    detectApi();
  }

  if (window.ChronoRegistry && typeof window.ChronoRegistry.register === "function") {
    window.ChronoRegistry.register("apibridge", init);
  }
})();
