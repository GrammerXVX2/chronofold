/*!
 * Chronofold — filters.js
 * Tag-chip filtering plus debounced search over the rendered event cards.
 *
 * Expects:
 *   window.ChronoStore    — .all() -> [{ tags: string[], ... }], .onChange(fn) -> unsubscribe
 *   window.ChronoRegistry — .register(name, initFn); init runs once on DOMContentLoaded
 *   ctx.el.search   — <input id="search" type="search">
 *   ctx.el.tagRow   — <div id="tag-row">
 *   ctx.el.timeline — <ol id="timeline"> holding <li class="event-card"> cards carrying
 *                     data-title / data-text (lowercased) and data-tags ("a,b,c", lowercased).
 *   The render module dispatches "chronofold:rendered" (bubbles: true) on #timeline
 *   after every rebuild; this module listens for it on document.
 */
(function () {
  "use strict";

  var SEARCH_DEBOUNCE_MS = 150;
  var NO_MATCHES_ID = "no-matches";

  /* Idempotency: never register or boot twice (e.g. script included twice). */
  if (window.__chronofoldFiltersRegistered) {
    return;
  }
  window.__chronofoldFiltersRegistered = true;

  var booted = false;

  /* ---------- small helpers ---------- */

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function trim(value) {
    return String(value == null ? "" : value).trim();
  }

  function hasClassName(el, cls) {
    return (" " + el.className + " ").indexOf(" " + cls + " ") !== -1;
  }

  function toggleClassName(el, cls) {
    var parts = el.className.split(/\s+/);
    var kept = [];
    var had = false;
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === cls) {
        had = true;
      } else if (parts[i]) {
        kept.push(parts[i]);
      }
    }
    if (!had) {
      kept.push(cls);
    }
    el.className = kept.join(" ");
    return !had;
  }

  function debounce(fn, waitMs) {
    var timer = null;
    return function () {
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(fn, waitMs);
    };
  }

  /* ---------- tag logic ---------- */

  /* Union of all tags across events: lowercased, trimmed, unique, sorted. */
  function collectTags(events) {
    var seen = {};
    var tags = [];
    for (var i = 0; i < events.length; i++) {
      var list = (events[i] && events[i].tags) || [];
      for (var j = 0; j < list.length; j++) {
        var tag = trim(list[j]).toLowerCase();
        if (tag && !has(seen, tag)) {
          seen[tag] = true;
          tags.push(tag);
        }
      }
    }
    tags.sort();
    return tags;
  }

  function cardTagSet(card) {
    var raw = card.getAttribute("data-tags") || "";
    var parts = raw.split(",");
    var set = {};
    for (var i = 0; i < parts.length; i++) {
      var tag = trim(parts[i]).toLowerCase();
      if (tag) {
        set[tag] = true;
      }
    }
    return set;
  }

  function activeTagsIn(row) {
    var chips = row ? row.querySelectorAll("button.tag-chip.active") : [];
    var tags = [];
    for (var i = 0; i < chips.length; i++) {
      var tag = chips[i].getAttribute("data-tag");
      if (tag) {
        tags.push(tag);
      }
    }
    return tags;
  }

  /* Empty query matches everything; otherwise match title, text or any single tag. */
  function matchesSearch(card, query) {
    if (!query) {
      return true;
    }
    var title = (card.getAttribute("data-title") || "").toLowerCase();
    var text = (card.getAttribute("data-text") || "").toLowerCase();
    if (title.indexOf(query) !== -1) {
      return true;
    }
    if (text.indexOf(query) !== -1) {
      return true;
    }
    var tags = (card.getAttribute("data-tags") || "").split(",");
    for (var i = 0; i < tags.length; i++) {
      var tag = trim(tags[i]).toLowerCase();
      if (tag && tag.indexOf(query) !== -1) {
        return true;
      }
    }
    return false;
  }

  /* No active chips -> match; otherwise the card must carry every active tag (AND). */
  function matchesTags(card, activeTags) {
    if (activeTags.length === 0) {
      return true;
    }
    var set = cardTagSet(card);
    for (var i = 0; i < activeTags.length; i++) {
      if (!has(set, activeTags[i])) {
        return false;
      }
    }
    return true;
  }

  /* ---------- "no matches" hint (not the render module's empty state) ---------- */

  function ensureNoMatches(timeline) {
    var el = document.getElementById(NO_MATCHES_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = NO_MATCHES_ID;
      el.hidden = true;
      el.setAttribute("style", "text-align:center;color:#9a97ad;padding:30px 0");
      el.textContent = "Nothing matches these filters.";
    }
    if (!el.parentNode && timeline && timeline.parentNode) {
      timeline.parentNode.insertBefore(el, timeline.nextSibling);
    }
    return el;
  }

  function updateNoMatches(timeline, visibleCount, cardCount) {
    var el = ensureNoMatches(timeline);
    if (!el) {
      return;
    }
    /* Hidden when anything is visible OR the timeline itself is empty
       (the render module's own empty state covers that case). */
    el.hidden = !(cardCount > 0 && visibleCount === 0);
  }

  /* ---------- core: apply combined search + tag filters ---------- */

  function applyFilters(ctx) {
    var timeline = ctx.el.timeline;
    if (!timeline) {
      return;
    }
    var cards = timeline.querySelectorAll("li.event-card");
    var search = ctx.el.search;
    var query = trim(search && search.value ? search.value : "").toLowerCase();
    var activeTags = activeTagsIn(ctx.el.tagRow);
    var visibleCount = 0;

    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var show = matchesSearch(card, query) && matchesTags(card, activeTags);
      card.style.display = show ? "" : "none";
      if (show) {
        visibleCount++;
      }
    }

    updateNoMatches(timeline, visibleCount, cards.length);
  }

  /* Rebuild chips from the store, preserving active state by tag name. */
  function renderChips(ctx) {
    var row = ctx.el.tagRow;
    if (!row) {
      return;
    }
    var store = window.ChronoStore;
    var events = (store && typeof store.all === "function") ? store.all() : [];
    var tags = collectTags(events);

    var keep = {};
    var previous = activeTagsIn(row);
    for (var p = 0; p < previous.length; p++) {
      keep[previous[p]] = true;
    }

    while (row.firstChild) {
      row.removeChild(row.firstChild);
    }

    for (var i = 0; i < tags.length; i++) {
      var tag = tags[i];
      var chip = document.createElement("button");
      chip.type = "button";
      chip.setAttribute("data-tag", tag);
      chip.className = has(keep, tag) ? "tag-chip active" : "tag-chip";
      chip.setAttribute("aria-pressed", has(keep, tag) ? "true" : "false");
      chip.textContent = tag;
      row.appendChild(chip);
    }
  }

  /* ---------- chip click (delegated, survives chip re-renders) ---------- */

  function findChip(node) {
    while (node && node !== document) {
      if (node.nodeType === 1 && node.tagName === "BUTTON" && hasClassName(node, "tag-chip")) {
        return node;
      }
      node = node.parentNode;
    }
    return null;
  }

  /* ---------- init ---------- */

  function init(ctx) {
    if (booted || !ctx || !ctx.el) {
      return;
    }
    booted = true;

    var search = ctx.el.search;
    var tagRow = ctx.el.tagRow;

    if (search) {
      search.addEventListener(
        "input",
        debounce(function () {
          applyFilters(ctx);
        }, SEARCH_DEBOUNCE_MS)
      );
    }

    if (tagRow) {
      tagRow.addEventListener("click", function (event) {
        var chip = findChip(event.target);
        if (!chip) {
          return;
        }
        var active = toggleClassName(chip, "active");
        chip.setAttribute("aria-pressed", active ? "true" : "false");
        applyFilters(ctx);
      });
    }

    /* Re-apply current filtering after every timeline rebuild. */
    document.addEventListener("chronofold:rendered", function () {
      applyFilters(ctx);
    });

    /* Data changed: rebuild chips (keeping active ones), then re-filter. */
    var store = window.ChronoStore;
    if (store && typeof store.onChange === "function") {
      store.onChange(function () {
        renderChips(ctx);
        applyFilters(ctx);
      });
    }

    /* Initial build. */
    renderChips(ctx);
    applyFilters(ctx);
  }

  function register() {
    if (window.ChronoRegistry && typeof window.ChronoRegistry.register === "function") {
      window.ChronoRegistry.register("filters", init);
      return true;
    }
    return false;
  }

  if (!register()) {
    document.addEventListener("DOMContentLoaded", function () {
      register();
    });
  }
})();
