# Chronofold

**Chronofold** — an interactive personal timeline. Capture the moments of your life or
project, tag them, and watch them fold into a living stream.

## Features

- Add, edit and delete moments (date, title, story, mood, tags)
- Five moods with distinct colors: milestone, joy, idea, loss, note
- Live search and tag filtering
- Everything stays in your browser (localStorage) — no server, no tracking
- Export / import your timeline as JSON
- Pure static site: no build step, no dependencies

## Run

Open `index.html` directly, or serve statically:

```bash
python -m http.server 8000
```

## Tech notes

`js/store.js` defines `ChronoStore` (state + events) and `ChronoRegistry` (module
contract). Each feature module in `js/modules/` registers itself and receives the
context on boot — agents and humans can add a module by writing one self-contained
IIFE file and one `<script>` tag.
