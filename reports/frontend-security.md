# Chronofold — Frontend Security Review (DOM-XSS & Injection Vectors)

**Date:** 2026-12-12
**Scope:** Static frontend of Chronofold. Files reviewed (read-only audit):

- `js/store.js`
- `js/modules/render.js`
- `js/modules/filters.js`
- `js/modules/dlgedit.js`
- `js/modules/iostats.js`
- `index.html`
- `css/theme.css`
- `js/modules/apibridge.js` — **does not exist**; nothing to review.

**Scope limitation (disclosed):** `index.html:70-71` also loads `js/modules/effects.js` and `js/app.js`. These were **not** in the assigned file list and were **not reviewed**. If they contain innerHTML sinks, this verdict does not cover them.

## Verdict

**SAFE WITH NOTES** — no exploitable DOM-XSS or injection vector found in the reviewed files. Every user-controlled value that reaches an `innerHTML` sink passes through the module's `escapeHtml()`; all other user-data paths use `textContent`, `setAttribute`, or `.value` assignment. Three P3 (informational / hardening) findings only.

## Findings

| ID | Severity | File:Line | Sink | Exploit scenario | Recommended fix |
|----|----------|-----------|------|------------------|-----------------|
| F-1 | P3 | `js/modules/iostats.js:123` (title), `:128` (text), `:101-111` (tags, no per-tag length cap), `:127` (date not validated as ISO) | `store.replaceAll()` → localStorage → rendered later | Attacker-supplied import JSON with a 10 MB `title`/`text` (or 12 tags of 10 MB each) is accepted verbatim; the HTML form's `maxlength` 120/1000 (`index.html:41-42`) is **not** enforced on the import path. Consequence is storage bloat / performance degradation only — the renderer escapes everything (see F-3, "checked and clean"), so this is **not XSS**. Client-side validation only; a server-side counterpart would be the real boundary. | In `sanitizeEvents()`, clamp `title` (~200 chars), `text` (~2000), each tag (~50) and validate `date` against `^\d{4}-\d{2}-\d{2}$` (drop or blank invalid dates). |
| F-2 | P3 | `js/modules/iostats.js:10` vs `index.html:44-50` | Mood whitelist mismatch (data integrity, not injection) | `VALID_MOODS = ["note","milestone","high","low","memory"]` does not match the UI moods `["milestone","joy","idea","loss","note"]`. Importing an export that contains `"joy"` silently coerces it to `"note"` (iostats.js:129); `"high"`/`"memory"` are accepted but render as raw badge text (escaped) with fallback color (`render.js:71` map lookup misses → `--note`). No script execution is possible — mood is escaped at `render.js:198` and only ever selects a color from the fixed map. | Align `VALID_MOODS` with the dialog `<option>` values (or read them from one shared constant). |
| F-3 | P3 | `js/store.js:7,17-25` | `localStorage.getItem("chronofold.events.v1")` parsed and rendered without schema validation | Any same-origin script (browser extension, compromised dependency, XSS elsewhere on origin) can write poisoned events directly to the key, bypassing the dialog form entirely. **The chain still holds:** every field is escaped at render time (`render.js:196-207`), chips use `textContent` (`filters.js:231`), footer stats use `textContent` (`iostats.js:221`). Impact is limited to displaying escaped text and storage bloat. No fix required for XSS; optionally validate shape/mood/length on `load()` for defense in depth. | Keep `escapeHtml` as the single render-side trust boundary (already done); consider schema validation in `load()`. |

## Proof of concept

There are **no P0 or P1 findings**, so no exploit payload exists. For completeness, the "worst case" hostile payload was traced end-to-end and is neutralized at the final sink:

**Payload (import file `evil.json`):**

```json
{
  "chronofold": "v1",
  "events": [
    {
      "title": "<img src=x onerror=alert(document.cookie)>",
      "text": "</h3><script>alert(2)</script>",
      "tags": ["\"><svg onload=alert(3)>"],
      "date": "not-a-date",
      "mood": "<script>alert(4)</script>"
    }
  ]
}
```

**Code path:** `iostats.js:174` `handleImportFileChange` → `:146` `applyImport` (JSON.parse) → `:115` `sanitizeEvents` (title/text kept verbatim — F-1; mood coerced to `"note"` — F-2) → `:170` `store.replaceAll` → localStorage → `render.js` `onChange` → `buildCard`:

