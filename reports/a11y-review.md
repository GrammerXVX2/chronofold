# Accessibility Review — Chronofold static site

- Scope: `index.html`, `css/theme.css`, `js/modules/render.js`, `js/modules/filters.js`, `js/modules/dlgedit.js`, `js/modules/iostats.js`, `js/modules/effects.js`, `js/modules/apibridge.js` (code-only review, WCAG 2.1 AA)
- Date: 2026-12-12
- **Verdict: GAPS — 13 findings (P0: 0, P1: 4, P2: 4, P3: 5)**
- No blockers: every core flow (add, edit, delete, filter, export/import) is operable by keyboard and all color pairs pass contrast. The gaps are accessible names, exposed state, focus visibility, status announcements and motion preferences.

## Findings

| ID | Severity | WCAG SC | Location | Problem | Fix |
|----|----------|---------|----------|---------|-----|
| A11Y-01 | P1 | 4.1.2 / 3.3.2 (also F68) | `index.html:24` | Search input has no accessible name — only `placeholder="Search moments…"`, which is not a reliable label (disappears on input, inconsistently announced). | Add `aria-label="Search moments"` to the input. |
| A11Y-02 | P1 | 4.1.2 / 1.4.1 | `filters.js:225-233` (creation), `:274` (toggle), `:104-114` (state read back from class) | Tag chips are real `<button type="button">` (good) but the active state is a CSS class only (`tag-chip active`), toggled via class string manipulation. Screen readers never hear "pressed", and the active state is conveyed by color/border alone. | Set `aria-pressed="true"/"false"` when building chips and in the click handler (patch below). |
| A11Y-03 | P1 | 2.4.7 | `theme.css:110-111` with `render.js:190-193` | `.event-actions { opacity: 0 }` is revealed only by `.event-card:hover .event-actions`. Edit/delete buttons stay in the tab order (opacity does not remove them), so a keyboard user Tabs onto a completely invisible button — focus is on nothing perceivable. | Add `.event-card:focus-within .event-actions { opacity: 1; }` so focus also reveals the buttons. |
| A11Y-04 | P1 | 2.4.7 | `theme.css:130-135` | `.dialog input, .dialog textarea, .dialog select { … outline: none; }` but the focus rule at line 135 covers only `input, textarea`. The Mood `<select>` is left with `outline: none` and **no** focus indicator of any kind. | Add `.dialog select:focus { border-color: var(--accent); }` (or drop `select` from the `outline: none` rule). |
| A11Y-05 | P2 | 4.1.3 | Absent everywhere; injection points: `dlgedit.js:183-221` (submit → add/update), `:242-257` (delete), `filters.js:170-178` ("Nothing matches these filters." shown/hidden), `iostats.js:52-66` (button label flashes to "Nothing to export"), `index.html:62` (`#footer-stats` silently updates) | No `aria-live` region exists. Saving, updating, deleting, filter results and stats changes are all silent for screen-reader users (a full re-render replaces the DOM, so nothing is implicitly announced). | Add one visually-hidden `aria-live="polite"` region before `</body>` and set its text at the events above (patch below). |
| A11Y-06 | P2 | 2.4.3 / 2.4.7 | `effects.js:64-82` (created with `opacity: 0`, `pointer-events: none`), `:114-123` (scroll toggles opacity/pointer-events only) | The dynamically inserted back-to-top button stays in the tab order while invisible: at the top of the page a Tab stop lands on a 44×48 nothing. `pointer-events: none` blocks the mouse but not keyboard focus. | Also toggle `visibility: "hidden"`/`"visible"` in `applyScrollState()` (visibility removes it from tab order). |
| A11Y-07 | P2 | 2.3.3 (AAA, accepted AA best practice) | `theme.css:94-95` (`.event-card` opacity/transform reveal), `:60` (`.btn` transform transition), `:111`, `effects.js:85` (`scrollTo({ behavior: "smooth" })`) | No `@media (prefers-reduced-motion: reduce)` anywhere. Scroll-reveal animation (movement + fade), button lift and smooth scrolling always run for users who asked the OS for reduced motion. | Add the media-query block in the patch; gate the JS smooth scroll on `matchMedia`. |
| A11Y-08 | P2 | 2.1.4 (A) | `effects.js:135-154` | Verified: the global "n" shortcut **does** check Ctrl/Meta/Alt (`:142`), text-entry focus for `input/textarea/select` (`:145`, via `isTextEntryTarget`), and open dialogs (`:148`). It does **not** check `e.shiftKey`, `document.activeElement.isContentEditable`, or `e.isComposing`, and the shortcut cannot be turned off or remapped — a bare character-key shortcut, which SC 2.1.4 requires to be disable/remap/active-only-on-focus (speech-input users saying "n" can open the dialog). | Add `if (e.shiftKey) return;` and a contentEditable guard; ideally gate the shortcut behind a user preference or document how to disable it. |
| A11Y-09 | P3 | 1.3.1 | `render.js:197` (`<h3 class="event-title">`) vs `index.html:13` (only `<h1>`) | The visible page skips heading levels h1 → h3 (the only `h2`, `index.html:39`, exists inside the closed dialog). Section headings in cards are fine content-wise; the level order is not. | Render event titles as `<h2>` (they are sections under the h1), or give the timeline a visually-hidden `<h2>` and keep cards at `h3`. |
| A11Y-10 | P3 | 4.1.2 (enhancement) | `index.html:37-39` | `<dialog id="event-dialog">` has an `h2 id="dialog-title"` whose text changes between "Capture a moment" / "Edit moment" (`dlgedit.js:177, 236`), but the dialog is not `aria-labelledby` it — some AT announce an untitled dialog. | Add `aria-labelledby="dialog-title"` to the `<dialog>`. |
| A11Y-11 | P3 | 2.4.6 (best practice) | `render.js:191-192` | Every card's buttons are `aria-label="Edit event"` / `"Delete event"` — labels exist (good) but are identical across all cards, giving no context about which moment is affected. | Build the label from the escaped title: `'aria-label="Edit moment: ' + escapeHtml(title) + '"'`. |
| A11Y-12 | P3 | 1.1.1 / decorative text | `index.html:32` | Empty-state glyph `✦` is plain text content and will be announced ("white four-pointed star…" or similar) before the actual message. The surrounding `.empty` message is fine. | Add `aria-hidden="true"` to `.empty-glyph`. |
| A11Y-13 | P3 | 2.4.3 (robustness) | `dlgedit.js:114-133` | Verified: focus restore on close is **not** implemented manually; it relies on native `<dialog>` behavior (`showModal()`/`close()` re-focus the previously focused element per HTML spec — nothing in the code breaks this, and `focusTitle()` at `:136-141` only moves focus inward on open). The legacy fallback path (`setAttribute("open")`, `:121,131`) has no restore at all. Esc-cancel and the Cancel button both close via `closeDialog()`. | Acceptable for modern browsers; if the legacy fallback matters, store `document.activeElement` in `showDialog()` and re-focus it in `closeDialog()`. |

