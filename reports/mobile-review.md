# Mobile responsiveness review — Chronofold (code-only)

Target viewport: 360×740 (typical small Android). Sources: `css/theme.css`, `index.html`, `js/modules/effects.js`. No browser used.

## Verdict: NEEDS FIXES (7 findings — P0: 0, P1: 2, P2: 3, P3: 2)

The layout skeleton is mobile-safe: everything that could overflow uses `flex-wrap`, the
dialog is `min(440px, 92vw)`, and the existing `@media (max-width: 560px)` block correctly
realigns the spine. The two real problems are interaction-level: hover-only card actions
and sub-16px inputs (iOS zoom-on-focus).

## Findings

| ID | Severity | Element (theme.css lines) | Problem | Proposed one-line CSS fix |
|----|----------|---------------------------|---------|---------------------------|
| M1 | P1 | `.event-actions` (110–111) | `opacity: 0` until `.event-card:hover` — touch has no hover, so edit/delete are effectively unreachable on mobile. Bonus hazard: `opacity: 0` elements are still hit-testable, so the invisible 66×30 hit zone at the card's top-right can receive accidental taps. | Inside the 560px block: `.event-actions { opacity: 1; } .event-head { padding-right: 64px; }` (padding reserves space so visible buttons don't cover the title). |
| M2 | P1 | `.dialog input/textarea/select` 14px (133), `.search` 15px (72) | Font sizes below 16px trigger iOS Safari zoom-on-focus; the dialog and search field zoom the viewport and the layout jitters until blur. | Inside the 560px block: `.search, .dialog input, .dialog textarea, .dialog select { font-size: 16px; }` |
| M3 | P2 | `.footer` (139–142) | `display: flex; justify-content: space-between` with no `flex-wrap`; at 320px content width the two spans are squeezed into ~160px columns wrapping to 3–4 lines each. No overflow, just ugly. | `.footer { flex-wrap: wrap; gap: 6px; }` |
| M4 | P2 | `.icon-btn` 30×30 (112–115) | Edit/delete buttons are 30px square — below the ~44px minimum tap target; made worse by M1 making them always-visible on mobile. | `.icon-btn { width: 36px; height: 36px; font-size: 16px; }` |
| M5 | P2 | `.tag-chip` (76–79) | Chip height ≈ 13px × 1.6 + 8px padding + border ≈ 31px — below 44px tap target; chips are a primary filter control on mobile. | `.tag-chip { padding: 8px 16px; }` |
| M6 | P3 | `.stars` (32–42) + effects.js:111 | `transform` is rewritten on every scroll frame (parallax). `translate3d` hints compositing, but there is no `will-change: transform`, so the layer may be promoted lazily on first scroll (jank on low-end Android). Scroll listener itself is `passive: true` and rAF-throttled — fine. | `.stars { will-change: transform; }` |
| M7 | P3 | card hover glow — effects.js:157–169 | `mouseover`/`mouseout` are emulated on touch: tapping a card applies the amber glow and it sticks until the next tap elsewhere. Cosmetic only. | Guard with `@media (hover: none)` or `matchMedia('(hover: none)')` in effects.js (JS change, not CSS). |

## Ready-to-paste CSS patch (all P0/P1 fixes)

Append after the existing `@media (max-width: 560px)` block in `css/theme.css` (or merge into it):

```css
/* Mobile fixes: card actions always visible on touch; 16px inputs stop iOS zoom-on-focus. */
@media (max-width: 560px) {
  .event-actions { opacity: 1; }
  .event-head { padding-right: 64px; } /* reserve room for the visible action buttons */
  .search,
  .dialog input,
  .dialog textarea,
  .dialog select { font-size: 16px; }
}
```

Optional P2 hardening (same block, not required for verdict):

```css
@media (max-width: 560px) {
  .footer { flex-wrap: wrap; gap: 6px; }
  .icon-btn { width: 36px; height: 36px; font-size: 16px; }
  .tag-chip { padding: 8px 16px; }
}
```

Remark: `@media (hover: none)` would be the semantically precise guard for M1 (covers
tablets/large touch screens), but the 560px block is used here per spec and matches the
existing breakpoint.

## Verified fine

- Viewport meta present: `<meta name="viewport" content="width=device-width, initial-scale=1.0">` (index.html:5).
- `.hero-actions` — `flex-wrap: wrap` (theme.css:54). At 360px the primary "+ Capture a moment" (~181px) + "Export JSON" (~128px) + 10px gap ≈ 319px just fits the 320px content width; "Import JSON" wraps to a centered second row. Graceful either way.
- `.btn` height ≈ 46px (10px padding × 2 + 15px × 1.6 line-height + border) — meets 44px tap target.
- `.search` height ≈ 50px — good tap target; `width: 100%`, no overflow.
- `.tag-row` — `flex-wrap: wrap` (theme.css:75); many chips wrap to multiple rows, no horizontal overflow.
- `.event-head` (103) and `.event-tags` (108) — `flex-wrap: wrap`; long titles/tags wrap cleanly.
- `@media (max-width: 560px)` (144–148) — spine/dot realignment math is correct: spine center at 15px, dot spans 8–20px (center 14px); same 1px offset as desktop, visually fine. Card width at 360px: 280px.
- `.dialog` width `min(440px, 92vw)` (125) → 331px at 360vw, and the UA default `max-width: calc(100% - 6px - 2em)` clamps it further to ~322px; fits with padding. Dialog height content (~600px) fits the 740px viewport; `.dialog-actions` buttons fit side by side.
- `.footer` — no horizontal overflow (span text wraps); only the cramped-columns issue (M3).
- `.hero-title` `clamp(40px, 7vw, 72px)` → 40px at 360px; "Chronofold" ≈ 220px, fits.
- `.stars` — `position: fixed; pointer-events: none` (33), pure gradients, no animation loop; scroll handler in effects.js is `{ passive: true }` (171) with rAF throttling (126–132), and the parallax uses `translate3d` (111). Only the missing `will-change` (M6) is worth adding.
- Back-to-top button created in effects.js:67–68 is exactly 44×44 — good tap target; does not collide with the dialog.
- Base body font 16px (theme.css:27); no global text below 13px except chips/badges which are non-critical metadata.