- title → `render.js:197` `escapeHtml(title)` → rendered as literal text `&lt;img src=x onerror=alert(document.cookie)&gt;`
- text → `render.js:202` `escapeHtml(text)` → literal text, `<script>` inert
- tags → `render.js:207` `escapeHtml(tag)` per tag; chip row also uses `filters.js:231` `chip.textContent = tag`
- mood → `render.js:198` `escapeHtml(mood)`; also F-2 coerces it to `"note"` before it ever reaches render

**Result:** alert fires zero times; the payload is displayed as inert text. The escape layer is the renderer, exactly as required.

## Checked and clean

All sinks verified with real line numbers. The escaping function found is **`escapeHtml`** (`js/modules/render.js:45-52`), which escapes `&`, `<`, `>`, `"`, `'` (in that order) — correct for both text nodes and quoted attribute contexts.

1. **`render.js:213` `li.innerHTML = html`** — the only innerHTML sink with user data. All interpolated values escaped: date `render.js:196` (`escapeHtml(formatDate(...))`, raw fallback also escaped), title `:197`, mood `:198`, text `:202`, each tag `:207`. All attribute values in the string (`data-action`, `aria-label`, classes) are static literals (`:190-193,195,210`).
2. **`render.js:184-187`** — `data-id` / `data-title` / `data-text` / `data-tags` (lowercased user data) set via `setAttribute`, which never parses HTML; safe regardless of content.
3. **`render.js:314`** — `timeline.innerHTML = ""` is a clear-only assignment (empty string), no user data.
4. **`render.js:172-182`** — `li.style.setProperty("--dot", color)`; `color` comes only from the fixed `MOOD_COLORS` map (`store.js:9-15`, `:71`) — user mood selects a color, never becomes one.
5. **`render.js:394-429` `demoEvents()` seed data** — hardcoded static strings only; safe.
6. **`filters.js:226-233` tag chips** — built with `createElement("button")` + `chip.textContent = tag` (`:231`) + `chip.setAttribute("data-tag", tag)` (`:229`); no innerHTML, tag names cannot break out.
7. **`filters.js:105` and `:187`** — `querySelectorAll("button.tag-chip.active")` / `querySelectorAll("li.event-card")`: static selectors, no interpolated user strings anywhere (selector injection: none). Search input (`:189`) is only used in `indexOf` comparisons (`:117-137`).
8. **`filters.js:161`** — `setAttribute("style", "text-align:center;…")` static string; **`filters.js:196`** — `card.style.display` only `""`/`"none"`.
9. **`iostats.js:221`** — footer stats via `target.textContent`; **`:143`** — `alert(IMPORT_ERROR)` static string; **`:52-66`** — `flashButton` uses `textContent`.
10. **`iostats.js:68-80`** — export download uses `URL.createObjectURL(blob)`; no user data enters any URL. No `javascript:` URLs anywhere in reviewed files.
11. **`dlgedit.js:252`** — `window.confirm('Delete "' + label + '"…')` interpolates `ev.title`, but `confirm()` renders plain text, no HTML parsing — not a sink. **`dlgedit.js:144-166` `fillForm`** — form fields populated via `.value` assignment (safe); **`:199-205`** reads form values into the store (render-side escaping covers output).
12. **`store.js`** — no DOM writes at all; `load()` (`:17-25`) returns parsed JSON to escaped renderers (see F-3).
13. **`css/theme.css`** — fully static; **no `url()` and no `expression()` anywhere in the file**; the only runtime style mutations in the app are `render.js:180` (fixed palette value), `filters.js:196`, `render.js:272/277` (display toggles), and `filters.js:161` (static string) — nothing dynamic enters `style`.
14. **`index.html`** — static markup, no templating; user data never enters the document source; dialog form provides `maxlength` hints (`:41-42`) and a constrained `<select>` for mood (`:44-50`).
15. **No dangerous APIs found** in any reviewed file: no `eval`, `new Function`, string-argument `setTimeout`/`setInterval`, `document.write`, `insertAdjacentHTML`, `outerHTML`, or `srcdoc`.

## Summary

The application's trust model is correct: user-controlled data (form input, imported JSON, poisoned localStorage) is treated as untrusted at the point of rendering, and the renderer is the single escape layer. The three P3 findings are validation-hardening items, not vulnerabilities.