## Color contrast — computed (WCAG formula: L = 0.2126·R + 0.7152·G + 0.0722·B, linearized channels; ratio = (L1+0.05)/(L2+0.05))

All pairs **pass**; no contrast fix is required. Thresholds: normal text 4.5:1, large text (≥18pt/14pt bold) 3:1, non-text UI 3:1.

| Foreground | Background | Where | Ratio | Normal 4.5:1 | Large 3:1 |
|---|---|---|---|---|---|
| `--ink-dim` `#9a97ad` | `--panel` `#161b28` | event text/date/mood, dialog labels | **6.06:1** | PASS | PASS |
| `--ink-dim` `#9a97ad` | `--bg` `#0b0e14` | hero-sub, footer, empty state, no-matches hint | 6.81:1 | PASS | PASS |
| `--ink-dim` `#9a97ad` | `--bg-soft` `#11151f` | idle tag chips | 6.43:1 | PASS | PASS |
| `--ink-dim` `#9a97ad` | `#33302d` (accent-soft 14% over panel) | `.event-mood` | 4.62:1 | PASS (barely) | PASS |
| `--accent` `#e8b04b` | `--bg` `#0b0e14` | hero ".accent", empty glyph | **9.88:1** | PASS | PASS |
| `--accent` `#e8b04b` | `--panel` `#161b28` | active chip text on panel family | 8.79:1 | PASS | PASS |
| `--accent` `#e8b04b` | `#2f2b25` (accent-soft 14% over bg-soft) | `.tag-chip.active` | 7.19:1 | PASS | PASS |
| `--ink` `#e8e6f0` | `--panel` `#161b28` | titles, buttons | 13.92:1 | PASS | PASS |
| `--ink` `#e8e6f0` | `--bg-soft` `#11151f` | inputs | 14.78:1 | PASS | PASS |
| `#6fb3e8` (`--idea`) | `#1f2a3b` (idea 10% over panel) | `.event-tag` | 6.39:1 | PASS | PASS |
| `#1a1408` | `--accent` `#e8b04b` | `.btn-primary` text | 9.36:1 | PASS | PASS |
| mood dots (`--milestone/joy/idea/loss/note`) | `--panel` | `.event-card::before` | 8.79 / 9.07 / 7.60 / 4.76 / 7.92:1 | 1.4.11 non-text: all PASS | — |

