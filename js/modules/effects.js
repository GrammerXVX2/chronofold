/* ==========================================================================
   Chronofold — effects.js
   Visual and interaction effects:
     1. Parallax drift for the fixed .stars background layer.
     2. "n" keyboard shortcut that triggers the add-event button.
     3. Delegated hover glow on .event-card elements.
     4. A "back to top" affordance that appears after scrolling.
   Registered with window.ChronoRegistry as the "effects" module.
   ========================================================================== */
(function () {
  "use strict";

  var GLOW_BOX_SHADOW = "0 14px 40px rgba(232,176,75,0.10), 0 0 0 1px rgba(232,176,75,0.25)";
  var TO_TOP_THRESHOLD = 400;
  var STAR_PARALLAX_FACTOR = 0.15;

  var booted = false;

  var raf = window.requestAnimationFrame
    ? function (fn) { return window.requestAnimationFrame(fn); }
    : function (fn) { return window.setTimeout(fn, 16); };

  function currentScrollY() {
    return window.scrollY ||
      window.pageYOffset ||
      (document.documentElement ? document.documentElement.scrollTop : 0) ||
      0;
  }

  function isTextEntryTarget(el) {
    if (!el || !el.tagName) {
      return false;
    }
    var tag = el.tagName.toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select";
  }

  function isDialogOpen() {
    return Boolean(document.querySelector("dialog[open]"));
  }

  function cardFromTarget(target) {
    if (target && typeof target.closest === "function") {
      return target.closest(".event-card");
    }
    return null;
  }

  /* --- 4. Back-to-top button -------------------------------------------- */

  function ensureToTopButton() {
    var existing = document.getElementById("to-top");
    if (existing) {
      return existing;
    }

    var btn = document.createElement("button");
    btn.id = "to-top";
    btn.type = "button";
    btn.setAttribute("aria-label", "Back to top");
    btn.title = "Back to top";
    btn.textContent = "\u2191";

    btn.style.position = "fixed";
    btn.style.right = "24px";
    btn.style.bottom = "24px";
    btn.style.width = "44px";
    btn.style.height = "44px";
    btn.style.padding = "0";
    btn.style.textAlign = "center";
    btn.style.lineHeight = "42px";
    btn.style.fontSize = "18px";
    btn.style.color = "#e8e6f0";
    btn.style.background = "#161b28";
    btn.style.border = "1px solid rgba(255,255,255,0.1)";
    btn.style.borderRadius = "999px";
    btn.style.cursor = "pointer";
    btn.style.boxShadow = "0 8px 24px rgba(0,0,0,0.45)";
    btn.style.transition = "opacity .2s";
    btn.style.zIndex = "50";
    btn.style.opacity = "0";
    btn.style.pointerEvents = "none";

    btn.addEventListener("click", function () {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    document.body.appendChild(btn);
    return btn;
  }

  /* --- Module init ------------------------------------------------------- */

  function init(ctx) {
    if (booted) {
      return;
    }
    booted = true;

    var stars = document.querySelector(".stars");
    var toTop = ensureToTopButton();
    var addBtn = (ctx && ctx.el && ctx.el.addBtn) ? ctx.el.addBtn : null;
    var framePending = false;

    function applyScrollState() {
      framePending = false;
      var y = currentScrollY();

      /* 1. Stars parallax. */
      if (stars) {
        stars.style.transform = "translate3d(0, " + (y * STAR_PARALLAX_FACTOR) + "px, 0)";
      }

      /* 4. Back-to-top visibility. */
      if (toTop) {
        if (y >= TO_TOP_THRESHOLD) {
          toTop.style.opacity = "1";
          toTop.style.pointerEvents = "auto";
        } else {
          toTop.style.opacity = "0";
          toTop.style.pointerEvents = "none";
        }
      }
    }

    function onScroll() {
      if (framePending) {
        return;
      }
      framePending = true;
      raf(applyScrollState);
    }

    /* 2. "n" opens the add-event dialog. */
    function onKeyDown(e) {
      if (!e || typeof e.key !== "string") {
        return;
      }
      if (e.key.toLowerCase() !== "n") {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      if (isTextEntryTarget(document.activeElement)) {
        return;
      }
      if (isDialogOpen()) {
        return;
      }
      if (addBtn && typeof addBtn.click === "function") {
        addBtn.click();
      }
    }

    /* 3. Delegated card hover glow (no per-card listeners). */
    function onMouseOver(e) {
      var card = cardFromTarget(e.target);
      if (card) {
        card.style.boxShadow = GLOW_BOX_SHADOW;
      }
    }

    function onMouseOut(e) {
      var card = cardFromTarget(e.target);
      if (card) {
        card.style.boxShadow = "";
      }
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mouseover", onMouseOver);
    document.addEventListener("mouseout", onMouseOut);

    /* Set the correct initial state (e.g. page restored mid-scroll). */
    applyScrollState();
  }

  if (window.ChronoRegistry && typeof window.ChronoRegistry.register === "function") {
    window.ChronoRegistry.register("effects", init);
  }
})();
