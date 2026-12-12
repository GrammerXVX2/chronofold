/*!
 * Chronofold - render.js
 *
 * Presentational module. Reads events from window.ChronoStore and renders
 * one <li class="event-card"> per event into <ol id="timeline">, newest
 * first (date desc, id desc as tie-break).
 *
 * Contract with other modules:
 * - Each card exposes data-id / data-title / data-text / data-tags
 *   (lowercased) for the filters module.
 * - The edit and delete buttons dispatch bubbling CustomEvents
 *   "chronofold:edit" / "chronofold:delete" with detail { id } on the card
 *   element; handling happens elsewhere.
 * - After every full rebuild a bubbling "chronofold:rendered" event is
 *   dispatched on the timeline element.
 * - Cards carry the CSS custom property --dot (per-mood colour) and get the
 *   class "visible" once they enter the viewport.
 * - On a visitor's first ever load, four demo events are seeded through
 *   store.add() (guarded by the "chronofold.seeded" localStorage flag).
 *   This is the only store mutation this module ever performs.
 */
(function () {
    "use strict";

    var SEED_KEY = "chronofold.seeded";
    var MONTH_NAMES = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
    ];

    /* Module state, assigned once during init. */
    var initialized = false;
    var timeline = null;
    var emptyState = null;
    var storeRef = null;
    var observer = null;

    /* ------------------------------------------------------------------ */
    /* Helpers                                                            */
    /* ------------------------------------------------------------------ */

    /**
     * Escapes a user-supplied string for safe interpolation into innerHTML.
     */
    function escapeHtml(value) {
        return String(value == null ? "" : value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function hasClass(element, className) {
        if (element.classList && typeof element.classList.contains === "function") {
            return element.classList.contains(className);
        }
        return (" " + String(element.className) + " ").indexOf(" " + className + " ") !== -1;
    }

    function addClass(element, className) {
        if (element.classList && typeof element.classList.add === "function") {
            element.classList.add(className);
            return;
        }
        if (!hasClass(element, className)) {
            element.className = element.className ? element.className + " " + className : className;
        }
    }

    /**
     * Dispatches a bubbling CustomEvent, with a fallback for engines that
     * predate the CustomEvent constructor.
     */
    function dispatchCustom(target, type, detail) {
        if (!target || typeof target.dispatchEvent !== "function") {
            return;
        }
        var event = null;
        if (typeof window.CustomEvent === "function") {
            event = new window.CustomEvent(type, { detail: detail, bubbles: true });
        } else if (typeof document.createEvent === "function") {
            event = document.createEvent("CustomEvent");
            event.initCustomEvent(type, true, false, detail);
        }
        if (event) {
            target.dispatchEvent(event);
        }
    }

    /**
     * "YYYY-MM-DD" -> "12 Dec 2026". Falls back to the raw value when the
     * date cannot be parsed.
     */
    function formatDate(iso) {
        var raw = iso == null ? "" : String(iso);
        var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
        if (!match) {
            return raw;
        }
        var month = parseInt(match[2], 10);
        var day = parseInt(match[3], 10);
        if (month < 1 || month > 12 || day < 1 || day > 31) {
            return raw;
        }
        return day + " " + MONTH_NAMES[month - 1] + " " + match[1];
    }

    /**
     * ISO date (YYYY-MM-DD) for <days> days before now; used for demo seeds
     * so they always land inside the past year.
     */
    function isoDaysAgo(days) {
        var d = new Date();
        d.setTime(d.getTime() - days * 86400000);
        var month = d.getMonth() + 1;
        var day = d.getDate();
        return d.getFullYear() + "-" +
            (month < 10 ? "0" : "") + month + "-" +
            (day < 10 ? "0" : "") + day;
    }

    /* ------------------------------------------------------------------ */
    /* Sorting                                                            */
    /* ------------------------------------------------------------------ */

    function compareNewestFirst(a, b) {
        var aDate = a && a.date != null ? String(a.date) : "";
        var bDate = b && b.date != null ? String(b.date) : "";
        if (aDate !== bDate) {
            return aDate > bDate ? -1 : 1;
        }
        var aId = a && a.id != null ? String(a.id) : "";
        var bId = b && b.id != null ? String(b.id) : "";
        if (aId === bId) {
            return 0;
        }
        return aId > bId ? -1 : 1;
    }

    function sortEvents(events) {
        var copy = [];
        for (var i = 0; i < events.length; i++) {
            copy.push(events[i]);
        }
        copy.sort(compareNewestFirst);
        return copy;
    }

    /* ------------------------------------------------------------------ */
    /* Card building                                                      */
    /* ------------------------------------------------------------------ */

    function buildCard(event) {
        var li = document.createElement("li");
        li.className = "event-card";

        var mood = event && event.mood ? String(event.mood) : "note";
        var title = event && event.title != null ? String(event.title) : "";
        var text = event && event.text != null ? String(event.text) : "";
        var id = event && event.id != null ? String(event.id) : "";
        var tags = event && event.tags && typeof event.tags.length === "number" ? event.tags : [];

        var tagList = [];
        for (var i = 0; i < tags.length; i++) {
            var tag = tags[i] == null ? "" : String(tags[i]);
            if (tag.length > 0) {
                tagList.push(tag);
            }
        }

        if (storeRef && typeof storeRef.moodColor === "function") {
            var color = null;
            try {
                color = storeRef.moodColor(mood);
            } catch (err) {
                color = null;
            }
            if (color && li.style && typeof li.style.setProperty === "function") {
                li.style.setProperty("--dot", color);
            }
        }

        li.setAttribute("data-id", id);
        li.setAttribute("data-title", title.toLowerCase());
        li.setAttribute("data-text", text.toLowerCase());
        li.setAttribute("data-tags", tagList.join(",").toLowerCase());

        var html = "";
        html += '<div class="event-actions">';
        html += '<button type="button" class="icon-btn" data-action="edit" aria-label="Edit event">\u270E</button>';
        html += '<button type="button" class="icon-btn" data-action="delete" aria-label="Delete event">\u2715</button>';
        html += '</div>';

        html += '<div class="event-head">';
        html += '<span class="event-date">' + escapeHtml(formatDate(event ? event.date : null)) + '</span>';
        html += '<h3 class="event-title">' + escapeHtml(title) + '</h3>';
        html += '<span class="event-mood">' + escapeHtml(mood) + '</span>';
        html += '</div>';

        if (text.length > 0) {
            html += '<p class="event-text">' + escapeHtml(text) + '</p>';
        }

        var tagSpans = "";
        for (var j = 0; j < tagList.length; j++) {
            tagSpans += '<span class="event-tag">' + escapeHtml(tagList[j]) + '</span>';
        }
        if (tagSpans !== "") {
            html += '<div class="event-tags">' + tagSpans + '</div>';
        }

        li.innerHTML = html;
        return li;
    }

    /* ------------------------------------------------------------------ */
    /* Reveal animation                                                   */
    /* ------------------------------------------------------------------ */

    function onIntersect(entries) {
        if (!observer) {
            return;
        }
        for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (entry && entry.isIntersecting && entry.target) {
                addClass(entry.target, "visible");
                observer.unobserve(entry.target);
            }
        }
    }

    function setupObserver() {
        observer = null;
        if (typeof window.IntersectionObserver !== "function") {
            return;
        }
        try {
            observer = new window.IntersectionObserver(onIntersect, { threshold: 0.1 });
        } catch (err) {
            observer = null;
        }
    }

    function revealCards(cards) {
        var i;
        if (!observer) {
            /* No IntersectionObserver available: show everything at once. */
            for (i = 0; i < cards.length; i++) {
                addClass(cards[i], "visible");
            }
            return;
        }
        observer.disconnect();
        for (i = 0; i < cards.length; i++) {
            observer.observe(cards[i]);
        }
    }

    /* ------------------------------------------------------------------ */
    /* Rendering                                                          */
    /* ------------------------------------------------------------------ */

    function updateEmptyState(cardCount) {
        if (!emptyState) {
            return;
        }
        if (cardCount > 0) {
            emptyState.setAttribute("hidden", "");
            if (emptyState.style) {
                emptyState.style.display = "none";
            }
        } else {
            emptyState.removeAttribute("hidden");
            if (emptyState.style) {
                emptyState.style.display = "";
            }
        }
    }

    /**
     * Full rebuild: replaces every card in the timeline, syncs the empty
     * state, re-arms the reveal observer and announces "chronofold:rendered".
     */
    function render(events) {
        if (!timeline) {
            return;
        }
        var list = null;
        if (events && typeof events.length === "number") {
            list = events;
        } else if (storeRef && typeof storeRef.all === "function") {
            try {
                list = storeRef.all();
            } catch (err) {
                console.error("Chronofold render: failed to read events from store", err);
                return;
            }
        }
        if (!list) {
            list = [];
        }

        var sorted = sortEvents(list);
        var fragment = document.createDocumentFragment();
        var cards = [];
        for (var i = 0; i < sorted.length; i++) {
            var card = buildCard(sorted[i]);
            cards.push(card);
            fragment.appendChild(card);
        }

        timeline.innerHTML = "";
        timeline.appendChild(fragment);

        updateEmptyState(cards.length);
        revealCards(cards);
        dispatchCustom(timeline, "chronofold:rendered", null);
    }

    /* ------------------------------------------------------------------ */
    /* Edit / delete intents (delegated; never handled in this module)    */
    /* ------------------------------------------------------------------ */

    function findAncestorCard(node) {
        var current = node;
        while (current && current !== document) {
            if (current.nodeType === 1 && hasClass(current, "event-card")) {
                return current;
            }
            current = current.parentNode;
        }
        return null;
    }

    function onTimelineClick(e) {
        var node = e && e.target ? e.target : null;
        var button = null;
        while (node && node !== timeline) {
            if (node.nodeType === 1 && typeof node.getAttribute === "function" &&
                node.getAttribute("data-action")) {
                button = node;
                break;
            }
            node = node.parentNode;
        }
        if (!button) {
            return;
        }
        var action = button.getAttribute("data-action");
        if (action !== "edit" && action !== "delete") {
            return;
        }
        var card = findAncestorCard(button);
        if (!card) {
            return;
        }
        var id = card.getAttribute("data-id");
        if (id == null || id === "") {
            return;
        }
        dispatchCustom(card, action === "edit" ? "chronofold:edit" : "chronofold:delete", { id: id });
    }

    /* ------------------------------------------------------------------ */
    /* First-visit demo seed                                              */
    /* ------------------------------------------------------------------ */

    function readSeedFlag() {
        try {
            var storage = window.localStorage;
            if (storage && typeof storage.getItem === "function") {
                return storage.getItem(SEED_KEY) !== null;
            }
        } catch (err) {
            /* Storage unavailable (private mode etc.): treat as unseeded.
               The "only seed an empty store" check keeps this safe. */
        }
        return false;
    }

    function markSeeded() {
        try {
            var storage = window.localStorage;
            if (storage && typeof storage.setItem === "function") {
                storage.setItem(SEED_KEY, "1");
            }
        } catch (err) {
            /* Non-fatal: worst case the demo seeds again next visit. */
        }
    }

    function demoEvents() {
        return [
            {
                id: "demo-apartment",
                date: isoDaysAgo(40),
                title: "Moved into a new apartment",
                text: "Boxes everywhere, but the morning light in the kitchen already feels like home.",
                mood: "milestone",
                tags: ["home", "fresh-start"]
            },
            {
                id: "demo-marathon",
                date: isoDaysAgo(83),
                title: "First marathon finish",
                text: "Four hours and twelve minutes. Legs like lead, heart like thunder, tears at the line.",
                mood: "joy",
                tags: ["running"]
            },
            {
                id: "demo-pottery",
                date: isoDaysAgo(180),
                title: "Started learning pottery",
                text: "The first bowl came out lopsided and quietly wonderful. The wheel is humbling.",
                mood: "idea",
                tags: ["hobby", "craft"]
            },
            {
                id: "demo-library",
                date: isoDaysAgo(300),
                title: "Shipped my first open-source library",
                text: "v1.0.0 is out. Three strangers starred it within the hour.",
                mood: "note",
                tags: ["code", "open-source"]
            }
        ];
    }

    /**
     * Runs once, strictly before the first render: marks the visit flag and,
     * when the store is still empty, seeds four demo events via store.add().
     * Called before the onChange subscription, so the adds cannot trigger a
     * rebuild; the single initial build happens right after in init().
     */
    function seedIfFirstVisit() {
        if (!storeRef || typeof storeRef.add !== "function") {
            return;
        }
        if (readSeedFlag()) {
            return;
        }
        markSeeded();
        var existing = null;
        try {
            existing = storeRef.all();
        } catch (err) {
            return;
        }
        if (existing && existing.length > 0) {
            return;
        }
        var demos = demoEvents();
        for (var i = 0; i < demos.length; i++) {
            try {
                storeRef.add(demos[i]);
            } catch (err) {
                console.error("Chronofold render: failed to seed demo event", err);
                break;
            }
        }
    }

    /* ------------------------------------------------------------------ */
    /* Init                                                               */
    /* ------------------------------------------------------------------ */

    function init(ctx) {
        if (initialized) {
            return;
        }
        initialized = true;

        var el = ctx && ctx.el ? ctx.el : {};
        timeline = el.timeline || document.getElementById("timeline");
        emptyState = el.empty || document.getElementById("empty-state");
        storeRef = window.ChronoStore;

        if (!timeline) {
            console.error("Chronofold render: #timeline element not found");
            return;
        }
        if (!storeRef || typeof storeRef.all !== "function" ||
            typeof storeRef.onChange !== "function") {
            console.error("Chronofold render: window.ChronoStore is unavailable");
            return;
        }

        /* One-time demo seed, strictly before the first render. */
        seedIfFirstVisit();

        /* Rebuild on every store change. */
        storeRef.onChange(function (events) {
            render(events);
        });

        /* One delegated listener serves every card's edit/delete buttons. */
        if (typeof timeline.addEventListener === "function") {
            timeline.addEventListener("click", onTimelineClick);
        }

        setupObserver();

        /* Single initial build (the seeding above causes no extra rebuilds). */
        render(null);
    }

    /* Fallback used only when ChronoRegistry is unavailable. */
    function bootstrapWithoutRegistry() {
        init({
            el: {
                timeline: document.getElementById("timeline"),
                empty: document.getElementById("empty-state")
            }
        });
    }

    if (window.ChronoRegistry && typeof window.ChronoRegistry.register === "function") {
        window.ChronoRegistry.register("render", init);
    } else if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootstrapWithoutRegistry);
    } else {
        bootstrapWithoutRegistry();
    }
})();