Closest call: `--ink-dim` on the `.event-mood` tint at 4.62:1 (passes by 0.12). If it is ever edited, lighten `--ink-dim` to `#a6a3b8` (7.0:1 on panel) to restore headroom.

## Minimal patch

### 1. HTML (`index.html`)

```html
<!-- line 24: accessible name for search -->
<input id="search" class="search" type="search" placeholder="Search moments…" aria-label="Search moments">

<!-- line 32: decorative glyph -->
<div class="empty-glyph" aria-hidden="true">✦</div>

<!-- line 37: label the dialog from its heading -->
<dialog id="event-dialog" class="dialog" aria-labelledby="dialog-title">

<!-- before </body> (after line 63): single status region -->
<div id="a11y-status" class="visually-hidden" aria-live="polite"></div>
```

### 2. CSS (`css/theme.css` — append)

```css
/* screen-reader-only live region */
.visually-hidden {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
  overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%);
  white-space: nowrap; border: 0;
}

/* keyboard focus (A11Y-03, A11Y-04 + visible outlines on custom buttons) */
.event-card:focus-within .event-actions { opacity: 1; }
.dialog select:focus { border-color: var(--accent); }
.btn:focus-visible, .icon-btn:focus-visible, .tag-chip:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 2px;
}

/* motion (A11Y-07) */
@media (prefers-reduced-motion: reduce) {
  .event-card { opacity: 1; transform: none; transition: none; }
  .btn, .event-actions, .icon-btn { transition: none; }
  .btn:hover { transform: none; }
}
```

### 3. JS

`filters.js` — expose chip state:

```js
// in renderChips(), after line 230 (chip.className = …):
chip.setAttribute("aria-pressed", has(keep, tag) ? "true" : "false");

// in the tagRow click handler, replace line 274:
var active = toggleClassName(chip, "active"); // already returns true when newly active
chip.setAttribute("aria-pressed", active ? "true" : "false");
```

Shared announcer (define once, e.g. in `dlgedit.js` before the registry.register callback, or inline in each module):

```js
function announce(msg) {
  var el = document.getElementById("a11y-status");
  if (!el) return;
  el.textContent = "";
  window.setTimeout(function () { el.textContent = msg; }, 30);
}
```

Injection points:

