/* Chronofold store — single source of truth for events.
 * Exposes: window.ChronoStore, window.ChronoRegistry (module contract).
 */
(function () {
  "use strict";

  var KEY = "chronofold.events.v1";

  var MOOD_COLORS = {
    milestone: "var(--milestone)",
    joy: "var(--joy)",
    idea: "var(--idea)",
    loss: "var(--loss)",
    note: "var(--note)"
  };

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function save(events) {
    try {
      localStorage.setItem(KEY, JSON.stringify(events));
    } catch (e) { /* storage full or blocked */ }
  }

  var listeners = [];

  var store = {
    /** @returns {Array<{id:string,date:string,title:string,text:string,mood:string,tags:string[]}>} */
    all: function () { return load().slice(); },

    add: function (ev) {
      var events = load();
      events.unshift(ev);
      save(events);
      emit();
      return ev;
    },

    update: function (id, patch) {
      var events = load();
      for (var i = 0; i < events.length; i++) {
        if (events[i].id === id) {
          events[i] = Object.assign({}, events[i], patch);
          save(events);
          emit();
          return events[i];
        }
      }
      return null;
    },

    remove: function (id) {
      var events = load().filter(function (e) { return e.id !== id; });
      save(events);
      emit();
    },

    replaceAll: function (events) {
      save(Array.isArray(events) ? events : []);
      emit();
    },

    moodColor: function (mood) { return MOOD_COLORS[mood] || MOOD_COLORS.note; },

    onChange: function (fn) {
      listeners.push(fn);
      return function unsubscribe() {
        listeners = listeners.filter(function (l) { return l !== fn; });
      };
    }
  };

  function emit() {
    var snapshot = store.all();
    listeners.forEach(function (fn) {
      try { fn(snapshot); } catch (e) { /* one bad listener must not break the rest */ }
    });
  }

  /** Module registry: each feature module registers an init function.
   *  init(ChronoStore, ChronoUI) is called once by app.js on DOMContentLoaded. */
  window.ChronoRegistry = {
    _modules: [],
    register: function (name, initFn) {
      this._modules.push({ name: name, init: initFn });
    },
    bootAll: function (ctx) {
      this._modules.forEach(function (m) {
        try { m.init(ctx); } catch (e) {
          console.error("[chronofold] module failed:", m.name, e);
        }
      });
    }
  };

  window.ChronoStore = store;
})();
