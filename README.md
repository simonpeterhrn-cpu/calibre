# Calibre

A productivity instrument built with watchmaking precision — a Today
dashboard, focus timer, task manifest with session estimates, custom
projects, habit tracker, sleep reserve and weekly insights.

React 19 + Vite, installable as a PWA (works offline), with an optional
Supabase cloud sync (magic-link auth, per-user rows, Row Level Security,
live cross-device updates via Realtime).

## Run locally

```
npm install
npm run dev
```

## Cloud sync (optional)

1. Create a Supabase project and run `supabase-setup.sql` in its SQL Editor.
2. In the dashboard: enable Email auth, and set the Site URL / redirect
   allow-list to your deployed URL (see notes at the bottom of the SQL file).
3. Copy `.env.example` to `.env.local` and fill in your project URL and anon key.

Without keys — or without signing in — the app runs fully on localStorage.

## Notes

- The timer is wall-clock based: it stays accurate in background tabs,
  shows the countdown in the tab title, and survives page refreshes.
- Keyboard shortcuts: `Space` wind/pause · `1–6` switch tabs · `N` new entry.
- Deletions show an Undo toast for six seconds instead of a confirm dialog.
- Backup: Regulator → Backup exports all data as JSON and restores from it.
- Dates use the local timezone (Europe/Paris safe), not UTC.
- "Load sample data" in the Regulator tab populates demo content;
  "Reset all data" clears everything.

## Google Calendar sync (optional)

Calendar blocks are pushed one-way (Calibre → Google) to your primary
Google Calendar from the browser, a couple of seconds after each change.

1. Google Cloud Console → new project → APIs & Services → enable **Google Calendar API**.
2. OAuth consent screen: External, add your own Google account as a **test user**.
3. Credentials → Create credentials → **OAuth client ID** → Web application.
   Authorised JavaScript origins: your deployed URL and `http://localhost:5173`.
4. Put the client id in `.env.local` (and in Vercel's environment variables):
   `VITE_GOOGLE_CLIENT_ID=…apps.googleusercontent.com`
5. Regulator → Google Calendar → **Connect Google** (once per device).

Notes: only the `calendar.events` scope is requested. Access tokens last about
an hour; if one lapses, Regulator shows "Reconnect". A block removed on a
device that never synced it can't be deleted from Google by that device.
