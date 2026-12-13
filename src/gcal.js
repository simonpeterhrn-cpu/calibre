/* ---------------------------------------------------------------
   Google Calendar push-sync for Calibre calendar blocks.

   Runs entirely in the browser: Google Identity Services gives a
   short-lived access token (scope: calendar.events only — can't
   touch other calendars' settings), and blocks are written straight
   to the primary calendar through the Calendar REST API.

   - One-way: Calibre → Google. Nothing is ever read back.
   - Event ids are derived from the block id ("cal" + id), so a retry
     or a second device updates the same event instead of duplicating.
   - A per-device record of what was pushed ({blockId: signature})
     tells us which blocks changed or were removed.
   - Needs VITE_GOOGLE_CLIENT_ID (a public OAuth web client id).
   --------------------------------------------------------------- */

export const GCAL_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || "";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";
const API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
export const ON_KEY = "calibre:gcal:on";
const MAP_KEY = "calibre:gcal:map";

let tokenClient = null;
let token = null; // { value, exp }

const eventId = (blockId) => "cal" + String(blockId).toLowerCase().replace(/[^a-v0-9]/g, "");
const sigOf = (b) => JSON.stringify([b.date, b.start, b.dur, b.label, b.project || "", !!b.done]);

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load Google sign-in"));
    document.head.appendChild(s);
  });
}

/* interactive = true must come from a click (it may open a popup) */
export async function getToken(interactive) {
  if (token && token.exp > Date.now() + 60_000) return token.value;
  if (!GCAL_CLIENT_ID) throw new Error("not configured");
  await loadGis();
  return new Promise((resolve, reject) => {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: GCAL_CLIENT_ID,
      scope: SCOPE,
      callback: (r) => {
        if (r.error || !r.access_token) return reject(new Error(r.error || "denied"));
        token = { value: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 };
        resolve(token.value);
      },
      error_callback: (e) => reject(new Error(e?.type || "popup blocked")),
    });
    tokenClient.requestAccessToken({ prompt: interactive ? "consent" : "" });
  });
}

export function disconnect() {
  if (token) window.google?.accounts?.oauth2?.revoke(token.value, () => {});
  token = null;
  try {
    localStorage.removeItem(ON_KEY);
    localStorage.removeItem(MAP_KEY);
  } catch { /* ignore */ }
}

const readMap = () => { try { return JSON.parse(localStorage.getItem(MAP_KEY)) || {}; } catch { return {}; } };
const writeMap = (m) => { try { localStorage.setItem(MAP_KEY, JSON.stringify(m)); } catch { /* quota */ } };

function body(b) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [y, mo, d] = b.date.split("-").map(Number);
  if (!b.start) { // no time (e.g. a DS): all-day event
    const n = new Date(y, mo - 1, d + 1);
    const nd = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
    return {
      summary: b.label, description: b.project ? `Calibre · ${b.project}` : "Calibre",
      start: { date: b.date }, end: { date: nd }, extendedProperties: { private: { calibre: "1" } },
    };
  }
  const [h, mi] = b.start.split(":").map(Number);
  const start = new Date(y, mo - 1, d, h, mi);
  const end = new Date(start.getTime() + b.dur * 60_000);
  const f = (x) =>
    `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}` +
    `T${String(x.getHours()).padStart(2, "0")}:${String(x.getMinutes()).padStart(2, "0")}:00`;
  return {
    summary: (b.done ? "✓ " : "") + b.label,
    description: b.project ? `Calibre · ${b.project}` : "Calibre",
    start: { dateTime: f(start), timeZone: tz },
    end: { dateTime: f(end), timeZone: tz },
    extendedProperties: { private: { calibre: "1" } },
  };
}

async function call(method, url, tk, payload) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (r.status === 401) token = null;
  return r;
}

/* Make Google match `blocks`. Returns {ok, pushed, error?}. Safe to call often:
   it only talks to Google when something actually changed. */
export async function reconcile(blocks, interactive = false) {
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const map = readMap();
  const live = new Map(blocks.map((b) => [b.id, b]));

  const work = [];
  for (const b of blocks) {
    const sig = sigOf(b);
    if (map[b.id] === sig) continue;
    if (map[b.id] === undefined && b.date < todayStr) continue; // don't backfill the past
    work.push({ kind: "upsert", b, sig });
  }
  for (const id of Object.keys(map)) if (!live.has(id)) work.push({ kind: "delete", id });
  if (!work.length) return { ok: true, pushed: 0 };

  let tk;
  try { tk = await getToken(interactive); } catch { return { ok: false, error: "reconnect", pushed: 0 }; }

  let pushed = 0;
  for (const w of work) {
    if (w.kind === "delete") {
      const r = await call("DELETE", `${API}/${eventId(w.id)}`, tk);
      if (r.ok || r.status === 404 || r.status === 410) { delete map[w.id]; pushed++; }
      else return writeMap(map), { ok: false, error: `Google said ${r.status}`, pushed };
      continue;
    }
    const payload = body(w.b);
    let r = await call("POST", API, tk, { ...payload, id: eventId(w.b.id) });
    if (r.status === 409) r = await call("PUT", `${API}/${eventId(w.b.id)}`, tk, payload); // already there → update
    if (r.ok) { map[w.b.id] = w.sig; pushed++; }
    else return writeMap(map), { ok: false, error: r.status === 401 ? "reconnect" : `Google said ${r.status}`, pushed };
  }
  writeMap(map);
  return { ok: true, pushed };
}
