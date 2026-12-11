---
name: verify
description: Build, launch and drive the Calibre app to verify changes end-to-end in a real browser.
---

# Verifying Calibre

Vite + React 19 single-page app; surface is a browser GUI.

## Build & serve

```bash
npm run build          # must pass first
npm run preview        # serves dist/ at http://localhost:4173 (run in background)
```

`npm run preview` serves the production build, so the service worker
(`public/sw.js`) registers too — use it over `npm run dev` when PWA
behaviour matters.

## Drive

No Playwright browsers are installed; use the system Chrome channel:

```js
const browser = await chromium.launch({ channel: "chrome", headless: true });
```

Install the `playwright` lib in the scratchpad (`npm i playwright`), not the repo.

Flows worth driving:
- Today tab is home (`.h1` = "Today"); sleep / programme / planned-today / coming-up / habits panels live in `.today-side`.
- Regulator → "Load sample data" (accept the confirm dialog) to populate state fast.
- No task list: to-dos are calendar blocks (`data.blocks`) in Planning → Week/Weekend. Click a `.cal-col` slot or
  `+ Block` to open the `.modal` editor. Leftover `data.tasks` show in a "From your old task list" panel.
- Deletions show a `.toast` with an Undo button (6 s) — no confirm dialog.
- Keyboard: `1–7` switch tabs in nav order (Today, Programme, Planning,
  Habits, Reserve, Insights, Regulator), `Space` winds/pauses timer, `N` opens a new
  block for today in the `.modal` editor. Blur any focused input first (press Escape) or shortcuts are ignored.
- Data persists in localStorage key `calibre:v2`; timer in `calibre:timer:v1`. A
  partial object such as `{ settings: { theme: "ciel" } }` is enough to seed it —
  `migrate()` fills every other field from defaults.
- Date-dependent features (Planning, Programme phases, reminders): freeze the clock
  before `goto` with `await page.clock.install({ time: new Date("2026-11-15T12:00:00") })`.
  To test "the next morning" with the same data, take `await ctx.storageState()` and open a
  new context with `{ storageState }` and a later `clock.install` time.

## Gotchas

- Supabase is optional: without a signed-in session everything runs on
  localStorage, so no cloud mocking is needed.
- Mobile layout kicks in at ≤700px (bottom nav); test at 390×780.
