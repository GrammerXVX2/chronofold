/* Chronofold app bootstrap — boots every module registered in ChronoRegistry. */
(function () {
  "use strict";

  function boot() {
    var ctx = {
      store: window.ChronoStore,
      el: {
        timeline: document.getElementById("timeline"),
        empty: document.getElementById("empty-state"),
        search: document.getElementById("search"),
        tagRow: document.getElementById("tag-row"),
        addBtn: document.getElementById("btn-add-event"),
        exportBtn: document.getElementById("btn-export"),
        importBtn: document.getElementById("btn-import"),
        importFile: document.getElementById("import-file"),
        footerStats: document.getElementById("footer-stats"),
        dialog: document.getElementById("event-dialog"),
        dialogTitle: document.getElementById("dialog-title"),
        form: document.getElementById("event-form"),
        cancelBtn: document.getElementById("btn-cancel")
      }
    };
    if (window.ChronoRegistry) {
      window.ChronoRegistry.bootAll(ctx);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
