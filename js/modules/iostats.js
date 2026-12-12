/*
 * Chronofold — iostats module.
 * Export the timeline as JSON, import a JSON export back in,
 * and keep the footer stats line up to date.
 */
(function () {
  "use strict";

  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var VALID_MOODS = ["note", "milestone", "high", "low", "memory"];
  var MAX_TAGS = 12;
  var SEPARATOR = " \u00B7 "; // " · "
  var IMPORT_ERROR = "Could not read that file \u2014 is it a Chronofold export?";
  var NOTHING_TO_EXPORT = "Nothing to export";

  var booted = false;
  var flashTimer = null;
  var flashOriginalLabel = null;

  function isArray(value) {
    return Object.prototype.toString.call(value) === "[object Array]";
  }

  function trimString(value) {
    return String(value).replace(/^\s+/, "").replace(/\s+$/, "");
  }

  function isIsoDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value);
  }

  function todayStamp() {
    var now = new Date();
    var month = now.getMonth() + 1;
    var day = now.getDate();
    return now.getFullYear() + "-" + (month < 10 ? "0" + month : "" + month) + "-" + (day < 10 ? "0" + day : "" + day);
  }

  function formatDayMonthYear(iso) {
    if (!isIsoDate(iso)) {
      return iso;
    }
    var year = iso.slice(0, 4);
    var month = parseInt(iso.slice(5, 7), 10);
    var day = parseInt(iso.slice(8, 10), 10);
    if (!(month >= 1 && month <= 12) || !(day >= 1)) {
      return iso;
    }
    return day + " " + MONTH_NAMES[month - 1] + " " + year;
  }

  function flashButton(button, message) {
    if (!button) {
      return;
    }
    if (flashTimer !== null) {
      window.clearTimeout(flashTimer);
    } else {
      flashOriginalLabel = button.textContent;
    }
    button.textContent = message;
    flashTimer = window.setTimeout(function () {
      flashTimer = null;
      button.textContent = flashOriginalLabel;
    }, 1500);
  }

  function triggerDownload(filename, payload) {
    var blob = new Blob([payload], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 0);
  }

  function handleExport(store, button) {
    var events = store.all();
    if (!isArray(events) || events.length === 0) {
      flashButton(button, NOTHING_TO_EXPORT);
      return;
    }
    var doc = {
      chronofold: "v1",
      exported: new Date().toISOString(),
      events: events
    };
    triggerDownload("chronofold-" + todayStamp() + ".json", JSON.stringify(doc, null, 2));
  }

  function normalizeTags(value) {
    if (!isArray(value)) {
      return [];
    }
    var out = [];
    for (var i = 0; i < value.length && out.length < MAX_TAGS; i++) {
      var tag = value[i];
      if (typeof tag !== "string") {
        continue;
      }
      tag = trimString(tag);
      if (!tag) {
        continue;
      }
      out.push(tag);
    }
    return out;
  }

  function sanitizeEvents(rawEvents) {
    var stamp = Date.now().toString(36);
    var out = [];
    for (var i = 0; i < rawEvents.length; i++) {
      var raw = rawEvents[i];
      if (!raw || typeof raw !== "object") {
        continue;
      }
      var title = typeof raw.title === "string" ? trimString(raw.title) : "";
      if (!title) {
        continue;
      }
      var date = raw.date == null ? "" : trimString(raw.date);
      var text = typeof raw.text === "string" ? raw.text : "";
      var mood = (typeof raw.mood === "string" && VALID_MOODS.indexOf(raw.mood) !== -1) ? raw.mood : "note";
      out.push({
        id: "i" + stamp + i,
        date: date,
        title: title,
        text: text,
        mood: mood,
        tags: normalizeTags(raw.tags)
      });
    }
    return out;
  }

  function reportImportFailure() {
    window.alert(IMPORT_ERROR);
  }

  function applyImport(store, text) {
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      reportImportFailure();
      return;
    }
    var list = null;
    if (isArray(parsed)) {
      list = parsed;
    } else if (parsed && typeof parsed === "object" && isArray(parsed.events)) {
      list = parsed.events;
    }
    if (list === null) {
      reportImportFailure();
      return;
    }
    var sanitized = sanitizeEvents(list);
    var currentCount = store.all().length;
    var confirmed = window.confirm(
      "Replace your current " + currentCount + " moments with " + sanitized.length + " imported ones?"
    );
    if (confirmed) {
      store.replaceAll(sanitized);
    }
  }

  function handleImportFileChange(input, store) {
    var file = input && input.files && input.files[0];
    input.value = "";
    if (!file) {
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      applyImport(store, String(reader.result));
    };
    reader.onerror = function () {
      reportImportFailure();
    };
    reader.readAsText(file);
  }

  function renderFooterStats(store, target) {
    var events = store.all();
    if (!isArray(events)) {
      events = [];
    }
    var total = events.length;
    var seenTags = {};
    var tagCount = 0;
    var earliest = null;
    for (var i = 0; i < total; i++) {
      var ev = events[i] || {};
      var tags = isArray(ev.tags) ? ev.tags : [];
      for (var j = 0; j < tags.length; j++) {
        var tag = tags[j];
        if (typeof tag === "string" && tag !== "" && !seenTags[tag]) {
          seenTags[tag] = true;
          tagCount++;
        }
      }
      var date = typeof ev.date === "string" ? ev.date : "";
      if (isIsoDate(date) && (earliest === null || date < earliest)) {
        earliest = date;
      }
    }
    var parts = [
      total + (total === 1 ? " moment" : " moments"),
      tagCount + (tagCount === 1 ? " tag" : " tags")
    ];
    if (total >= 2 && earliest !== null) {
      parts.push("since " + formatDayMonthYear(earliest));
    }
    target.textContent = parts.join(SEPARATOR);
  }

  function init(ctx) {
    if (booted) {
      return;
    }
    booted = true;

    var store = window.ChronoStore;
    if (!store || typeof store.all !== "function") {
      return;
    }

    var el = (ctx && ctx.el) || {};
    var exportBtn = el.exportBtn || null;
    var importBtn = el.importBtn || null;
    var importFile = el.importFile || null;
    var footerStats = el.footerStats || null;

    if (exportBtn) {
      exportBtn.addEventListener("click", function () {
        handleExport(store, exportBtn);
      });
    }

    if (importBtn) {
      importBtn.addEventListener("click", function () {
        if (importFile && typeof importFile.click === "function") {
          importFile.click();
        }
      });
    }

    if (importFile) {
      importFile.addEventListener("change", function () {
        handleImportFileChange(importFile, store);
      });
    }

    if (footerStats) {
      if (typeof store.onChange === "function") {
        store.onChange(function () {
          renderFooterStats(store, footerStats);
        });
      }
      renderFooterStats(store, footerStats);
    }
  }

  if (!window.__chronofoldIostatsLoaded) {
    window.__chronofoldIostatsLoaded = true;
    if (window.ChronoRegistry && typeof window.ChronoRegistry.register === "function") {
      window.ChronoRegistry.register("iostats", init);
    }
  }
})();