```js
// dlgedit.js handleSubmit — just before closeDialog() (line 220):
announce(editingId ? "Moment updated." : "Moment captured.");

// dlgedit.js handleDelete — after store.remove(detail.id) (line 254):
announce('"' + label + '" deleted.');

// filters.js updateNoMatches — after line 177 (el.hidden = …):
announce(el.hidden ? "" : "No moments match the current filters.");
```

`effects.js` — invisible button out of tab order + reduced-motion scroll + shortcut hardening:

```js
// line 82, alongside opacity initial state:
btn.style.visibility = "hidden";

// applyScrollState() lines 116-122, inside both branches:
toTop.style.visibility = (y >= TO_TOP_THRESHOLD) ? "visible" : "hidden";

// line 85 click handler:
var reduceMotion = window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });

// onKeyDown, after line 142:
if (e.shiftKey) return;
var ae = document.activeElement;
if (ae && ae.isContentEditable) return;
```

`render.js` — heading order + contextual labels:

```js
// line 197: h3 → h2 (resolves the h1→h3 skip; dialog h2 remains valid in-flow)
html += '<h2 class="event-title">' + escapeHtml(title) + '</h2>';

// lines 191-192: context-specific names (escapeHtml already escapes quotes)
html += '<button type="button" class="icon-btn" data-action="edit" aria-label="Edit moment: ' + escapeHtml(title) + '">\u270E</button>';
html += '<button type="button" class="icon-btn" data-action="delete" aria-label="Delete moment: ' + escapeHtml(title) + '">\u2715</button>';
```

(`.event-title` styles are class-based, so the h2→h3 change needs no CSS edit; keep `.dialog h2` as-is.)

## Verified fine

- **Contrast:** every foreground/background pair in the theme passes AA for its use, including alpha-composited tints (`.event-mood` 4.62:1 is the only close call) and all five mood dots for non-text contrast 1.4.11 (≥4.76:1).
- **`<dialog>` semantics:** native `showModal()` (`dlgedit.js:118-119`) gives the native focus trap, inert background and Esc-cancel for free; a visible Cancel button (`index.html:54`) closes via `closeDialog()`; Esc needs no extra handling. Form uses implicit wrapping labels for all five fields (`index.html:40-52`) — no orphaned inputs.
- **Icon buttons:** edit/delete render with `aria-label="Edit event"` / `"Delete event"` (`render.js:191-192`); the dynamically created back-to-top button has `aria-label="Back to top"` and a 44×44 px target (`effects.js:57-68`) — meets 2.5.8 (24 px).
- **Tag chips are real `<button type="button">`** (`filters.js:227-228`), keyboard operable via the delegated click listener (Enter/Space fire click on buttons).
- **Buttons and chips keep the UA default focus outline** — `outline: none` is set only on `.search` and dialog fields, both of which have a `:focus` border-color change (`theme.css:74, 135`) except the select (A11Y-04).
- **Decoration hidden:** `.stars` (`index.html:10`) and `.spine` (`index.html:29`) are `aria-hidden="true"`; the mood dot is a CSS `::before` with `content: ""`; `escapeHtml` is applied to every user value interpolated into card HTML (`render.js:196-211`).
- **Status indicator not color-only:** the apibridge footer dot is paired with a text label "API connected"/"local mode" (`apibridge.js:90-91`).
- **Destructive/import actions confirmed** via native `window.confirm` (`dlgedit.js:252`, `iostats.js:166`) — keyboard accessible; native validation (`required`, `maxlength`) on dialog fields.
- **No autoplaying/carousel motion, no flashing content** (SC 2.3.1 n/a); the reveal uses IntersectionObserver with a no-IO fallback that shows everything at once (`render.js:246-259`), and cards removed from filters use `display: none` so they leave the tab order.
- `lang="en"`, descriptive `<title>`, valid list semantics (`<ol id="timeline">` → `<li>`) all present.
