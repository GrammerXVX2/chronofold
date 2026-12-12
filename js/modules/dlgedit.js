/*
 * Chronofold - dlgedit.js
 * ------------------------------------------------------------------
 * Controller for the event dialog (#event-dialog):
 *   - CREATE mode via the "add event" button
 *   - EDIT mode via the "chronofold:edit" custom event
 *   - DELETE via the "chronofold:delete" custom event
 *
 * Self-contained ES5 module. No external libraries, no fetch.
 */
(function () {
  "use strict";

  // Guard against the script being included more than once.
  if (window.__chronofoldDlgeditLoaded) {
    return;
  }
  window.__chronofoldDlgeditLoaded = true;

  var registry = window.ChronoRegistry;
  if (!registry || typeof registry.register !== "function") {
    return;
  }

  var initialized = false;

  /* Current local date as "YYYY-MM-DD". */
  function todayStr() {
    var d = new Date();
    var m = d.getMonth() + 1;
    var day = d.getDate();
    var mm = (m < 10 ? "0" : "") + m;
    var dd = (day < 10 ? "0" : "") + day;
    return d.getFullYear() + "-" + mm + "-" + dd;
  }

  /* Event id: "e" + base36 timestamp + random base36 suffix. */
  function genId() {
    return "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /*
   * Split a comma-separated tag string into a clean array:
   * split on ",", trim each part, drop empties, dedupe
   * case-insensitively (first casing wins, user casing kept).
   */
  function parseTags(raw) {
    var out = [];
    var seen = {};
    var parts = String(raw || "").split(",");
    for (var i = 0; i < parts.length; i++) {
      var tag = parts[i].trim();
      if (!tag) {
        continue;
      }
      var key = tag.toLowerCase();
      if (seen[key]) {
        continue;
      }
      seen[key] = true;
      out.push(tag);
    }
    return out;
  }

  registry.register("dlgedit", function (ctx) {
    // Guard against double init.
    if (initialized) {
      return;
    }
    initialized = true;

    var el = (ctx && ctx.el) || {};
    var store = window.ChronoStore;
    var dialog = el.dialog;
    var form = el.form;
    var titleEl = el.dialogTitle;
    var addBtn = el.addBtn;
    var cancelBtn = el.cancelBtn;

    if (!store || !dialog || !form) {
      return;
    }

    var editingId = null;

    /* Find an event by id in the store. */
    function findEvent(id) {
      var all = store.all();
      for (var i = 0; i < all.length; i++) {
        if (all[i] && all[i].id === id) {
          return all[i];
        }
      }
      return null;
    }

    /* Is the dialog currently open? */
    function isDialogOpen() {
      if (dialog.open === true) {
        return true;
      }
      if (dialog.open === false) {
        return false;
      }
      return dialog.hasAttribute("open");
    }

    /*
     * Show the dialog. Uses showModal() when available, otherwise
     * falls back to the "open" attribute for old browsers.
     * No-op when already open (used by the refill path).
     */
    function showDialog() {
      if (isDialogOpen()) {
        return;
      }
      if (typeof dialog.showModal === "function") {
        dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      focusTitle();
    }

    /* Close the dialog, with the attribute fallback for old browsers. */
    function closeDialog() {
      if (typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    }

    /* Move focus to the title input. */
    function focusTitle() {
      var field = form.elements["title"];
      if (field && typeof field.focus === "function") {
        field.focus();
      }
    }

    /* Prefill every form field from an event object. */
    function fillForm(ev) {
      var dateField = form.elements["date"];
      var titleField = form.elements["title"];
      var textField = form.elements["text"];
      var moodField = form.elements["mood"];
      var tagsField = form.elements["tags"];
      if (dateField) {
        dateField.value = ev.date || todayStr();
      }
      if (titleField) {
        titleField.value = ev.title || "";
      }
      if (textField) {
        textField.value = ev.text || "";
      }
      if (moodField) {
        moodField.value = ev.mood || "note";
      }
      if (tagsField) {
        var tags = ev.tags || [];
        tagsField.value = tags.length ? tags.join(", ") : "";
      }
    }

    /* Open the dialog in CREATE mode. */
    function openCreate() {
      editingId = null;
      form.reset();
      var dateField = form.elements["date"];
      if (dateField) {
        dateField.value = todayStr();
      }
      if (titleEl) {
        titleEl.textContent = "Capture a moment";
      }
      showDialog();
    }

    /* Form submit: create or update, then close. */
    function handleSubmit(e) {
      if (e && typeof e.preventDefault === "function") {
        e.preventDefault();
      }
      var dateField = form.elements["date"];
      var dateVal = dateField ? dateField.value : "";
      if (!dateVal) {
        dateVal = todayStr();
        if (dateField) {
          dateField.value = dateVal;
        }
      }
      var titleField = form.elements["title"];
      var textField = form.elements["text"];
      var moodField = form.elements["mood"];
      var tagsField = form.elements["tags"];
      var data = {
        date: dateVal,
        title: titleField ? titleField.value : "",
        text: textField ? textField.value : "",
        mood: moodField ? moodField.value : "note",
        tags: parseTags(tagsField ? tagsField.value : "")
      };
      if (editingId) {
        if (typeof store.update === "function") {
          store.update(editingId, data);
        }
      } else if (typeof store.add === "function") {
        store.add({
          id: genId(),
          date: data.date,
          title: data.title,
          text: data.text,
          mood: data.mood,
          tags: data.tags
        });
      }
      closeDialog();
    }

    /* "chronofold:edit": prefill and open (or just refill) in EDIT mode. */
    function handleEdit(e) {
      var detail = (e && e.detail) || {};
      if (!detail.id) {
        return;
      }
      var ev = findEvent(detail.id);
      if (!ev) {
        return;
      }
      editingId = detail.id;
      fillForm(ev);
      if (titleEl) {
        titleEl.textContent = "Edit moment";
      }
      showDialog();
    }

    /* "chronofold:delete": confirm, then remove from the store. */
    function handleDelete(e) {
      var detail = (e && e.detail) || {};
      if (!detail.id) {
        return;
      }
      var ev = findEvent(detail.id);
      if (!ev) {
        return;
      }
      var label = ev.title || "Untitled moment";
      if (window.confirm('Delete "' + label + '" from your fold?')) {
        if (typeof store.remove === "function") {
          store.remove(detail.id);
        }
      }
    }

    // Wire up the UI.
    if (addBtn && typeof addBtn.addEventListener === "function") {
      addBtn.addEventListener("click", openCreate);
    }
    if (cancelBtn && typeof cancelBtn.addEventListener === "function") {
      cancelBtn.addEventListener("click", function (e) {
        if (e && typeof e.preventDefault === "function") {
          e.preventDefault();
        }
        closeDialog();
      });
    }
    form.addEventListener("submit", handleSubmit);
    document.addEventListener("chronofold:edit", handleEdit);
    document.addEventListener("chronofold:delete", handleDelete);
  });
})();
