import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { supabase } from "./supabase";
import { GCAL_CLIENT_ID, ON_KEY as GCAL_ON_KEY, getToken as gcalToken, reconcile as gcalReconcile, disconnect as gcalDisconnect } from "./gcal";

/* ============================================================
   CALIBRE — a productivity instrument built with watchmaking
   precision.

   DESIGN TOKENS (cyan/deep-blue theme, matches the gradient)
   --------------------------------------------------------
   --brass      #56e1e8   primary accent (hands / active)   [cyan]
   --brass-lo   #2ab8c0   pressed accent
   --anthracite rgba(2,18,70,.58)  panels
   --steel      rgba(86,225,232,.18) borders / tracks
   --case       rgba(86,225,232,.75) structural rules
   --parchment  rgba(5,25,80,.55)  light surface
   --crimson    #ff6b6b   alerts / overdue
   --jade       #4ecdc4   success / completed streaks
   --ivory      #e8f4ff   primary text
   --slate      #6fa8c8   muted text

   TYPE (loaded via <link> in index.html)
   Fraunces — display serif · IBM Plex Sans — UI · IBM Plex Mono — data
   ============================================================ */

const KEY = "calibre:v2";
const TIMER_KEY = "calibre:timer:v1";
const REMIND_KEY = "calibre:reminders:v1";
const DAY = 86400000;

/* Local calendar date (Europe/Paris etc.) — NOT UTC.
   'sv-SE' locale formats as YYYY-MM-DD. */
const dateStr = (ms) => new Date(ms).toLocaleDateString("sv-SE");
const todayStr = () => dateStr(Date.now());

/* nuit: deep blue over the animated gradient (default) · ciel: light ·
   noir: flat black and greys, no gradient. chrome = browser UI colour. */
const THEMES = {
  nuit: { label: "Nuit", desc: "deep blue", chrome: "#020d2e" },
  ciel: { label: "Ciel", desc: "light", chrome: "#cfe2f1" },
  noir: { label: "Noir", desc: "black", chrome: "#191919" },
};
const DEFAULT_SETTINGS = { work: 25, break: 5, longBreak: 15, cycles: 4, sound: true, autoBreak: true, autoWork: false, targetBed: "23:00", targetWake: "07:00", reminders: false, theme: "nuit" };

/* palette for user-defined projects — hues that sit well on the deep blue */
const PROJECT_COLORS = ["#56e1e8", "#4ecdc4", "#ff6b6b", "#ffc46b", "#b98bff", "#6b9bff"];
const DEFAULT_PROJECTS = ["Resale", "Studio", "Admin", "Teaching", "Personal"]
  .map((name, i) => ({ name, color: PROJECT_COLORS[i % PROJECT_COLORS.length] }));

const emptyData = () => ({
  tasks: [],
  habits: [],
  sleepLog: {}, // wake-up date -> {bed, wake, hours}
  sleepPending: null, // {bed, date}: "going to bed" pressed, waiting for "I'm up"
  sessions: [], // {date, mode, minutes, taskId, project}
  completedSessions: 0,
  focusMinutesTotal: 0,
  settings: { ...DEFAULT_SETTINGS },
  notes: "",
  projects: DEFAULT_PROJECTS.map((p) => ({ ...p })),
  programDone: {}, // program item id -> true
  blocks: [], // calendar: {id, date, start "HH:MM", dur (min), label, project, taskId, done}
});

/* bring data written by older versions of the app up to the current shape */
function migrate(d) {
  if (!d || typeof d !== "object") return emptyData();
  const out = { ...emptyData(), ...d };
  out.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
  if (!Array.isArray(out.projects) || out.projects.length === 0) {
    out.projects = DEFAULT_PROJECTS.map((p) => ({ ...p }));
  }
  if (!out.programDone || typeof out.programDone !== "object") out.programDone = {};
  if (!Array.isArray(out.blocks)) out.blocks = [];
  if (!out.sleepPending || typeof out.sleepPending !== "object" || !out.sleepPending.bed) out.sleepPending = null;
  /* sleepLog used to be date -> hours (a plain number); now it's
     date -> {bed, wake, hours} so bedtime/wake-time can be logged too */
  const norm = {};
  for (const [ds, v] of Object.entries(out.sleepLog || {})) {
    if (typeof v === "number") norm[ds] = { bed: null, wake: null, hours: v };
    else if (v && typeof v === "object") norm[ds] = { bed: v.bed || null, wake: v.wake || null, hours: v.hours || 0 };
  }
  out.sleepLog = norm;
  return out;
}

/* Optional sample content — only loaded on demand from the Regulator tab. */
function demoData() {
  const d = emptyData();
  const now = Date.now();
  const tomorrow = dateStr(now + DAY);
  d.blocks = [
    { id: "b1", date: todayStr(), start: "09:00", dur: 60, label: "Reply to marketplace authentication query", project: "Resale", taskId: null, done: true },
    { id: "b2", date: todayStr(), start: "14:00", dur: 90, label: "Photograph new piece for listing", project: "Studio", taskId: null, done: false },
    { id: "b3", date: tomorrow, start: "10:00", dur: 60, label: "Send courier dispute follow-up", project: "Admin", taskId: null, done: false },
    { id: "b4", date: tomorrow, start: "15:00", dur: 120, label: "Prep course slides", project: "Teaching", taskId: null, done: false },
  ];
  const patterns = [
    [1, 1, 1, 1, 0, 1, 1],
    [1, 1, 1, 1, 1, 1, 1],
    [0, 1, 1, 0, 1, 1, 0],
  ];
  d.habits = ["Inventory check", "Client replies", "Course prep"].map((name, idx) => {
    const history = {};
    for (let i = 6; i >= 1; i--) history[dateStr(now - i * DAY)] = !!patterns[idx][6 - i];
    return { id: "h" + (idx + 1), name, best: 0, history };
  });
  const nights = [
    ["23:00", "06:30"], ["00:15", "06:15"], ["22:30", "06:30"], ["23:15", "06:15"],
    ["23:50", "06:20"], ["23:00", "06:30"], ["22:45", "06:45"],
  ];
  for (let i = 6; i >= 0; i--) {
    const [bed, wake] = nights[6 - i];
    d.sleepLog[dateStr(now - i * DAY)] = { bed, wake, hours: sleepHours(bed, wake) };
  }
  return d;
}

/* Hours between a bedtime and a wake time, both "HH:MM", assuming the
   wake time falls the next calendar day if it isn't after bedtime. */
function sleepHours(bed, wake) {
  if (!bed || !wake) return null;
  const [bh, bm] = bed.split(":").map(Number);
  const [wh, wm] = wake.split(":").map(Number);
  let start = bh * 60 + bm, end = wh * 60 + wm;
  if (end <= start) end += 24 * 60;
  return Math.round(((end - start) / 60) * 10) / 10;
}

/* Signed minutes between two "HH:MM" clock times, wrapped to the
   shortest direction around midnight (so 23:50 vs 23:00 reads as
   +50, not -1390). */
function timeDeltaMin(actual, target) {
  if (!actual || !target) return null;
  const [ah, am] = actual.split(":").map(Number);
  const [th, tm] = target.split(":").map(Number);
  let diff = (ah * 60 + am) - (th * 60 + tm);
  if (diff > 720) diff -= 1440;
  if (diff < -720) diff += 1440;
  return diff;
}
function fmtDelta(min) {
  if (min == null || min === 0) return "on target";
  const abs = Math.abs(min);
  const h = Math.floor(abs / 60), m = Math.round(abs % 60);
  const txt = h ? `${h}h ${m}m` : `${m}m`;
  return `${txt} ${min > 0 ? "later" : "earlier"} than target`;
}

const hhmmToMin = (hm) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
const minToHM = (min) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
/* 80 → "1 h 20", 35 → "35 min" */
const fmtDur = (min) => {
  const m = Math.round(Math.abs(min)), h = Math.floor(m / 60);
  return h ? `${h} h ${String(m % 60).padStart(2, "0")}` : `${m} min`;
};
/* Position of a clock time on the sleep-window chart: minutes after 20:00.
   Afternoon times (15:00–19:59) go slightly negative and get clamped. */
const WIN_SPAN = 16 * 60; // chart covers 20:00 → 12:00
const winPos = (hm) => {
  let p = (hhmmToMin(hm) - 20 * 60 + 1440) % 1440;
  if (p > 1200) p -= 1440;
  return p;
};

/* Minutes-from-noon representation of a "HH:MM" clock time. Bedtimes
   cluster in the evening, far from the noon reference point, so
   averaging/variance on this scale doesn't get distorted by the
   midnight wraparound the way raw minutes-since-midnight would. */
function minutesFromNoon(hhmm) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(":").map(Number);
  let v = h * 60 + m - 12 * 60;
  if (v < 0) v += 24 * 60;
  return v;
}
function stdDev(arr) {
  if (arr.length < 2) return 0;
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
  return Math.sqrt(variance);
}
/* 0-120min stddev in bedtime maps linearly to a 100-0 consistency score */
function consistencyBand(score) {
  if (score == null) return { label: "Not enough data", color: "var(--slate)" };
  if (score >= 80) return { label: "Very consistent", color: "var(--jade)" };
  if (score >= 60) return { label: "Fairly consistent", color: "var(--jade)" };
  if (score >= 40) return { label: "Irregular", color: "var(--brass)" };
  return { label: "Very irregular", color: "var(--crimson)" };
}
function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? 0 : num / denom;
}
function corrLabel(r) {
  if (r == null) return "Log a few more nights to see this.";
  const abs = Math.abs(r);
  if (abs < 0.15) return `No clear relationship yet (r = ${r.toFixed(2)}).`;
  const strength = abs >= 0.6 ? "Strong" : abs >= 0.35 ? "Moderate" : "Weak";
  const dir = r > 0
    ? "more sleep tends to line up with more focus time that day"
    : "more sleep tends to line up with less focus time that day";
  return `${strength} ${r > 0 ? "positive" : "negative"} link (r = ${r.toFixed(2)}) — ${dir}.`;
}

/* Current streak from history. If today is unchecked the chain isn't
   broken yet — count from yesterday. */
function calcStreak(history) {
  let streak = 0;
  const start = history[todayStr()] ? 0 : 1;
  for (let i = start; i < 400; i++) {
    if (history[dateStr(Date.now() - i * DAY)]) streak++;
    else break;
  }
  return streak;
}

/* ---------------- store: localStorage + optional authed cloud sync ------- */
function useStore() {
  const [data, setData] = useState(null);
  const [session, setSession] = useState(null);
  const [syncState, setSyncState] = useState("local"); // local | syncing | synced | error
  const cloudTimer = useRef(null);
  const latest = useRef(null);
  const loadedUid = useRef(undefined); // which user's data is currently loaded

  /* auth session */
  useEffect(() => {
    if (!supabase) return;
    supabase.auth.getSession().then(({ data: { session } }) => setSession(session));
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  /* initial load — cloud row wins if signed in and it exists,
     otherwise localStorage, otherwise a clean empty state */
  useEffect(() => {
    const uid = session?.user?.id ?? null;
    if (loadedUid.current === uid) return; // token refresh — data already loaded
    loadedUid.current = uid;
    let cancelled = false;
    (async () => {
      let local = null;
      try {
        const raw = localStorage.getItem(KEY);
        if (raw) local = migrate(JSON.parse(raw));
      } catch { /* corrupted local data — start fresh */ }

      if (supabase && session) {
        try {
          const { data: row, error } = await supabase
            .from("calibre_data")
            .select("data")
            .eq("user_id", session.user.id)
            .maybeSingle();
          if (cancelled) return;
          if (!error && row?.data) {
            const cloud = migrate(row.data);
            setData(cloud);
            latest.current = cloud;
            localStorage.setItem(KEY, JSON.stringify(cloud));
            setSyncState("synced");
            return;
          }
          if (!error && !row && local) {
            // first sign-in on this device: push local data up
            setData(local);
            latest.current = local;
            const { error: upErr } = await supabase
              .from("calibre_data")
              .upsert({ user_id: session.user.id, data: local, updated_at: new Date().toISOString() });
            setSyncState(upErr ? "error" : "synced");
            return;
          }
          if (error) setSyncState("error");
        } catch {
          if (!cancelled) setSyncState("error");
        }
      }
      if (cancelled) return;
      const d = local || emptyData();
      setData(d);
      latest.current = d;
      if (!supabase || !session) setSyncState("local");
    })();
    return () => { cancelled = true; };
  }, [session]);

  /* multi-tab: adopt changes written by another tab */
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === KEY && e.newValue) {
        try {
          const next = migrate(JSON.parse(e.newValue));
          latest.current = next;
          setData(next);
        } catch { /* ignore */ }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  /* live cross-device sync: adopt rows written by other devices.
     Our own writes echo back too — skipped by the deep-equality check.
     While a local write is pending (debounce timer), local wins. */
  useEffect(() => {
    if (!supabase || !session) return;
    const uid = session.user.id;
    const ch = supabase
      .channel(`calibre-sync-${uid}`)
      .on("postgres_changes",
        { event: "*", schema: "public", table: "calibre_data", filter: `user_id=eq.${uid}` },
        (payload) => {
          const incoming = payload.new?.data;
          if (!incoming || cloudTimer.current) return;
          const next = migrate(incoming);
          const s = JSON.stringify(next);
          if (s === JSON.stringify(latest.current)) return;
          latest.current = next;
          setData(next);
          try { localStorage.setItem(KEY, s); } catch { /* quota */ }
          setSyncState("synced");
        })
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [session]);

  const pushCloud = useCallback((uid) => {
    if (!supabase || !uid || !latest.current) return;
    setSyncState("syncing");
    supabase
      .from("calibre_data")
      .upsert({ user_id: uid, data: latest.current, updated_at: new Date().toISOString() })
      .then(({ error }) => setSyncState(error ? "error" : "synced"));
  }, []);

  /* save: state + localStorage immediately, cloud debounced (~900 ms) */
  const save = useCallback((next) => {
    setData(next);
    latest.current = next;
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* quota */ }
    if (supabase && session) {
      clearTimeout(cloudTimer.current);
      cloudTimer.current = setTimeout(() => pushCloud(session.user.id), 900);
    }
  }, [session, pushCloud]);

  /* flush pending cloud write when the tab is hidden or closing */
  useEffect(() => {
    const flush = () => {
      if (cloudTimer.current && supabase && session) {
        clearTimeout(cloudTimer.current);
        cloudTimer.current = null;
        pushCloud(session.user.id);
      }
    };
    const onVis = () => { if (document.hidden) flush(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("beforeunload", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("beforeunload", flush);
    };
  }, [session, pushCloud]);

  return { data, save, session, syncState };
}

/* ---------------- Anki via AnkiConnect — per device, desktop Anki only ------
   AnkiConnect is an Anki add-on that serves a local API on 127.0.0.1:8765
   while Anki is open. The browser calls it directly, so this only works on
   the computer running Anki. The on/off switch lives in localStorage, not in
   the synced data, so a phone never tries to reach a laptop's Anki. */
const ANKI_KEY = "calibre:anki:v1";
const ANKI_MARK_KEY = "calibre:anki:marked";
const ANKI_URL = "http://127.0.0.1:8765";
const ANKI_DOWN = "Can’t reach Anki. Check that Anki (desktop) is open with AnkiConnect, that Calibre’s address is in the add-on config, and that the browser allows local-network access for this site (icon left of the address bar → Site settings).";

async function ankiCall(action, params = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000);
  try {
    /* no Content-Type header → a "simple" request, so no CORS preflight */
    const res = await fetch(ANKI_URL, { method: "POST", body: JSON.stringify({ action, version: 6, params }), signal: ctl.signal });
    const json = await res.json();
    if (json.error) throw new Error(json.error);
    return json.result;
  } finally { clearTimeout(timer); }
}

/* consecutive days with ≥1 review, ending today (or yesterday if today isn't started) */
function ankiStreak(byDay) {
  const m = {};
  (byDay || []).forEach(([d, n]) => { m[d] = n; });
  const start = m[todayStr()] > 0 ? 0 : 1;
  let streak = 0;
  for (let i = start; i < 400; i++) {
    if (m[dateStr(Date.now() - i * DAY)] > 0) streak++;
    else break;
  }
  return streak;
}

function useAnki() {
  const [cfg, setCfgState] = useState(() => {
    try { return { on: false, deck: "", ...JSON.parse(localStorage.getItem(ANKI_KEY)) }; } catch { return { on: false, deck: "" }; }
  });
  const [state, setState] = useState({ status: "off" }); // off | loading | ok | error
  const [decks, setDecks] = useState([]);

  const setCfg = useCallback((patch) => {
    setCfgState((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(ANKI_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    if (!cfg.on) return;
    setState((s) => (s.status === "ok" ? s : { status: "loading" }));
    try {
      const scope = cfg.deck ? ` deck:"${cfg.deck.replace(/"/g, '\\"')}"` : "";
      const [due, rated, byDay, names] = await Promise.all([
        ankiCall("findCards", { query: `is:due${scope}` }),
        ankiCall("findCards", { query: `rated:1${scope}` }),
        ankiCall("getNumCardsReviewedByDay"),
        ankiCall("deckNames"),
      ]);
      setDecks([...names].sort());
      setState({ status: "ok", due: due.length, done: rated.length, streak: ankiStreak(byDay) });
    } catch (e) {
      const down = e.name === "AbortError" || e instanceof TypeError;
      setState({ status: "error", msg: down ? ANKI_DOWN : e.message });
    }
  }, [cfg.on, cfg.deck]);

  useEffect(() => {
    if (!cfg.on) { setState({ status: "off" }); return; }
    refresh();
    const id = setInterval(refresh, 60000);
    const onVis = () => { if (!document.hidden) refresh(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", refresh);
    };
  }, [cfg.on, refresh]);

  return { cfg, setCfg, state, decks, refresh };
}

/* ---------------- persisted timer (survives refresh) --------------------- */
function loadTimer() {
  try {
    const t = JSON.parse(localStorage.getItem(TIMER_KEY));
    if (t && typeof t === "object") return { mode: "work", running: false, endAt: null, remaining: null, cycle: 0, ...t };
  } catch { /* ignore */ }
  return { mode: "work", running: false, endAt: null, remaining: null, cycle: 0 };
}

/* What comes after a work session that ended at `endedAt` (ms). The rest is
   dated from the moment the session really ended, not from when the tab
   noticed — a background tab can notice minutes late. If the rest has already
   gone by (you were away), skip straight to the next session. */
function afterWork(S, endedAt, nextCycle) {
  const isLong = nextCycle % S.cycles === 0;
  const restMode = isLong ? "long" : "break";
  const idle = { running: false, endAt: null, remaining: null, cycle: nextCycle };
  if (!S.autoBreak) return { mode: restMode, ...idle };
  const restEnd = endedAt + (isLong ? S.longBreak : S.break) * 60000;
  if (restEnd > Date.now()) return { mode: restMode, running: true, endAt: restEnd, remaining: null, cycle: nextCycle };
  const workEnd = restEnd + S.work * 60000;
  if (S.autoWork && workEnd > Date.now()) return { mode: "work", running: true, endAt: workEnd, remaining: null, cycle: nextCycle };
  return { mode: "work", ...idle };
}
function afterRest(S, endedAt, cycle) {
  const workEnd = endedAt + S.work * 60000;
  if (S.autoWork && workEnd > Date.now()) return { mode: "work", running: true, endAt: workEnd, remaining: null, cycle };
  return { mode: "work", running: false, endAt: null, remaining: null, cycle };
}

/* Focus time that wasn't a full countdown: a session stopped early, or time
   added by hand afterwards. Counts toward minutes, not toward "sessions". */
function withFocusTime(d, minutes, { date = todayStr(), blockId = null, partial = false, manual = false } = {}) {
  const block = d.blocks.find((x) => x.id === blockId);
  const sess = { date, mode: "work", minutes, blockId: block ? blockId : null, project: block?.project || null, ...(partial ? { partial: true } : {}), ...(manual ? { manual: true } : {}) };
  return { ...d, focusMinutesTotal: d.focusMinutesTotal + minutes, sessions: [...d.sessions, sess] };
}

/* one shared AudioContext, created lazily on first user-triggered chime */
let audioCtx = null;
function chime() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    [880, 660, 990].forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = f; o.type = "sine";
      o.connect(g); g.connect(audioCtx.destination);
      const t0 = audioCtx.currentTime + i * 0.16;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.15);
      o.start(t0); o.stop(t0 + 0.16);
    });
  } catch { /* audio unavailable */ }
}

/* ---------- small helpers ---------- */
const fmtDue = (ds) => {
  const [y, m, d] = ds.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};

const NAV = [
  { id: "today", label: "Today", icon: "◎" },
  { id: "program", label: "Programme", icon: "✦" },
  { id: "planning", label: "Planning", icon: "▦" },
  { id: "habits", label: "Habits", icon: "⊙" },
  { id: "reserve", label: "Reserve", icon: "◐" },
  { id: "insights", label: "Insights", icon: "◭" },
  { id: "regulator", label: "Regulator", icon: "⚙" },
];

/* ============== PROGRAMME — MPSI Janson → MP* → concours 2028 ==============
   Two-year roadmap. Item ids are stable: checked state lives in
   data.programDone and syncs like everything else. */
const ECRITS_2028 = "2028-04-17"; // ≈ start of the écrits (X / Centrale window)
const DRIVE_URL = "https://drive.google.com/drive/folders/1iKNEdPotIdQS13Adu0zUHkFUPV9JWkYX?usp=drive_link";
const PROGRAM = [
  {
    id: "p0", title: "Summer 2026 — the launch ramp", period: ["2026-07-01", "2026-08-31"],
    focus: "Arrive on 1 September with the reflexes already in place. 3–4 h of maths a day, steady, rather than heroic one-off days.",
    items: [
      { id: "p0-llg", label: "Finish the Louis-le-Grand handout (lycée → MPSI transition), writing up every exercise" },
      { id: "p0-qcm", label: "Complete the QCM modules (terminale level) in two weeks — zero gaps left from lycée" },
      { id: "p0-auto", label: "Flawless reflexes: derivatives, standard antiderivatives, trigonometry, classic inequalities — without hesitation" },
      { id: "p0-book", label: "Ellipses MPSI: logic & sets, algebraic calculations, complex numbers (course summary + quick exercises)" },
      { id: "p0-drive", label: "Organise the Drive: one folder per chapter (handouts, DS, summary sheets), so anything can be found in 10 seconds" },
      { id: "p0-fr", label: "Actively read the 3 set works of the French-philosophy syllabus — keep a quotation notebook as you go" },
      { id: "p0-phys", label: "Physics: terminale re-summarised in two weeks, then the MPSI syllabus started (oscillator, circuits, optics, signals)" },
      { id: "p0-sleep", label: "Shift sleep to the prépa rhythm (23:00 – 07:00) two weeks before term starts" },
    ],
    weeks: [
      {
        id: "p0w1", title: "W1 — Terminale check-up", period: ["2026-07-13", "2026-07-19"],
        items: [
          { id: "p0w1-m", label: "Maths: QCM modules (terminale level) — check-up, every gap noted; daily reflexes (derivatives, antiderivatives, trig)" },
          { id: "p0w1-p", label: "Physics: re-summarise terminale mechanics (kinematics, Newton, motion in a field) from your notes" },
          { id: "p0w1-f", label: "French: open work 1 — read pencil in hand, quotation notebook started" },
          { id: "p0w1-c", label: "Setup: “Adopt the prépa rhythm” in the app, 25-minute sessions on the Maths project" },
        ],
      },
      {
        id: "p0w2", title: "W2 — Wrap up terminale", period: ["2026-07-20", "2026-07-26"],
        items: [
          { id: "p0w2-m", label: "Maths: finish all the QCM modules, fill every gap found; LLG handout — logic & algebraic calculation" },
          { id: "p0w2-p", label: "Physics: terminale waves & electricity — summary sheets + 1 timed bac paper (past papers in the Drive)" },
          { id: "p0w2-f", label: "French: work 1 up to halfway — characters / themes sheet alongside" },
        ],
      },
      {
        id: "p0w3", title: "W3 — Into the MPSI syllabus", period: ["2026-07-27", "2026-08-02"],
        items: [
          { id: "p0w3-m", label: "MPSI maths: Ellipses ch. 1 — logic, sets, maps (course summary + exercises); LLG handout — trigonometry" },
          { id: "p0w3-p", label: "MPSI physics: the harmonic oscillator (course in the Drive) — first chapter of the syllabus" },
          { id: "p0w3-f", label: "French: finish work 1 — synthesis sheet, 10 quotations learnt" },
        ],
      },
      {
        id: "p0w4", title: "W4 — Calculations & circuits", period: ["2026-08-03", "2026-08-09"],
        items: [
          { id: "p0w4-m", label: "MPSI maths: algebraic calculations & inequalities (Ellipses); LLG handout — differentiation & function analysis" },
          { id: "p0w4-p", label: "MPSI physics: electric circuits (Kirchhoff's laws, dipoles, RC revisited at prépa level)" },
          { id: "p0w4-f", label: "French: work 2, first half — quotation notebook" },
        ],
      },
      {
        id: "p0w5", title: "W5 — Complex numbers & optics", period: ["2026-08-10", "2026-08-16"],
        items: [
          { id: "p0w5-m", label: "MPSI maths: complex numbers (Ellipses — True/False + exercises); LLG handout — antiderivatives & integration" },
          { id: "p0w5-p", label: "MPSI physics: geometrical optics (Snell–Descartes laws, thin lenses)" },
          { id: "p0w5-f", label: "French: finish work 2 — synthesis sheet" },
        ],
      },
      {
        id: "p0w6", title: "W6 — Standard functions & signals", period: ["2026-08-17", "2026-08-23"],
        items: [
          { id: "p0w6-m", label: "MPSI maths: standard functions (ln, exp, inverse trig); LLG handout — sequences" },
          { id: "p0w6-p", label: "MPSI physics: signal & wave propagation — application exercises" },
          { id: "p0w6-f", label: "French: work 3, first half" },
        ],
      },
      {
        id: "p0w7", title: "W7 — Start term ahead", period: ["2026-08-24", "2026-08-31"],
        items: [
          { id: "p0w7-m", label: "Maths: go back over everything that resisted (LLG handout + Ellipses) — every failed exercise is redone" },
          { id: "p0w7-p", label: "Physics: reread all summary sheets — terminale + MPSI chapters covered (oscillator, circuits, optics, signals)" },
          { id: "p0w7-f", label: "French: finish work 3 — link the 3 works to the year's theme (essay outline)" },
          { id: "p0w7-r", label: "Sleep set at 23:00 – 07:00, things ready — and two real days off before 1 September" },
        ],
      },
    ],
  },
  {
    id: "p1", title: "MPSI, semester 1 — build the machine", period: ["2026-09-01", "2027-01-31"],
    focus: "The ranking for MP* is decided from now on. The golden rule: no point of the course stays unclear for more than 48 h.",
    items: [
      { id: "p1-fiche", label: "Reread and redo the course the same evening; one summary sheet (theorems + methods) per chapter" },
      { id: "p1-kholle", label: "Before every maths khôlle: the chapter's True/False and classic mistakes in the Ellipses" },
      { id: "p1-ds", label: "Every weekend: one DS-style problem under timed conditions, written up as in the exam" },
      { id: "p1-core", label: "Core chapters mastered: complex numbers, sequences, limits/continuity, differentiability, differential equations, polynomials, arithmetic" },
      { id: "p1-rank", label: "Ranking goal: top 10 of the class in the maths and physics DS" },
      { id: "p1-ask", label: "Ask about every unclear point, to the teacher or in a khôlle — a question costs nothing, a gap costs the exam" },
    ],
  },
  {
    id: "p2", title: "MPSI, semester 2 — secure the star", period: ["2027-02-01", "2027-06-30"],
    focus: "Linear algebra is THE decider of MPSI. The MP* decision comes in June, based on the year's ranking.",
    items: [
      { id: "p2-algebra", label: "Linear algebra in depth: vector spaces, finite dimension, matrices, determinants — redone three times rather than once" },
      { id: "p2-analysis", label: "Analysis: Taylor expansions, integration on a segment, numerical series (start)" },
      { id: "p2-proba", label: "Finite probability + inner product spaces: don't sacrifice them, they come up in the exams" },
      { id: "p2-concours", label: "For every finished chapter: the entrance-exam problems (written, oral) in the Ellipses" },
      { id: "p2-rank", label: "Hold the ranking (top 10) until the June class councils — that's the MP* file" },
      { id: "p2-mpstar", label: "Get into Janson's MP* ✦" },
    ],
  },
  {
    id: "p3", title: "Summer 2027 — consolidate before the assault", period: ["2027-07-01", "2027-08-31"],
    focus: "Two real weeks of rest, then a full review. In MP* everything goes twice as fast: the head start gained here is decisive.",
    items: [
      { id: "p3-rest", label: "Two weeks of a real break — the brain consolidates while resting" },
      { id: "p3-review", label: "Full MPSI review from the summary sheets; completely redo the year's failed DS" },
      { id: "p3-ahead", label: "Get ahead on the MP syllabus: series, improper integrals, reduction of endomorphisms" },
      { id: "p3-tipe", label: "Choose the TIPE topic and do the first bibliography" },
    ],
  },
  {
    id: "p4", title: "MP* — the exam year begins", period: ["2027-09-01", "2027-12-31"],
    focus: "X/ENS level in khôlles, exam pace in written tests. The TIPE moves forward every week, not “later”.",
    items: [
      { id: "p4-subject", label: "One entrance-exam paper (Centrale or Mines) a week, timed and written up" },
      { id: "p4-kholle", label: "Khôlles prepared at X/ENS level: classic oral problems redone until fluent" },
      { id: "p4-fiches", label: "Cross-cutting method sheets: “how to attack” each major type of problem" },
      { id: "p4-tipe", label: "TIPE: concrete experiments/results before December" },
    ],
  },
  {
    id: "p5", title: "January – April 2028 — revision & written exams", period: ["2028-01-01", "2028-04-30"],
    focus: "Systematic rotation of topics, past papers in real conditions. Written exams are won through consistent write-ups.",
    items: [
      { id: "p5-rotate", label: "Rotating revision schedule: every topic reviewed at least twice before April" },
      { id: "p5-annales", label: "X-ENS, Centrale, Mines past papers in exam conditions (real duration, no notes)" },
      { id: "p5-blancs", label: "Two mock papers a week, corrected thoroughly: every lost point is understood" },
      { id: "p5-ecrits", label: "2028 written exams ✦ — arrive rested: in the last days, sleep, no more cramming" },
    ],
  },
  {
    id: "p6", title: "May – July 2028 — the orals", period: ["2028-05-01", "2028-07-31"],
    focus: "The oral is a sport: one problem a day, out loud, at the board. This is where X and CentraleSupélec are decided.",
    items: [
      { id: "p6-planches", label: "One oral problem a day (X, CS): talk while you work, manage the board" },
      { id: "p6-ads", label: "Prepare the ADS and the TIPE oral: polished presentation, questions anticipated" },
      { id: "p6-pace", label: "After the admissibility results: set the pace for the schools obtained" },
      { id: "p6-goal", label: "Get into X or CentraleSupélec ✦✦" },
    ],
  },
];

/* ====== COLLOSCOPE & DS — Sup MPSI 2, Janson de Sailly, 2026/27 ======
   Transcribed from the printed colloscope (semestre 1, group 2) and the
   annotated DS calendar. Static school data: not edited in-app, not synced.
   Khôlles are stored as (week, weekday) exactly as in the colloscope and
   the calendar date is computed, so a misread date can't slip in. */
const COLLE_GROUP = 2;
/* Monday of colloscope weeks 1…16 (weeks 6 and 13 follow the Toussaint /
   Christmas breaks, hence the gaps). */
const COLLE_WEEKS = [
  "2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12", "2026-11-02", "2026-11-09", "2026-11-16",
  "2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14", "2027-01-04", "2027-01-11", "2027-01-18", "2027-01-25",
];
/* [subject, colloscope week, weekday (1 = Monday … 5 = Friday), time, colleur, room, room read uncertainly?] */
const COLLES_RAW = [
  ["maths", 1, 4, "18:00", "M. Jansonnie", "P010"],
  ["maths", 2, 4, "17:00", "M. Dat", "P102"],
  ["maths", 3, 4, "18:00", "M. Devulder", "L06"],
  ["maths", 4, 1, "17:00", "Mme Lambert", "L013"],
  ["maths", 5, 4, "17:00", "Mme Michot", "L001"],
  ["maths", 6, 1, "18:00", "M. Pasquignon", "L017"],
  ["maths", 7, 4, "18:00", "Mme Saint-André", "L010"],
  ["maths", 8, 3, "18:00", "M. Millet", "L025"],
  ["maths", 9, 4, "17:00", "M. Jansonnie", "P010"],
  ["maths", 10, 4, "18:00", "M. Dat", "P102"],
  ["maths", 11, 4, "17:00", "M. Cavezian", "P08105", true],
  ["maths", 12, 1, "18:00", "Mme Lambert", "L013"],
  ["maths", 13, 4, "18:00", "Mme Michot", "L001"],
  ["maths", 14, 3, "18:00", "M. Pasquignon", "P101"],
  ["maths", 15, 4, "17:00", "Mme Saint-André", "L010"],
  ["maths", 16, 3, "17:00", "M. Millet", "L025"],
  ["physique", 2, 3, "18:00", "M. Maindon", "L216 B"],
  ["physique", 4, 4, "18:00", "M. Labousse", "L116"],
  ["physique", 6, 2, "18:00", "Mme Passicos", "L216 G"],
  ["physique", 8, 1, "17:00", "M. Vouillot", "L216 F"],
  ["physique", 10, 3, "17:00", "M. Maindon", "L216 B"],
  ["physique", 12, 4, "17:00", "M. Labousse", "L116"],
  ["physique", 14, 2, "17:00", "Mme Passicos", "L216 G"],
  ["physique", 16, 1, "18:00", "M. Vouillot", "L216"],
  ["anglais", 1, 3, "17:00", "M. Wood", "I11"],
  ["anglais", 3, 2, "17:00", "Mme Delion", "L209"],
  ["anglais", 5, 3, "17:00", "M. Uzan-Lévy", "L2?3", true],
  ["anglais", 7, 3, "17:00", "M. Habran", "I07"],
  ["anglais", 9, 3, "18:00", "M. Wood", "I11"],
  ["anglais", 11, 3, "17:00", "Mme Delion", "L038"],
  ["anglais", 13, 3, "17:00", "Mme Dumoulin", "L2211", true],
  ["anglais", 15, 3, "18:00", "M. Habran", "I07"],
];
/* Highlighted days of the DS calendar: [date, subject, label].
   Maths DS are the pink Fridays (the calendar prints "M#" on the Saturday
   after them). No exam times are given on the calendar, so none are shown. */
const DS_RAW = [
  ["2026-09-25", "maths", "Maths DS #1"],
  ["2026-10-03", "physique", "Physics DS #1"],
  ["2026-10-15", "si", "CS test"],
  ["2026-10-16", "maths", "Maths DS #2"],
  ["2026-11-07", "physique", "Physics DS #2"],
  ["2026-11-14", "si", "SI DS"],
  ["2026-11-20", "maths", "Maths DS #3"],
  ["2026-11-28", "francais", "French DS"],
  ["2026-12-05", "physique", "Physics DS #3"],
  ["2026-12-11", "maths", "Maths DS #4"],
  ["2027-01-09", "si", "SI DS"],
  ["2027-01-16", "physique", "Physics DS #4"],
  ["2027-01-22", "maths", "Maths DS #5"],
  ["2027-01-26", "anglais", "English test (LV1)"],
  ["2027-02-06", "physique", "Physics DS #5"],
  ["2027-02-26", "maths", "Maths DS #6"],
  ["2027-03-06", "anglais", "English test (LV1)"],
  ["2027-03-13", "physique", "Physics DS #6"],
  ["2027-03-20", "si", "SI / CS DS"],
  ["2027-03-26", "maths", "Maths DS #7"],
  ["2027-04-03", "francais", "French DS"],
  ["2027-04-24", "physique", "Physics DS #7"],
  ["2027-05-03", "autre", "Marked day — to be confirmed"],
  ["2027-05-14", "maths", "Maths DS #8"],
  ["2027-05-22", "si", "SI / CS DS"],
  ["2027-05-28", "francais", "French DS"],
  ["2027-05-29", "physique", "Physics DS #8"],
  ["2027-06-04", "maths", "Maths DS #9"],
  ["2027-06-12", "physique", "Physics DS #9"],
];
/* fr: the project name the subject had before the app went English, so
   projects created back then are still matched */
const SUBJECTS = {
  maths: { label: "Maths", fr: "Maths", color: "var(--brass)" },
  physique: { label: "Physics", fr: "Physique", color: "#a98bff" },
  anglais: { label: "English", fr: "Anglais", color: "#e8a93a" },
  francais: { label: "French", fr: "Français", color: "var(--jade)" },
  si: { label: "SI / CS", fr: "SI / Info", color: "#5f8fe8" },
  autre: { label: "TBC", fr: "", color: "var(--slate)" },
};
const COLLE_TITLE = { maths: "Maths khôlle", physique: "Physics khôlle", anglais: "English khôlle" };

const addDaysStr = (ds, n) => {
  const [y, m, d] = ds.split("-").map(Number);
  return dateStr(new Date(y, m - 1, d + n, 12).getTime());
};
const mondayOf = (ds) => {
  const [y, m, d] = ds.split("-").map(Number);
  return addDaysStr(ds, -((new Date(y, m - 1, d).getDay() + 6) % 7));
};
const dayDiff = (a, b) => {
  const [ay, am, ad] = a.split("-").map(Number), [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / DAY);
};
/* day labels: { wd: "Mon", day: 14, mon: "Dec", long: "14 December" } */
const enDay = (ds) => {
  const [y, m, d] = ds.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return {
    wd: dt.toLocaleDateString("en-GB", { weekday: "short" }),
    day: d,
    mon: dt.toLocaleDateString("en-GB", { month: "short" }),
    long: dt.toLocaleDateString("en-GB", { day: "numeric", month: "long" }),
  };
};
/* "Today" / "Tomorrow" / "Fri 20 Nov" */
const relDayLabel = (ds, today) => {
  const n = dayDiff(ds, today);
  if (n === 0) return "Today";
  if (n === 1) return "Tomorrow";
  const f = enDay(ds);
  return `${f.wd} ${f.day} ${f.mon}`;
};
const evTitle = (e) => (e.kind === "colle" ? COLLE_TITLE[e.subj] : e.label);

/* every khôlle + DS in date order (a DS has no time, so it sorts before
   the evening khôlle of the same day) */
const AGENDA = [
  ...COLLES_RAW.map(([subj, wk, wd, time, who, room, q], i) => ({
    id: `k${i}`, kind: "colle", subj, date: addDaysStr(COLLE_WEEKS[wk - 1], wd - 1), time, who, room, q: !!q, wk,
  })),
  ...DS_RAW.map(([date, subj, label], i) => ({ id: `d${i}`, kind: "ds", subj, date, label })),
].sort((a, b) => (a.date + (a.time || "00:00")).localeCompare(b.date + (b.time || "00:00")));

/* ======================= CALENDAR (Planning) =======================
   User time blocks live in data.blocks and sync. Khôlles and DS come from
   the static AGENDA above and are drawn read-only on top of them. */
const CAL_START = 7;   // first hour shown
const CAL_END = 24;    // grid ends at midnight
const COLLE_MIN = 60;  // a khôlle takes about an hour
const DUR_CHOICES = [30, 60, 90, 120, 180, 240];
const fmtHM = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const fmtLen = (min) => { const h = Math.floor(min / 60), m = min % 60; return min < 60 ? `${min} min` : m ? `${h}h ${m}m` : `${h}h`; };
const toHM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
/* side-by-side lanes for overlapping items: [{s, e, ...}] -> adds lane / lanes */
function layoutDay(items) {
  const sorted = [...items].sort((a, b) => a.s - b.s || b.e - a.e);
  const out = [];
  let cluster = [], end = -1;
  const flush = () => {
    const n = Math.max(...cluster.map((x) => x.lane)) + 1;
    cluster.forEach((x) => { x.lanes = n; });
    cluster = [];
  };
  for (const it of sorted) {
    if (cluster.length && it.s >= end) { flush(); end = -1; }
    const used = new Set(cluster.filter((c) => c.e > it.s).map((c) => c.lane));
    let lane = 0;
    while (used.has(lane)) lane++;
    const x = { ...it, lane };
    cluster.push(x); out.push(x);
    end = Math.max(end, it.e);
  }
  if (cluster.length) flush();
  return out;
}

/* ======================= DIAL ======================= */
/* Composition borrowed from minimalist pairing dials (Wove): a large
   arc bleeding off the left edge, ghost numerals marking each session
   of the cycle along it, and the remaining time set huge beside the
   arc with a quiet label underneath. */
function Dial({ mode, secondsLeft, total, running, cycle, cycles, taskLabel, onToggle, onReset, onSkip }) {
  const pct = total ? 1 - secondsLeft / total : 0;
  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
  const ss = String(secondsLeft % 60).padStart(2, "0");
  const accent = mode === "work" ? "var(--crimson)" : "var(--jade)";
  const cx = 20, cy = 230, r = 200;
  const rad = (deg) => (deg * Math.PI) / 180;
  const at = (deg, radius = r) => [cx + radius * Math.cos(rad(deg)), cy + radius * Math.sin(rad(deg))];

  /* progress runs down the visible right-hand arc, top → bottom */
  const theta = -90 + pct * 180;
  const [px, py] = at(theta);
  const [sx, sy] = at(-90);
  const arc = pct > 0.002 ? `M ${sx} ${sy} A ${r} ${r} 0 0 1 ${px} ${py}` : "";

  /* one ghost numeral + dot per session in the cycle, tangent-rotated */
  const pos = cycle % cycles;
  const ghosts = [];
  for (let i = 0; i < cycles; i++) {
    const a = cycles === 1 ? 0 : -58 + (116 / (cycles - 1)) * i;
    const [gx, gy] = at(a, r + 42);
    const [dx, dy] = at(a);
    const isNow = i === pos;
    const isPast = i < pos;
    ghosts.push(
      <g key={i}>
        <circle cx={dx} cy={dy} r={isNow ? 4 : 2.5}
          fill={isNow ? accent : isPast ? "var(--brass)" : "var(--steel)"} opacity={isNow ? 1 : 0.85} />
        <text x={gx} y={gy} transform={`rotate(${a} ${gx} ${gy})`}
          textAnchor="middle" dominantBaseline="central" className="dial-ghost"
          style={{ opacity: isNow ? 0.95 : isPast ? 0.4 : 0.16, fill: isNow ? "var(--brass)" : "var(--ivory)" }}>
          {String(i + 1).padStart(2, "0")}
        </text>
      </g>
    );
  }

  const label = mode === "work" ? "SESSION" : mode === "break" ? "SHORT REST" : "LONG REST";
  const desc = mode === "work"
    ? (taskLabel ? (taskLabel.length > 36 ? taskLabel.slice(0, 35) + "…" : taskLabel) : "one movement at a time.")
    : "let the mechanism breathe.";

  return (
    <div className="dial">
      <svg viewBox="0 0 700 460" className="dial-svg" role="timer" aria-label={`${label}: ${mm} minutes ${ss} seconds remaining`}>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--steel)" strokeWidth="1.5" />
        {arc && <path d={arc} fill="none" stroke={accent} strokeWidth="2.5" strokeLinecap="round" opacity="0.9" />}
        {ghosts}
        <circle cx={px} cy={py} r="6" fill={accent} />
        <text x={300} y={250} className="dial-big">{mm}:{ss}</text>
        <text x={305} y={290} className="dial-mode" style={{ fill: accent }}>
          {label} · {String(pos + 1).padStart(2, "0")} OF {String(cycles).padStart(2, "0")}
        </text>
        <text x={305} y={315} className="dial-desc">{desc}</text>
      </svg>
      <div className="dial-ctrl">
        <button className="crown" onClick={onToggle}>{running ? "Pause" : "Wind"}</button>
        <button className="ghost" onClick={onReset}>Reset</button>
        <button className="ghost" onClick={onSkip}>Skip →</button>
      </div>
    </div>
  );
}

/* ================= sparkline ================= */
function Spark({ points, color = "var(--brass)", max, height = 40, width = 200, responsive = false }) {
  if (!points.length) return null;
  const hi = max || Math.max(...points, 1);
  const step = width / Math.max(points.length - 1, 1);
  const d = points.map((p, i) => `${i === 0 ? "M" : "L"} ${(i * step).toFixed(1)} ${(height - (p / hi) * height).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width={responsive ? "100%" : width} height={height} preserveAspectRatio="none" aria-hidden="true"
      style={responsive ? { display: "block" } : undefined}>
      <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/* ================= scatter (sleep vs that day's focus) ================= */
function Scatter({ points, width = 300, height = 170, color = "var(--brass)" }) {
  if (!points.length) return null;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const xMax = Math.max(...xs, 1), yMax = Math.max(...ys, 1);
  const pad = 8;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} aria-hidden="true">
      <line x1={pad} y1={height - pad} x2={width - pad} y2={height - pad} stroke="var(--steel)" strokeWidth="1" />
      <line x1={pad} y1={pad} x2={pad} y2={height - pad} stroke="var(--steel)" strokeWidth="1" />
      {points.map(([x, y], i) => {
        const px = pad + (x / xMax) * (width - pad * 2);
        const py = height - pad - (y / yMax) * (height - pad * 2);
        return <circle key={i} cx={px} cy={py} r="4" fill={color} opacity="0.7" />;
      })}
    </svg>
  );
}

/* ================= sleep windows: one bar per night, bed → wake ================
   Vertical axis is the clock (20:00 at the top, 12:00 at the bottom), so each
   bar IS the night: where it starts, where it ends, how long. The shaded band
   is the target window; a bar inside it is on schedule. Tap a night to edit it
   — including nights that were forgotten (dashed placeholder). */
function SleepWindows({ nights, targetBed, targetWake, targetHours, selected, onPick }) {
  const H = 236;
  const px = (m) => (Math.max(0, Math.min(WIN_SPAN, m)) / WIN_SPAN) * H;
  const tb = winPos(targetBed);
  const tw = tb + ((hhmmToMin(targetWake) - hhmmToMin(targetBed) + 1440) % 1440 || 1440);
  const ticks = [];
  for (let m = 0; m <= WIN_SPAN; m += 120) ticks.push(m);
  return (
    <div className="swin">
      <div className="swin-axis" style={{ height: H }} aria-hidden="true">
        {ticks.map((m) => <span key={m} style={{ top: px(m) }}>{parseInt(minToHM(20 * 60 + m), 10)}h</span>)}
      </div>
      <div className="swin-main">
        <div className="swin-bg" style={{ height: H }} aria-hidden="true">
          {ticks.map((m) => <i key={m} className="swin-grid" style={{ top: px(m) }} />)}
          <div className="swin-band" style={{ top: px(tb), height: px(tw) - px(tb) }} />
        </div>
        <div className="swin-cols">
          {nights.map((n) => {
            const log = n.log;
            const win = log && log.bed && log.wake;
            let bar = null;
            if (win) {
              const bp = winPos(log.bed), dur = Math.round(log.hours * 60);
              const ok = Math.abs(timeDeltaMin(log.bed, targetBed)) <= 30 && log.hours >= targetHours - 0.5;
              bar = <div className={`swin-bar ${ok ? "ok" : "off"}`} style={{ top: px(bp), height: Math.max(4, px(bp + dur) - px(bp)) }} />;
            } else if (log) {
              bar = <div className="swin-bar legacy" style={{ top: px(tb), height: Math.max(4, px(tb + log.hours * 60) - px(tb)) }} />;
            } else {
              bar = <div className="swin-bar empty" style={{ top: px(tb), height: px(tw) - px(tb) }}><span>+</span></div>;
            }
            const label = win ? `${log.bed} → ${log.wake}, ${log.hours} h` : log ? `${log.hours} h, no times` : "not logged";
            return (
              <button type="button" key={n.ds} className={`swin-col ${selected === n.ds ? "sel" : ""}`} onClick={() => onPick(n.ds)}
                aria-label={`Night ending ${n.long}: ${label}`} aria-pressed={selected === n.ds}>
                <div className="swin-cell" style={{ height: H }}>{bar}</div>
                <div className="swin-lbl">
                  <span>{n.wd}</span><b>{n.day}</b>
                  <em>{log ? `${log.hours}h` : "—"}</em>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* ================= year heatmap (habits) ================= */
function YearHeatmap({ habits }) {
  if (habits.length === 0) return null;
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const start = new Date(today.getTime() - (today.getDay() + 52 * 7) * DAY);
  const total = habits.length;
  const cols = [];
  const monthLabels = [];
  let prevMonth = "";
  let daysKept = 0;
  for (let w = 0; w < 53; w++) {
    const cells = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(start.getTime() + (w * 7 + d) * DAY);
      if (date > today) { cells.push(null); continue; }
      const ds = dateStr(date.getTime());
      const count = habits.reduce((a, h) => a + (h.history[ds] ? 1 : 0), 0);
      if (count > 0) daysKept++;
      cells.push({ ds, count });
    }
    const m = new Date(start.getTime() + w * 7 * DAY).toLocaleDateString("en-GB", { month: "short" });
    monthLabels.push(m !== prevMonth ? m : "");
    prevMonth = m;
    cols.push(cells);
  }
  const LEVELS = ["var(--heat0)", "var(--heat1)", "var(--heat2)", "var(--heat3)", "var(--heat4)"];
  const level = (count) => count === 0 ? 0 : Math.max(1, Math.round((count / total) * 4));
  return (
    <div className="panel" style={{ marginTop: 24 }}>
      <h3>The year — {daysKept} {daysKept === 1 ? "day" : "days"} with at least one habit kept</h3>
      <div className="heatwrap">
        <div>
          <div className="heatmonths" aria-hidden="true">
            {monthLabels.map((m, i) => <div key={i} className="heatmonth">{m}</div>)}
          </div>
          <div className="heatgrid" role="img" aria-label={`Habit heatmap for the last year: ${daysKept} days with at least one habit kept`}>
            {cols.map((cells, w) => (
              <div className="heatcol" key={w}>
                {cells.map((c, d) => c
                  ? <div key={d} className="heatcell" style={{ background: LEVELS[level(c.count)] }} title={`${c.ds} · ${c.count}/${total} habits`} />
                  : <div key={d} className="heatcell" style={{ background: "transparent" }} />)}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="setsub" style={{ marginTop: 10 }}>Each cell is a day — deeper jade, more habits kept.</div>
    </div>
  );
}

/* ================= App ================= */
export default function Calibre() {
  const { data, save, session, syncState } = useStore();
  const anki = useAnki();
  /* Google Calendar push-sync (Calibre → Google, per device; see gcal.js) */
  const [gcal, setGcal] = useState(() => {
    let on = false;
    try { on = localStorage.getItem(GCAL_ON_KEY) === "1"; } catch { /* ignore */ }
    return { on, ok: true, msg: "" };
  });
  useEffect(() => {
    if (!data || !gcal.on) return undefined;
    const t = setTimeout(async () => {
      const r = await gcalReconcile(data.blocks);
      setGcal((g) => ({ ...g, ok: r.ok, msg: r.ok ? "" : r.error === "reconnect" ? "Google session expired — reconnect to keep syncing." : r.error }));
    }, 1200);
    return () => clearTimeout(t);
  }, [data?.blocks, gcal.on]); // eslint-disable-line react-hooks/exhaustive-deps
  async function gcalConnect() {
    try {
      await gcalToken(true);
      try { localStorage.setItem(GCAL_ON_KEY, "1"); } catch { /* ignore */ }
      setGcal({ on: true, ok: true, msg: "" });
      const r = await gcalReconcile(data.blocks, true);
      if (!r.ok) setGcal({ on: true, ok: false, msg: r.error });
    } catch (e) {
      setGcal((g) => ({ ...g, ok: false, msg: "Couldn't connect: " + (e.message || "cancelled") }));
    }
  }
  function gcalOff() { gcalDisconnect(); setGcal({ on: false, ok: true, msg: "" }); }
  const [tab, setTab] = useState("today");
  const [insightRange, setInsightRange] = useState(7);
  const [planFilter, setPlanFilter] = useState("all"); // all | colle | ds
  const [showPast, setShowPast] = useState(false);
  const [calView, setCalView] = useState(() => {
    try { const v = localStorage.getItem("calibre:calview"); return ["week", "weekend", "month", "list"].includes(v) ? v : "week"; } catch { return "week"; }
  }); // week | weekend | month | list
  /* hour-row height: the whole 7h–24h grid fits the window, no inner scroll */
  const fitHourPx = () => Math.max(26, Math.min(46, Math.floor((window.innerHeight - 170) / (CAL_END - CAL_START))));
  const [HOUR_PX, setHourPx] = useState(fitHourPx);
  useEffect(() => {
    const onResize = () => setHourPx(fitHourPx());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [calAnchor, setCalAnchor] = useState(todayStr); // any day inside the period on screen
  const [blockEd, setBlockEd] = useState(null); // calendar block being created / edited
  const dragRef = useRef(null); // {blockId | taskId, grab: px from the block's top}

  /* ---------------- timer: timestamp-based, throttle-proof --------------- */
  const [timer, setTimer] = useState(loadTimer);
  const [now, setNow] = useState(Date.now());
  const [activeTask, setActiveTask] = useState(() => loadTimer().activeTask || null);
  const completedRef = useRef(false);

  const S = data?.settings || DEFAULT_SETTINGS;
  const total = timer.mode === "work" ? S.work * 60 : timer.mode === "break" ? S.break * 60 : S.longBreak * 60;
  const secondsLeft = timer.running
    ? Math.max(0, Math.round((timer.endAt - now) / 1000))
    : (timer.remaining ?? total);

  /* persist timer + pinned task across refreshes */
  useEffect(() => {
    try { localStorage.setItem(TIMER_KEY, JSON.stringify({ ...timer, activeTask })); } catch { /* ignore */ }
  }, [timer, activeTask]);

  /* tick from the wall clock; re-sync instantly when the tab wakes up */
  useEffect(() => {
    if (!timer.running) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    const onVis = () => setNow(Date.now());
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, [timer.running]);

  /* the calendar's "now" line and today's blocks move with the clock even
     when the timer is idle */
  useEffect(() => {
    if (timer.running || (tab !== "planning" && tab !== "today")) return;
    const id = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(id);
  }, [tab, timer.running]);

  /* countdown in the tab title while running */
  useEffect(() => {
    if (timer.running) {
      const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
      const ss = String(secondsLeft % 60).padStart(2, "0");
      document.title = `${mm}:${ss} · Calibre`;
    } else {
      document.title = "Calibre";
    }
  }, [timer.running, secondsLeft]);

  const completeSession = useCallback(() => {
    const endedAt = timer.endAt || Date.now(); // the planned end — a background tab may notice late
    if (S.sound) chime();
    if (document.hidden && "Notification" in window && Notification.permission === "granted") {
      try {
        new Notification(timer.mode === "work" ? "Session complete" : "Rest over", {
          body: timer.mode === "work"
            ? (S.autoBreak ? "Your rest has started." : "Time for a rest.")
            : (S.autoWork ? "Your next session has started." : "Back to work."),
        });
      } catch { /* ignore */ }
    }
    if (timer.mode === "work") {
      if (data) {
        const block = data.blocks.find((x) => x.id === activeTask);
        const sess = { date: todayStr(), mode: "work", minutes: S.work, blockId: block ? activeTask : null, project: block?.project || null };
        save({
          ...data,
          completedSessions: data.completedSessions + 1,
          focusMinutesTotal: data.focusMinutesTotal + S.work,
          sessions: [...data.sessions, sess],
        });
      }
      setTimer((t) => ({ ...t, ...afterWork(S, endedAt, timer.cycle + 1) }));
    } else {
      setTimer((t) => ({ ...t, ...afterRest(S, endedAt, t.cycle) }));
    }
  }, [data, save, timer.mode, timer.cycle, timer.endAt, S, activeTask]);

  /* completion detection lives in an effect, not inside a state updater —
     safe under StrictMode's double-invocation, guarded against firing twice */
  useEffect(() => {
    if (timer.running && secondsLeft === 0 && !completedRef.current) {
      completedRef.current = true;
      completeSession();
    }
    if (secondsLeft > 0) completedRef.current = false;
  }, [timer.running, secondsLeft, completeSession]);

  const toggleTimer = useCallback(() => {
    if (timer.running) {
      setTimer((t) => ({ ...t, running: false, endAt: null, remaining: secondsLeft }));
    } else {
      if ("Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
      setTimer((t) => ({ ...t, running: true, endAt: Date.now() + secondsLeft * 1000, remaining: null }));
    }
  }, [timer.running, secondsLeft]);
  /* minutes of the current work session already done (running or paused) */
  const elapsedMin = () => (timer.mode === "work" ? Math.floor((total - secondsLeft) / 60) : 0);
  /* Stopping early used to throw the time away. Now whatever you did is kept
     (undo is offered, e.g. if you let the timer run while away). */
  function savePartial() {
    const m = elapsedMin();
    if (m < 1) return;
    showUndo(`Saved ${m} min of focus`, data);
    save(withFocusTime(data, m, { blockId: activeTask, partial: true }));
  }
  function resetTimer() {
    savePartial();
    setTimer((t) => ({ ...t, running: false, endAt: null, remaining: null }));
  }
  function skip() {
    const endedAt = Date.now();
    if (timer.mode === "work") {
      savePartial();
      setTimer((t) => ({ ...t, ...afterWork(S, endedAt, timer.cycle + 1) }));
    } else {
      setTimer((t) => ({ ...t, ...afterRest(S, endedAt, t.cycle) }));
    }
  }
  /* "I started N minutes ago": start the session with that much already elapsed */
  function startBackdated(min) {
    if (timer.mode !== "work" || timer.running || timer.remaining != null) return;
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    const secs = Math.max(1, total - min * 60);
    setTimer((t) => ({ ...t, running: true, endAt: Date.now() + secs * 1000, remaining: null }));
  }

  /* "I worked but forgot the timer": add the time afterwards */
  const [addOpen, setAddOpen] = useState(false);
  const [addMin, setAddMin] = useState("");
  const [addDate, setAddDate] = useState("");
  const [addBlockId, setAddBlockId] = useState("");
  function addTime() {
    const m = parseInt(addMin, 10);
    const date = addDate || todayStr();
    if (!(m >= 1 && m <= 600) || date > todayStr()) return;
    showUndo(`Added ${m} min of focus`, data);
    save(withFocusTime(data, m, { date, blockId: addBlockId || null, manual: true }));
    setAddMin(""); setAddDate(""); setAddOpen(false);
  }

  const [newHabit, setNewHabit] = useState("");

  /* ---------- habits view state ---------- */
  const [habitView, setHabitView] = useState(() => {
    try { return localStorage.getItem("calibre:habitview") === "week" ? "week" : "list"; } catch { return "list"; }
  });
  const [openHabit, setOpenHabit] = useState(null);   // id of the expanded habit row
  const [habitDraft, setHabitDraft] = useState("");   // rename field of the expanded row
  const [showDoneHabits, setShowDoneHabits] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  /* ---------- sleep form ----------
     bedInput/wakeInput are only *overrides*: the fields show the existing log,
     the pending bedtime or the target schedule until the user types, so logging
     a night that went as planned is a single tap. sleepSel is the night being
     edited on the Reserve tab (null = last night). */
  const [bedInput, setBedInput] = useState("");
  const [wakeInput, setWakeInput] = useState("");
  const [sleepSel, setSleepSel] = useState(null);

  /* ---------- projects form ---------- */
  const [newProjName, setNewProjName] = useState("");
  const [newProjColor, setNewProjColor] = useState(PROJECT_COLORS[0]);
  const importRef = useRef(null);

  /* ---------- undo toast (replaces confirm dialogs for deletions) -------- */
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const showUndo = useCallback((msg, snapshot) => {
    clearTimeout(toastTimer.current);
    setToast({ msg, snapshot });
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  }, []);
  function undoNow() {
    if (toast?.snapshot) save(toast.snapshot);
    clearTimeout(toastTimer.current);
    setToast(null);
  }

  /* ---------- keyboard shortcuts: Space wind/pause · 1–6 tabs · N new ---- */
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable) return;
      if (document.querySelector(".modal")) return; // block editor open
      if (e.key === " ") {
        e.preventDefault();
        toggleTimer();
      } else if (e.key >= "1" && e.key <= String(NAV.length)) {
        setTab(NAV[+e.key - 1].id);
      } else if (e.key === "n" || e.key === "N") {
        /* new calendar block today, at the next half-hour */
        e.preventDefault();
        const d = new Date();
        const m = Math.min(23 * 60, Math.ceil((d.getHours() * 60 + d.getMinutes()) / 30) * 30);
        setTab("planning");
        setCalView((v) => (v === "week" || v === "weekend" ? v : "week"));
        setBlockEd({ id: null, label: "", project: "", taskId: null, dur: 60, done: false, date: todayStr(),
          start: `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}` });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleTimer]);

  /* ---------- reminders: wind-down, night log, calendar blocks ----------
     Fires at most once per day per kind, tracked in localStorage. Only
     works while the app (or its tab) is open — there is no push server. */
  const dataRef = useRef(null);
  useEffect(() => { dataRef.current = data; }, [data]);
  /* leaving the Reserve tab drops half-typed sleep times so they can't leak
     onto another night (arriving there with pre-filled times must keep them) */
  useEffect(() => { if (tab !== "reserve") { setBedInput(""); setWakeInput(""); setSleepSel(null); } }, [tab]);  useEffect(() => {
    if (!S.reminders) return;
    const readFired = () => {
      try { return JSON.parse(localStorage.getItem(REMIND_KEY)) || {}; } catch { return {}; }
    };
    const markFired = (kind) => {
      const today = todayStr();
      const prev = readFired();
      const next = {};
      for (const k of Object.keys(prev)) if (k.endsWith(today)) next[k] = true; // prune old days
      next[`${kind}:${today}`] = true;
      try { localStorage.setItem(REMIND_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    };
    const notify = (title, body) => {
      if (!("Notification" in window) || Notification.permission !== "granted") return false;
      try { new Notification(title, { body, icon: "/icon-192.png" }); return true; } catch { return false; }
    };
    const tick = () => {
      const d = dataRef.current;
      if (!d) return;
      const today = todayStr();
      const fired = readFired();
      const now = new Date();
      const nowMin = now.getHours() * 60 + now.getMinutes();

      /* wind-down: a 30-minute window starting 30 min before target bedtime */
      const [bh, bm] = (d.settings.targetBed || "23:00").split(":").map(Number);
      const windMin = (bh * 60 + bm - 30 + 1440) % 1440;
      const inWindWindow = nowMin >= windMin && nowMin < windMin + 30;
      if (inWindWindow && !fired[`wind:${today}`]) {
        if (notify("Wind down", `Target bedtime is ${d.settings.targetBed} — start closing the day.`)) markFired("wind");
      }

      /* forgot to log the night? nudge from 30 min after the target wake-up
         time, for two hours, while last night is still unlogged */
      const [wh, wm] = (d.settings.targetWake || "07:00").split(":").map(Number);
      const logMin = (wh * 60 + wm + 30) % 1440;
      if (nowMin >= logMin && nowMin < logMin + 120 && !d.sleepLog[today] && !d.sleepPending && !fired[`slog:${today}`]) {
        if (notify("Log your night", "Ten seconds: one tap if it went as planned, or correct the times.")) markFired("slog");
      }

      /* calendar blocks: a nudge five minutes before each one starts */
      for (const b of d.blocks || []) {
        if (b.date !== today || b.done) continue;
        const sm = hhmmToMin(b.start);
        if (nowMin >= sm - 5 && nowMin < sm + 5 && !fired[`blk-${b.id}:${today}`]) {
          if (notify(`${b.start} · ${b.label}`, `${fmtLen(b.dur)} on your planner.`)) markFired(`blk-${b.id}`);
        }
      }
    };
    tick();
    const id = setInterval(tick, 30000);
    return () => clearInterval(id);
  }, [S.reminders]);

  /* apply theme to the page chrome (backdrop + browser UI color) */
  useEffect(() => {
    const theme = THEMES[S.theme] ? S.theme : "nuit";
    document.body.dataset.calTheme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = THEMES[theme].chrome;
  }, [S.theme]);

  /* Anki → habit: once the day's queue is finished (nothing due, something
     reviewed), tick the habit whose name contains "anki". At most once per
     day, so unticking it by hand sticks. */
  useEffect(() => {
    const s = anki.state;
    if (s.status !== "ok" || !data || s.due !== 0 || s.done === 0) return;
    const today = todayStr();
    let marked = null;
    try { marked = localStorage.getItem(ANKI_MARK_KEY); } catch { /* ignore */ }
    if (marked === today) return;
    const h = data.habits.find((x) => /anki/i.test(x.name));
    if (!h) return;
    try { localStorage.setItem(ANKI_MARK_KEY, today); } catch { /* ignore */ }
    if (h.history[today]) return;
    const history = { ...h.history, [today]: true };
    save({ ...data, habits: data.habits.map((x) => (x.id === h.id ? { ...x, history, best: Math.max(x.best || 0, calcStreak(history)) } : x)) });
  }, [anki.state, data, save]);

  function addAnkiHabit() {
    if (data.habits.some((h) => /anki/i.test(h.name))) return;
    save({ ...data, habits: [...data.habits, { id: "h" + Date.now(), name: "Anki — today's cards", best: 0, history: {} }] });
  }

  function toggleReminders() {
    if (!S.reminders && "Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    setS({ reminders: !S.reminders });
  }

  /* ---------- auth form ---------- */
  const [email, setEmail] = useState("");
  const [authMsg, setAuthMsg] = useState("");
  async function sendLink() {
    if (!supabase || !email.trim()) return;
    setAuthMsg("Sending…");
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      options: { emailRedirectTo: window.location.origin },
    });
    setAuthMsg(error ? `Could not send link: ${error.message}` : "Check your inbox — a sign-in link is on its way.");
  }
  async function signOut() { await supabase?.auth.signOut(); setAuthMsg(""); }

  /* ---------- old task list ----------
     The task list is gone: everything goes in the calendar. Unfinished
     tasks from before are offered once each — moved into a block, or
     dismissed. */
  function delTask(id) {
    const tk = data.tasks.find((t) => t.id === id);
    showUndo(`Dismissed "${tk?.label}"`, data);
    save({ ...data, tasks: data.tasks.filter((t) => t.id !== id) });
  }

  /* ---------- projects ---------- */
  const projColor = (name) => data?.projects.find((p) => p.name === name)?.color || "var(--slate)";
  function addProject() {
    const name = newProjName.trim();
    if (!name || data.projects.some((p) => p.name.toLowerCase() === name.toLowerCase())) return;
    save({ ...data, projects: [...data.projects, { name, color: newProjColor }] });
    setNewProjName("");
  }
  function delProject(name) {
    showUndo(`Removed project "${name}"`, data);
    save({ ...data, projects: data.projects.filter((p) => p.name !== name) });
  }

  /* ---------- programme ---------- */
  function toggleProgramItem(id) {
    save({ ...data, programDone: { ...data.programDone, [id]: !data.programDone[id] } });
  }
  /* seed the prépa working rhythm: projects + daily habits (additive) */
  /* ---------- calendar blocks ---------- */
  function setCalViewSaved(v) {
    setCalView(v);
    try { localStorage.setItem("calibre:calview", v); } catch { /* ignore */ }
  }
  /* minutes after est. pomodoros, rounded to half-hours */
  const taskDur = (tk) => (tk?.est ? Math.min(240, Math.max(30, Math.round((tk.est * (S.work + S.break)) / 30) * 30)) : 60);
  /* first half-hour slot on `ds` from `from` where `dur` fits between blocks and khôlles */
  function freeStart(ds, dur, from = 9 * 60) {
    const busy = [
      ...data.blocks.filter((b) => b.date === ds).map((b) => [hhmmToMin(b.start), hhmmToMin(b.start) + b.dur]),
      ...AGENDA.filter((e) => e.kind === "colle" && e.date === ds).map((e) => [hhmmToMin(e.time), hhmmToMin(e.time) + COLLE_MIN]),
    ];
    for (let s0 = from; s0 + dur <= 23 * 60; s0 += 30) {
      if (!busy.some(([a, b]) => s0 < b && s0 + dur > a)) return s0;
    }
    return null;
  }
  function openBlock(init) {
    setBlockEd({ id: null, label: "", project: "", taskId: null, dur: 60, done: false, ...init });
  }
  function planTask(tk, ds) {
    const date = ds || (tk.due && tk.due >= todayStr() ? tk.due : todayStr());
    const dur = taskDur(tk);
    const nowM = new Date().getHours() * 60 + new Date().getMinutes();
    const from = date === todayStr() ? Math.max(9 * 60, Math.ceil(nowM / 30) * 30) : 9 * 60;
    /* fromTask: saving the block retires the old task */
    openBlock({ fromTask: tk.id, label: tk.label, project: tk.project || "", date, start: toHM(freeStart(date, dur, from) ?? from), dur });
  }
  function saveBlock() {
    const ed = blockEd;
    const label = ed.label.trim();
    if (!label || !ed.date || !/^\d{2}:\d{2}$/.test(ed.start)) return;
    const b = { id: ed.id || "b" + Date.now(), date: ed.date, start: ed.start, dur: ed.dur, label,
      project: ed.project || null, taskId: ed.taskId || null, done: !!ed.done };
    save({ ...data, blocks: ed.id ? data.blocks.map((x) => (x.id === ed.id ? b : x)) : [...data.blocks, b],
      tasks: ed.fromTask ? data.tasks.filter((x) => x.id !== ed.fromTask) : data.tasks });
    setBlockEd(null);
  }
  function delBlock(id) {
    const b = data.blocks.find((x) => x.id === id);
    showUndo(`Removed block "${b?.label}"`, data);
    save({ ...data, blocks: data.blocks.filter((x) => x.id !== id) });
    setBlockEd(null);
  }
  function toggleBlock(id) {
    save({ ...data, blocks: data.blocks.map((x) => (x.id === id ? { ...x, done: !x.done } : x)) });
  }
  /* drop on a day column: move a block, or place a weekend idea / an old task */
  function dropOnDay(e, ds) {
    e.preventDefault();
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top - (drag.grab || 0);
    const b = drag.blockId ? data.blocks.find((x) => x.id === drag.blockId) : null;
    const tk = drag.taskId ? data.tasks.find((x) => x.id === drag.taskId) : null;
    const sg = drag.suggestion || null; // week-end idea: becomes a plain block
    if (!b && !tk && !sg) return;
    const dur = b ? b.dur : sg ? sg.dur : taskDur(tk);
    const raw = CAL_START * 60 + Math.round(((y / HOUR_PX) * 60) / 30) * 30;
    const start = toHM(Math.max(CAL_START * 60, Math.min(CAL_END * 60 - dur, raw)));
    if (b) {
      save({ ...data, blocks: data.blocks.map((x) => (x.id === b.id ? { ...x, date: ds, start } : x)) });
    } else if (sg) {
      save({ ...data, blocks: [...data.blocks, { id: "b" + Date.now(), date: ds, start, dur, label: sg.label,
        project: sg.project || null, taskId: null, done: false }] });
    } else {
      save({ ...data, tasks: data.tasks.filter((x) => x.id !== tk.id),
        blocks: [...data.blocks, { id: "b" + Date.now(), date: ds, start, dur, label: tk.label,
          project: tk.project || null, taskId: null, done: false }] });
    }
  }

  function adoptRhythm() {
    /* alt: the French name an earlier version created, so it isn't duplicated */
    const wantProjects = [
      { name: "Maths", color: "#56e1e8" }, { name: "Physics", alt: "Physique", color: "#b98bff" },
      { name: "Khôlles", color: "#ff6b6b" }, { name: "TIPE", color: "#ffc46b" },
    ];
    const wantHabits = [
      { name: "Quick exercises (10 min of calculation)", alt: "Exos-minutes (10 min de calcul)" },
      { name: "Evening summary sheet (today's course)", alt: "Fiche du soir (cours du jour)" },
      { name: "English — 15 min", alt: "Anglais — 15 min" },
    ];
    const has = (list, w) => list.some((x) => [w.name, w.alt].filter(Boolean).some((n) => x.name.toLowerCase() === n.toLowerCase()));
    const newProjects = wantProjects.filter((w) => !has(data.projects, w)).map(({ name, color }) => ({ name, color }));
    const newHabits = wantHabits.filter((w) => !has(data.habits, w)).map((w) => w.name);
    if (newProjects.length === 0 && newHabits.length === 0) return;
    showUndo("Prépa rhythm adopted — projects and habits added", data);
    save({
      ...data,
      projects: [...data.projects, ...newProjects],
      habits: [...data.habits, ...newHabits.map((name, i) => ({ id: "h" + (Date.now() + i), name, best: 0, history: {} }))],
    });
  }

  /* ---------- backup ---------- */
  function exportData() {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `calibre-backup-${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
  function importData(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const obj = JSON.parse(reader.result);
        if (!obj || typeof obj !== "object" || !Array.isArray(obj.tasks)) {
          alert("That file doesn't look like a Calibre backup."); return;
        }
        if (confirm("Replace all current data with this backup?")) save(migrate(obj));
      } catch {
        alert("Could not read that file.");
      }
    };
    reader.readAsText(file);
  }

  /* ---------- habits ---------- */
  /* toggle one habit on a given day (default today) — the week grid uses
     this to backfill yesterday */
  function toggleHabit(id, ds = todayStr()) {
    save({
      ...data,
      habits: data.habits.map((h) => {
        if (h.id !== id) return h;
        const history = { ...h.history, [ds]: !h.history[ds] };
        return { ...h, history, best: Math.max(h.best || 0, calcStreak(history)) };
      }),
    });
  }
  function addHabit() {
    if (!newHabit.trim()) return;
    save({ ...data, habits: [...data.habits, { id: "h" + Date.now(), name: newHabit.trim(), best: 0, history: {} }] });
    setNewHabit("");
  }
  function delHabit(id) {
    const h = data.habits.find((x) => x.id === id);
    showUndo(`Deleted habit "${h?.name}"`, data);
    save({ ...data, habits: data.habits.filter((x) => x.id !== id) });
    setOpenHabit(null);
  }
  function renameHabit(id) {
    const name = habitDraft.trim();
    if (!name) return;
    save({ ...data, habits: data.habits.map((h) => (h.id === id ? { ...h, name } : h)) });
  }
  /* archiving hides a habit everywhere but keeps its whole history */
  function archiveHabit(id) {
    const h = data.habits.find((x) => x.id === id);
    showUndo(h?.archived ? `Restored "${h.name}"` : `Archived "${h?.name}" — history kept`, data);
    save({ ...data, habits: data.habits.map((x) => (x.id === id ? { ...x, archived: !x.archived } : x)) });
    setOpenHabit(null);
  }
  function setView(v) {
    setHabitView(v);
    try { localStorage.setItem("calibre:habitview", v); } catch { /* ignore */ }
  }

  /* ---------- sleep ---------- */
  /* times shown for a night: typed override → existing log → pending bedtime
     (tonight's key only) → target schedule */
  function nightTimes(dk) {
    const ex = data.sleepLog[dk];
    return {
      bed: bedInput || ex?.bed || (dk === todayStr() && pend?.bed) || S.targetBed,
      wake: wakeInput || ex?.wake || S.targetWake,
    };
  }
  function logSleep(dk) {
    const { bed, wake } = nightTimes(dk);
    const hours = sleepHours(bed, wake);
    if (hours == null || hours <= 0 || hours > 16) return;
    save({
      ...data,
      sleepLog: { ...data.sleepLog, [dk]: { bed, wake, hours } },
      sleepPending: dk === todayStr() ? null : data.sleepPending,
    });
    setBedInput(""); setWakeInput("");
  }
  function delSleep(dk) {
    const next = { ...data.sleepLog };
    delete next[dk];
    showUndo("Night removed", data);
    save({ ...data, sleepLog: next });
  }
  /* one tap at night… */
  function bedNow() {
    const n = new Date();
    save({ ...data, sleepPending: { bed: minToHM(n.getHours() * 60 + n.getMinutes()), date: todayStr() } });
  }
  /* …one tap in the morning, and the night is logged */
  function wakeNow() {
    const n = new Date();
    const wake = minToHM(n.getHours() * 60 + n.getMinutes());
    const hours = pend ? sleepHours(pend.bed, wake) : null;
    if (!pend || hours == null || hours <= 0 || hours > 16) {
      /* forgot to press "going to bed" (or it's stale): let the user fix the times */
      setSleepSel(null); setBedInput(pend?.bed || ""); setWakeInput(wake); setTab("reserve");
      return;
    }
    showUndo(`Night logged · ${pend.bed} → ${wake} (${hours} h)`, data);
    save({ ...data, sleepLog: { ...data.sleepLog, [todayStr()]: { bed: pend.bed, wake, hours } }, sleepPending: null });
  }

  /* ---------- settings ---------- */
  function setS(patch) { save({ ...data, settings: { ...S, ...patch } }); }
  function saveNotes(v) { save({ ...data, notes: v }); }

  /* ---------- derived stats ---------- */
  const stats = useMemo(() => {
    if (!data) return null;
    const last7 = [];
    for (let i = 6; i >= 0; i--) {
      const ds = dateStr(Date.now() - i * DAY);
      const mins = data.sessions.filter((s) => s.date === ds).reduce((a, s) => a + s.minutes, 0);
      last7.push({ ds, mins, sleep: data.sleepLog[ds]?.hours || 0 });
    }
    const todayMins = last7[6].mins;
    /* full countdowns finished today (not partial stops or time added by hand) */
    const sessionsToday = data.sessions.filter((s) => s.date === last7[6].ds && s.mode === "work" && !s.partial && !s.manual).length;
    const logged = last7.filter((d) => d.sleep > 0);
    const avgSleep = logged.length ? logged.reduce((a, d) => a + d.sleep, 0) / logged.length : 0;
    const clearedToday = data.blocks.filter((b) => b.done && b.date === todayStr()).length;
    const bestStreak = Math.max(0, ...data.habits.map((h) => calcStreak(h.history)));
    /* focus by project over the last 7 days */
    const cutoff = last7[0].ds;
    const byProject = {};
    data.sessions.forEach((s) => {
      if (s.date >= cutoff) {
        const p = s.project || "—";
        byProject[p] = (byProject[p] || 0) + s.minutes;
      }
    });
    const projectRows = Object.entries(byProject).sort((a, b) => b[1] - a[1]);
    return { last7, todayMins, sessionsToday, avgSleep, clearedToday, bestStreak, projectRows };
  }, [data]);

  /* Insights tab: same shape of derived numbers as `stats`, but over a
     user-selectable window (7/30/90 days) instead of a fixed week —
     kept separate so Today/Reserve's fixed 7-day view can't regress. */
  const rangeStats = useMemo(() => {
    if (!data) return null;
    const days = insightRange;
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const ds = dateStr(Date.now() - i * DAY);
      const mins = data.sessions.filter((s) => s.date === ds).reduce((a, s) => a + s.minutes, 0);
      const log = data.sleepLog[ds];
      series.push({ ds, mins, sleep: log?.hours || 0, bed: log?.bed || null });
    }
    const sleptDays = series.filter((d) => d.sleep > 0);
    const avgSleep = sleptDays.length ? sleptDays.reduce((a, d) => a + d.sleep, 0) / sleptDays.length : 0;
    const avgMins = Math.round(series.reduce((a, d) => a + d.mins, 0) / days);

    const bedMinutes = series.filter((d) => d.bed).map((d) => minutesFromNoon(d.bed));
    const consistency = bedMinutes.length >= 2 ? Math.max(0, Math.round(100 - (stdDev(bedMinutes) / 120) * 100)) : null;

    /* sleep is logged under the morning it ends on, so a night belongs to
       THAT day's focus (it was previously paired with the day after). The
       last entry — today, still in progress — is left out. */
    const pairs = [];
    for (let i = 0; i < series.length - 1; i++) {
      if (series[i].sleep > 0) pairs.push([series[i].sleep, series[i].mins]);
    }
    const r = pairs.length >= 3 ? pearson(pairs.map((p) => p[0]), pairs.map((p) => p[1])) : null;

    const cutoff = series[0].ds;
    const byProject = {};
    data.sessions.forEach((s) => {
      if (s.date >= cutoff) {
        const p = s.project || "—";
        byProject[p] = (byProject[p] || 0) + s.minutes;
      }
    });
    const projectRows = Object.entries(byProject).sort((a, b) => b[1] - a[1]);

    return { series, avgSleep, avgMins, consistency, projectRows, corr: { r, n: pairs.length, pairs } };
  }, [data, insightRange]);

  if (!data) {
    return (
      <div className="root" style={{ alignItems: "center", justifyContent: "center", minHeight: "100dvh", display: "flex", fontFamily: "'IBM Plex Mono', monospace", color: "#6fa8c8", fontSize: 13, letterSpacing: ".12em" }}>
        WINDING THE MECHANISM…
      </div>
    );
  }

  const t = todayStr();
  /* the block pinned to the timer (an id left over from the old task list matches nothing) */
  const pinned = data.blocks.find((b) => b.id === activeTask) || null;

  const targetHours = sleepHours(S.targetBed, S.targetWake) ?? 8;
  const todayLog = data.sleepLog[t] || null;
  const bedDelta = todayLog?.bed ? timeDeltaMin(todayLog.bed, S.targetBed) : null;

  /* programme: which phase/week are we in, what's the next unchecked step */
  const phaseStatus = (p) => (t > p.period[1] ? "done" : t >= p.period[0] ? "current" : "upcoming");
  const phaseAllItems = (p) => [...p.items, ...(p.weeks ? p.weeks.flatMap((w) => w.items) : [])];
  const currentPhase = PROGRAM.find((p) => phaseStatus(p) === "current")
    || PROGRAM.find((p) => phaseStatus(p) === "upcoming")
    || PROGRAM[PROGRAM.length - 1];
  const currentWeek = currentPhase.weeks?.find((w) => t >= w.period[0] && t <= w.period[1]) || null;
  const nextProgramItem = currentWeek?.items.find((it) => !data.programDone[it.id])
    || currentPhase.items.find((it) => !data.programDone[it.id])
    || phaseAllItems(currentPhase).find((it) => !data.programDone[it.id])
    || null;
  const daysToEcrits = Math.max(0, Math.ceil((new Date(ECRITS_2028 + "T09:00:00") - Date.now()) / DAY));

  /* planning: khôlles + DS. A khôlle earlier today counts as done; a DS has
     no time on the calendar, so it stays "upcoming" for its whole day. */
  const nowD = new Date();
  const nowHM = `${String(nowD.getHours()).padStart(2, "0")}:${String(nowD.getMinutes()).padStart(2, "0")}`;
  const evPast = (e) => e.date < t || (e.date === t && e.kind === "colle" && e.time <= nowHM);
  const upcoming = AGENDA.filter((e) => !evPast(e));
  const nextColle = upcoming.find((e) => e.kind === "colle") || null;
  const nextDS = upcoming.find((e) => e.kind === "ds") || null;
  const totalColles = AGENDA.filter((e) => e.kind === "colle").length;
  const totalDS = AGENDA.filter((e) => e.kind === "ds").length;
  const collesDone = totalColles - upcoming.filter((e) => e.kind === "colle").length;
  const dsDone = totalDS - upcoming.filter((e) => e.kind === "ds").length;
  const planList = AGENDA.filter((e) => (planFilter === "all" || e.kind === planFilter) && (showPast || !evPast(e)));
  const planPastCount = AGENDA.filter((e) => (planFilter === "all" || e.kind === planFilter) && evPast(e)).length;
  const planWeeks = [];
  planList.forEach((e) => {
    const mon = mondayOf(e.date);
    let w = planWeeks[planWeeks.length - 1];
    if (!w || w.mon !== mon) { w = { mon, days: [] }; planWeeks.push(w); }
    let d = w.days[w.days.length - 1];
    if (!d || d.date !== e.date) { d = { date: e.date, events: [] }; w.days.push(d); }
    d.events.push(e);
  });
  const evMeta = (e) => e.kind === "colle"
    ? `${e.time} · ${e.who} · room ${e.room}${e.q ? " ?" : ""}`
    : e.subj === "autre" ? "Day highlighted on the calendar, no label" : `Supervised test (DS) · ${SUBJECTS[e.subj].label}`;

  /* ---- calendar: the period on screen, blocks, week-end helpers ---- */
  const nowMinCal = nowD.getHours() * 60 + nowD.getMinutes();
  const calMon = mondayOf(calAnchor);
  const calWeek = Array.from({ length: 7 }, (_, k) => addDaysStr(calMon, k));
  const [wkSat, wkSun] = [calWeek[5], calWeek[6]];
  const calHours = Array.from({ length: CAL_END - CAL_START }, (_, i) => CAL_START + i);
  const blocksOn = (ds) => data.blocks.filter((b) => b.date === ds);
  const blockLabel = (b) => data.tasks.find((x) => x.id === b.taskId)?.label || b.label;
  const plannedMin = (ds) => blocksOn(ds).reduce((a, b) => a + b.dur, 0);
  const todayBlocks = blocksOn(t).sort((a, b) => a.start.localeCompare(b.start));
  /* the user's project for a school subject ("Maths", "Physique"…), if any */
  const projectFor = (subj) => data.projects.find((p) => [SUBJECTS[subj]?.label, SUBJECTS[subj]?.fr].filter(Boolean)
    .some((n) => p.name.toLowerCase() === n.toLowerCase()))?.name || "";
  const shiftCal = (dir) => {
    if (calView === "month") {
      const [y, m] = calAnchor.split("-").map(Number);
      setCalAnchor(dateStr(new Date(y, m - 1 + dir, 1, 12).getTime()));
    } else setCalAnchor(addDaysStr(calAnchor, 7 * dir));
  };
  const [calY, calM] = calAnchor.split("-").map(Number);
  const calTitle = calView === "month"
    ? new Date(calY, calM - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" })
    : calView === "weekend"
      ? `Weekend of ${enDay(wkSat).day}${enDay(wkSat).mon === enDay(wkSun).mon ? "" : " " + enDay(wkSat).mon}–${enDay(wkSun).long}`
      : `Week of ${enDay(calMon).long}`;
  const calWkNo = COLLE_WEEKS.indexOf(calMon) + 1;
  /* "+ Bloc": today if it's on screen, else the first day of the period */
  const calDays = calView === "weekend" ? [wkSat, wkSun] : calWeek;
  const addBlockHere = () => {
    const ds = calDays.includes(t) ? t : calDays[0];
    const from = ds === t ? Math.max(9 * 60, Math.ceil(nowMinCal / 30) * 30) : 9 * 60;
    openBlock({ date: ds, start: toHM(freeStart(ds, 60, from) ?? from) });
  };

  /* week-end: what's coming, what to prepare, what's still unplaced */
  const weHorizon = AGENDA.filter((e) => e.date >= wkSat && e.date <= addDaysStr(wkSat, 8) && !evPast(e));
  const weBlocks = data.blocks.filter((b) => b.date === wkSat || b.date === wkSun);
  const weSuggestions = [
    ...weHorizon.filter((e) => e.date > wkSun).map((e) => e.kind === "colle"
      ? { key: e.id, label: `Prepare for the ${evTitle(e).charAt(0).toLowerCase()}${evTitle(e).slice(1)} — course + standard exercises`, dur: 90, project: projectFor(e.subj), why: `${relDayLabel(e.date, t)} · ${e.time}`, color: SUBJECTS[e.subj].color }
      : { key: e.id, label: `Revise — ${e.label}`, dur: 120, project: projectFor(e.subj), why: relDayLabel(e.date, t), color: SUBJECTS[e.subj].color }),
    { key: "pb", label: "DS-style problem under timed conditions", dur: 180, project: projectFor("maths"), why: "the weekend ritual", color: "var(--brass)" },
    { key: "fiches", label: "Write up the week's summary sheets", dur: 60, project: "", why: "routine", color: "var(--jade)" },
  ];
  /* unfinished tasks from the old task list, waiting to be moved into the calendar */
  const oldTasks = data.tasks
    .filter((tk) => !tk.done)
    .sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || ({ high: 0, med: 1, low: 2 })[a.priority] - ({ high: 0, med: 1, low: 2 })[b.priority]);
  const weTarget = wkSun < t ? wkSat : wkSat < t ? wkSun : wkSat; // first week-end day not already gone
  const renderOldTasks = (targetDay) => oldTasks.length > 0 && (
    <div className="panel" style={{ marginTop: 14 }}>
      <h3>From your old task list <span className="esttag">· {oldTasks.length} left</span></h3>
      <div className="setsub" style={{ margin: "-6px 0 8px" }}>The task list is gone — drag each one into the calendar, place it, or dismiss it.</div>
      {oldTasks.map((tk) => (
        <div className="drow" key={tk.id} draggable style={{ cursor: "grab" }}
          onDragStart={(e) => { dragRef.current = { taskId: tk.id, grab: 0 }; e.dataTransfer.setData("text/plain", tk.label); }}>
          <span className="pdot" style={{ background: projColor(tk.project) }} aria-hidden="true" />
          <div className="lbody">
            <div className="llabel" style={{ fontSize: 13 }}>{tk.label}</div>
            <div className="setsub">
              {fmtLen(taskDur(tk))}{tk.due ? ` · due ${relDayLabel(tk.due, t).replace(/^(Today|Tomorrow)$/, (m) => m.toLowerCase())}` : ""}{tk.priority === "high" ? " · high priority" : ""}
            </div>
          </div>
          <button className="laction" onClick={() => planTask(tk, targetDay)}>place</button>
          <button className="laction del" onClick={() => delTask(tk.id)}>dismiss</button>
        </div>
      ))}
    </div>
  );
  const placeSuggestion = (sg) => {
    const days = [wkSat, wkSun].filter((d) => d >= t);
    const ds = days.find((d) => freeStart(d, sg.dur) != null) || days[0] || wkSat;
    openBlock({ date: ds, start: toHM(freeStart(ds, sg.dur) ?? 9 * 60), label: sg.label, dur: sg.dur, project: sg.project });
  };
  /* rough free time: 9h–22h awake, minus blocks and khôlles */
  const freeMin = (ds) => Math.max(0, 13 * 60 - plannedMin(ds) - AGENDA.filter((e) => e.kind === "colle" && e.date === ds).length * COLLE_MIN);

  /* month grid: Monday before the 1st → Sunday after the last day */
  const monthGrid = [];
  if (calView === "month") {
    const last = dateStr(new Date(calY, calM, 0, 12).getTime());
    const end = addDaysStr(mondayOf(last), 6);
    for (let d = mondayOf(`${calY}-${String(calM).padStart(2, "0")}-01`); d <= end; d = addDaysStr(d, 1)) monthGrid.push(d);
  }

  const renderCalGrid = (days, wide) => (
    <div className="cal-scroll">
      <div className={`cal ${wide ? "wide" : ""}`} style={{ "--cols": days.length }}>
        <div className="cal-sticky">
          <div className="cal-row">
            <div className="cal-gut" />
            {days.map((ds) => {
              const f = enDay(ds), pm = plannedMin(ds);
              return (
                <div key={ds} className={`cal-dh ${ds === t ? "today" : ""} ${ds < t ? "past" : ""}`}>
                  <span className="cal-dh-wd">{f.wd}</span>
                  <span className="cal-dh-dn">{f.day}</span>
                  <span className="cal-dh-load">{pm > 0 ? fmtLen(pm) : " "}</span>
                </div>
              );
            })}
          </div>
          <div className="cal-row cal-allday">
            <div className="cal-gut">day</div>
            {days.map((ds) => (
              <div key={ds} className="cal-ad">
                {AGENDA.filter((e) => e.kind === "ds" && e.date === ds).map((e) => (
                  <span key={e.id} className="cal-pill ds" style={{ "--c": SUBJECTS[e.subj].color }} title={evMeta(e)}>{e.label}</span>
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="cal-row">
          <div className="cal-gut">
            {calHours.map((h) => <div key={h} className="cal-hl" style={{ height: HOUR_PX }}>{String(h).padStart(2, "0")}:00</div>)}
          </div>
          {days.map((ds) => {
            const items = layoutDay([
              ...AGENDA.filter((e) => e.kind === "colle" && e.date === ds)
                .map((e) => ({ id: e.id, kind: "colle", ev: e, s: hhmmToMin(e.time), e: hhmmToMin(e.time) + COLLE_MIN })),
              ...blocksOn(ds).map((b) => ({ id: b.id, kind: "block", b, s: hhmmToMin(b.start), e: hhmmToMin(b.start) + b.dur })),
            ]);
            return (
              <div key={ds} className={`cal-col ${ds === t ? "today" : ""}`} style={{ height: calHours.length * HOUR_PX }}
                onClick={(e) => {
                  if (e.target !== e.currentTarget) return;
                  const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
                  const m = CAL_START * 60 + Math.floor((y / HOUR_PX) * 2) * 30;
                  openBlock({ date: ds, start: toHM(Math.min(m, CAL_END * 60 - 30)) });
                }}
                onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }}
                onDrop={(e) => dropOnDay(e, ds)}>
                {items.map((it) => {
                  const s = Math.max(it.s, CAL_START * 60), en = Math.min(it.e, CAL_END * 60);
                  if (en <= s) return null;
                  const h = Math.max(20, ((en - s) / 60) * HOUR_PX - 2);
                  const pos = {
                    top: ((s - CAL_START * 60) / 60) * HOUR_PX + 1, height: h,
                    left: `calc(${(it.lane / it.lanes) * 100}% + 2px)`, width: `calc(${100 / it.lanes}% - 4px)`,
                  };
                  if (it.kind === "colle") {
                    const ev = it.ev;
                    return (
                      <div key={it.id} className={`cal-ev colle ${evPast(ev) ? "past" : ""}`} style={{ ...pos, "--c": SUBJECTS[ev.subj].color }}
                        title={`${evTitle(ev)} · ${evMeta(ev)}`}>
                        <b>{evTitle(ev)}</b>
                        {h >= 28 && <span>{ev.time} · {ev.room}{ev.q ? " ?" : ""}</span>}
                      </div>
                    );
                  }
                  const b = it.b;
                  const open = () => openBlock({ ...b, label: blockLabel(b), project: b.project || "" });
                  return (
                    <div key={it.id} className={`cal-ev blk ${b.done ? "done" : ""}`} style={{ ...pos, "--c": b.project ? projColor(b.project) : "var(--brass)" }}
                      draggable
                      onDragStart={(e) => {
                        dragRef.current = { blockId: b.id, grab: e.clientY - e.currentTarget.getBoundingClientRect().top };
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", b.label);
                      }}
                      role="button" tabIndex={0} onClick={open}
                      onKeyDown={(e) => { if (e.key === "Enter") open(); }}
                      aria-label={`${blockLabel(b)}, ${b.start}, ${fmtLen(b.dur)}${b.done ? ", done" : ""}`}>
                      <button className="cal-tick" onClick={(e) => { e.stopPropagation(); toggleBlock(b.id); }}
                        aria-label={b.done ? "Mark as to do" : "Mark done"}>{b.done ? "✓" : ""}</button>
                      <b>{blockLabel(b)}</b>
                      {h >= 28 && <span>{fmtHM(it.s)}–{fmtHM(it.e)}</span>}
                    </div>
                  );
                })}
                {ds === t && nowMinCal >= CAL_START * 60 && (
                  <div className="cal-now" style={{ top: ((nowMinCal - CAL_START * 60) / 60) * HOUR_PX }} aria-hidden="true" />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  /* ---- habits: active vs archived, what's left today ---- */
  const wk7 = Array.from({ length: 7 }, (_, k) => addDaysStr(t, k - 6));
  const activeHabits = data.habits.filter((h) => !h.archived);
  const archivedHabits = data.habits.filter((h) => h.archived);
  const habitsTodo = activeHabits.filter((h) => !h.history[t]);
  const habitsDone = activeHabits.filter((h) => h.history[t]);

  /* ---- sleep: live bedtime, last 7 nights, debt, tonight's plan ---- */
  const nowMin = nowD.getHours() * 60 + nowD.getMinutes();
  /* a pending bedtime older than 16 h means "I'm up" was never pressed — ignore it */
  const pendAge = data.sleepPending ? (Date.now() - new Date(`${data.sleepPending.date}T${data.sleepPending.bed}:00`).getTime()) / 60000 : null;
  const pend = data.sleepPending && pendAge >= 0 && pendAge <= 16 * 60 ? data.sleepPending : null;
  const nights7 = wk7.map((ds) => ({ ds, log: data.sleepLog[ds] || null, ...enDay(ds) }));
  const loggedNights = nights7.filter((n) => n.log && n.log.hours > 0);
  const avg7 = loggedNights.length ? loggedNights.reduce((a, n) => a + n.log.hours, 0) / loggedNights.length : 0;
  /* debt = minutes short of the target, summed over the nights logged this week */
  const debtMin = Math.round(loggedNights.reduce((a, n) => a + Math.max(0, targetHours * 60 - n.log.hours * 60), 0));
  /* pay it back over ~5 evenings, in 15-min steps, never more than an hour earlier */
  const catchUp = debtMin < 30 ? 0 : Math.min(60, Math.max(15, Math.round(debtMin / 5 / 15) * 15));
  const tomorrowDS = AGENDA.find((e) => e.kind === "ds" && e.date === addDaysStr(t, 1)) || null;
  /* the night before a DS: be in bed at least 8 h before the target wake-up */
  const dsCatchUp = tomorrowDS ? Math.max(0, -(timeDeltaMin(minToHM(hhmmToMin(S.targetWake) - 480), S.targetBed) ?? 0)) : 0;
  const tonightExtra = Math.max(catchUp, dsCatchUp);
  const tonightBed = minToHM(hhmmToMin(S.targetBed) - tonightExtra);
  const sinceBed = (nowMin - hhmmToMin(tonightBed) + 1440) % 1440;
  const lateMin = sinceBed > 0 && sinceBed < 300 ? sinceBed : 0; // up to 5 h past bedtime still counts as "late"
  const untilBed = (hhmmToMin(tonightBed) - nowMin + 1440) % 1440;
  const bedCountdown = lateMin
    ? { late: true, text: `${fmtDur(lateMin)} past` }
    : untilBed <= 360 ? { late: false, text: `in ${fmtDur(untilBed)}` } : { late: false, text: `at ${tonightBed}` };
  const tonightNotes = [];
  if (catchUp > 0 && catchUp >= dsCatchUp) tonightNotes.push(`Sleep debt ${fmtDur(debtMin)} over ${loggedNights.length} night${loggedNights.length > 1 ? "s" : ""} — ${catchUp} min earlier tonight pays it back in about 5 evenings.`);
  if (tomorrowDS) tonightNotes.push(`Tomorrow: ${tomorrowDS.label} — aim for 8 h.`);
  const isNightHours = nowMin >= 19 * 60 || nowMin < 4 * 60;
  /* pending → sleeping; log → morning/day and last night is missing; evening → plan tonight; done → nothing to do */
  const sleepMode = pend ? "pending" : !todayLog && !isNightHours ? "log" : isNightHours ? "evening" : "done";
  const selDate = sleepSel || t;

  /* does sleep change how much you focus? same-day focus after short vs long nights */
  const sleepInsight = (() => {
    const focusOn = {};
    data.sessions.forEach((s) => { focusOn[s.date] = (focusOn[s.date] || 0) + s.minutes; });
    const thr = Math.max(6, targetHours - 0.5);
    const hi = [], lo = [];
    for (let i = 1; i <= 60; i++) { // today is excluded: its focus time isn't finished
      const ds = addDaysStr(t, -i);
      const log = data.sleepLog[ds];
      if (!log || !(log.hours > 0) || !focusOn[ds]) continue;
      (log.hours >= thr ? hi : lo).push(focusOn[ds]);
    }
    if (hi.length < 3 || lo.length < 3) return null;
    const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
    return { thr, hi: avg(hi), lo: avg(lo), nHi: hi.length, nLo: lo.length };
  })();

  /* two time fields pre-filled with the best guess (existing log → pending
     bedtime → target), so a night that went as planned is one tap */
  const sleepTimesRow = (dk) => {
    const { bed, wake } = nightTimes(dk);
    const hrs = sleepHours(bed, wake);
    const logged = data.sleepLog[dk];
    const asPlanned = bed === S.targetBed && wake === S.targetWake;
    const bad = hrs == null || hrs <= 0 || hrs > 16;
    const dBed = bad ? null : timeDeltaMin(bed, S.targetBed);
    return (
      <>
        <div className="composer" style={{ marginTop: 0, alignItems: "flex-end" }}>
          <label className="tlabel">Bed
            <input type="time" className="inp" aria-label="Bedtime" value={bed} onChange={(e) => setBedInput(e.target.value)} />
          </label>
          <label className="tlabel">Up
            <input type="time" className="inp" aria-label="Wake time" value={wake} onChange={(e) => setWakeInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && logSleep(dk)} />
          </label>
          <button className="addbtn" disabled={bad} onClick={() => logSleep(dk)}>
            {logged ? "Update" : asPlanned ? "As planned ✓" : "Save"}
          </button>
        </div>
        <div className="setsub" style={{ marginTop: 8, color: bad ? "var(--crimson)" : undefined }}>
          {bad
            ? "Check the times — that doesn't look like a night."
            : `${hrs} h of sleep${asPlanned ? " — exactly your target" : dBed ? ` · bed ${fmtDelta(dBed)}` : ""}`}
        </div>
      </>
    );
  };

  /* the sleep card: it changes with the moment — log last night, sleeping, plan tonight, or a summary */
  const renderSleepPanel = (title = "Reserve") => (
    <div className="panel">
      <h3>{title}</h3>
      {sleepMode === "pending" && (
        <>
          <div className="sleep-q">Sleeping since <b>{pend.bed}</b></div>
          <div className="setsub">Tap when you wake up — the night logs itself.</div>
          <div className="sleep-actions"><button className="addbtn" style={{ padding: "0 26px" }} onClick={wakeNow}>I'm up</button></div>
        </>
      )}
      {sleepMode === "log" && (
        <>
          <div className="sleep-q">Last night?</div>
          <div className="setsub" style={{ marginBottom: 12 }}>Pre-filled with your target — one tap if it went as planned, otherwise correct the times.</div>
          {sleepTimesRow(t)}
        </>
      )}
      {sleepMode === "evening" && (
        <>
          <div className="sleep-q">Bed at <b>{tonightBed}</b> <span style={{ color: bedCountdown.late ? "var(--crimson)" : "var(--slate)", fontSize: 13 }}>· {bedCountdown.text}</span></div>
          {tonightNotes.map((n, i) => <div className="setsub" key={i} style={{ marginTop: 3 }}>{n}</div>)}
          <div className="sleep-actions">
            <button className="addbtn" style={{ padding: "0 26px" }} onClick={bedNow}>Going to bed</button>
            {!todayLog && <button className="laction" onClick={() => { setSleepSel(null); setTab("reserve"); }}>Last night isn't logged — log it →</button>}
          </div>
        </>
      )}
      {sleepMode === "done" && (
        <>
          <div className="sleep-q"><b>{todayLog.hours} h</b>{todayLog.bed && todayLog.wake ? <span style={{ color: "var(--slate)", fontSize: 13 }}> · {todayLog.bed} → {todayLog.wake}</span> : null}</div>
          {bedDelta != null && <div className="setsub" style={{ color: Math.abs(bedDelta) <= 15 ? "var(--jade)" : "var(--crimson)" }}>Bed {fmtDelta(bedDelta)}</div>}
          <div className="setsub" style={{ marginTop: 3 }}>
            {debtMin >= 30 ? `Sleep debt ${fmtDur(debtMin)} this week` : "No sleep debt this week"} · tonight: bed at {tonightBed}
          </div>
        </>
      )}
    </div>
  );

  /* one compact habit row; the details (best, 6-week strip, rename, archive, delete) open on demand */
  const last42 = Array.from({ length: 42 }, (_, k) => addDaysStr(t, k - 41));
  const renderHabitRow = (h) => {
    const done = !!h.history[t];
    const streak = calcStreak(h.history);
    const open = openHabit === h.id;
    const toggleOpen = () => { setOpenHabit(open ? null : h.id); setHabitDraft(h.name); };
    return (
      <div className={`hrow ${done ? "done" : ""}`} key={h.id}>
        <div className="hmain">
          <button className={`hcheck ${done ? "on" : ""}`} onClick={() => toggleHabit(h.id)} role="checkbox" aria-checked={done}
            aria-label={`${done ? "Untick" : "Tick"} "${h.name}" for today`}>{done ? "✓" : ""}</button>
          <button className="hname" onClick={toggleOpen} aria-expanded={open}>{h.name}</button>
          {streak > 0 && <span className="hstreak" title="current streak">{streak} d</span>}
          <span className="hdots" aria-hidden="true">{wk7.map((ds) => <i key={ds} className={h.history[ds] ? "f" : ""} />)}</span>
          <button className="laction" onClick={toggleOpen} aria-label={`Details for "${h.name}"`}>{open ? "▴" : "⋯"}</button>
        </div>
        {open && (
          <div className="hdetail">
            <div className="setsub">Streak {streak} d · best {Math.max(h.best || 0, streak)} d · {last42.filter((ds) => h.history[ds]).length} of the last 42 days</div>
            <div className="hheat" aria-hidden="true">{last42.map((ds) => <i key={ds} className={h.history[ds] ? "f" : ""} title={ds} />)}</div>
            <div className="composer" style={{ marginTop: 12 }}>
              <input className="inp" style={{ flex: 1, minWidth: 140 }} value={habitDraft} aria-label="Rename habit"
                onChange={(e) => setHabitDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && renameHabit(h.id)} />
              <button className="quiet" style={{ marginTop: 0 }} onClick={() => renameHabit(h.id)}>Rename</button>
              <button className="quiet" style={{ marginTop: 0 }} onClick={() => archiveHabit(h.id)}>Archive</button>
              <button className="danger" style={{ marginTop: 0, marginRight: 0 }} onClick={() => delHabit(h.id)}>Delete</button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const SYNC = {
    local: { color: "var(--slate)", label: "Local only — data stays in this browser" },
    syncing: { color: "var(--brass)", label: "Syncing…" },
    synced: { color: "var(--jade)", label: "Synced to cloud" },
    error: { color: "var(--crimson)", label: "Sync error — changes saved locally" },
  }[syncState];

  return (
    <div className={`root t-${THEMES[S.theme] ? S.theme : "nuit"}`}>
      <style>{`
        .root{
          font-family:'IBM Plex Sans',sans-serif;background:transparent;color:var(--ivory);
          position:relative;z-index:1;display:flex;min-height:100dvh;
        }
        /* ---- thème Nuit (défaut) ---- */
        .root.t-nuit{
          --brass:#56e1e8;--brass-lo:#2ab8c0;--on-accent:#020d2e;
          --anthracite:rgba(2,18,70,0.58);--steel:rgba(86,225,232,0.18);--steel-strong:rgba(86,225,232,0.4);
          --case:rgba(86,225,232,0.75);
          --crimson:#ff6b6b;--jade:#4ecdc4;--ivory:#e8f4ff;--slate:#6fa8c8;
          --surface:rgba(2,12,50,0.55);--surface-2:rgba(2,18,70,0.65);
          --nav-bg:rgba(2,10,42,0.72);--main-bg:rgba(2,10,42,0.35);
          --row-line:rgba(86,225,232,0.08);--toast-bg:rgba(2,14,56,0.94);--opt-bg:#021242;
          --tint-a:var(--tint-a);--tint-b:var(--tint-b);--tint-c:var(--tint-c);
          --heat0:rgba(86,225,232,0.08);--heat1:rgba(78,205,196,0.28);--heat2:rgba(78,205,196,0.5);
          --heat3:rgba(78,205,196,0.75);--heat4:#4ecdc4;
          --shadow:none;
        }
        /* ---- thème Ciel (clair) ---- */
        .root.t-ciel{
          --brass:#0879a8;--brass-lo:#065f85;--on-accent:#ffffff;
          --anthracite:rgba(240,248,253,0.66);--steel:rgba(9,66,105,0.18);--steel-strong:rgba(8,121,168,0.4);
          --case:rgba(7,80,120,0.75);
          --crimson:#d4494e;--jade:#0e8a74;--ivory:#0d2b45;--slate:#48688a;
          --surface:rgba(244,250,254,0.78);--surface-2:rgba(255,255,255,0.88);
          --nav-bg:rgba(235,245,252,0.82);--main-bg:rgba(230,242,250,0.42);
          --row-line:rgba(9,66,105,0.1);--toast-bg:rgba(244,250,254,0.97);--opt-bg:#eaf4fb;
          --tint-a:rgba(8,121,168,0.08);--tint-b:rgba(8,121,168,0.14);--tint-c:rgba(8,121,168,0.25);
          --heat0:rgba(9,66,105,0.08);--heat1:rgba(14,138,116,0.25);--heat2:rgba(14,138,116,0.45);
          --heat3:rgba(14,138,116,0.7);--heat4:#0e8a74;
          --shadow:0 2px 14px rgba(10,50,90,0.08);
        }
        /* ---- theme Noir (black, monochrome) ---- */
        .root.t-noir{
          --brass:#ededed;--brass-lo:#c9c9c9;--on-accent:#141414;
          --anthracite:#1e1e1e;--steel:rgba(255,255,255,0.09);--steel-strong:rgba(255,255,255,0.24);
          --case:rgba(255,255,255,0.8);
          --crimson:#e5484d;--jade:#d6d6d6;--ivory:#ececec;--slate:#8c8c8c;
          --surface:#202020;--surface-2:#262626;
          --nav-bg:#151515;--main-bg:#191919;
          --row-line:rgba(255,255,255,0.06);--toast-bg:#242424;--opt-bg:#1f1f1f;
          --tint-a:rgba(255,255,255,0.04);--tint-b:rgba(255,255,255,0.08);--tint-c:rgba(255,255,255,0.14);
          --heat0:rgba(255,255,255,0.06);--heat1:rgba(255,255,255,0.22);--heat2:rgba(255,255,255,0.42);
          --heat3:rgba(255,255,255,0.68);--heat4:#f2f2f2;
          --shadow:none;
        }
        .root.t-noir .main{backdrop-filter:none;-webkit-backdrop-filter:none;}
        /* fond de page selon le thème (éléments hors .root) */
        body[data-cal-theme="ciel"] .cal-gradient,body[data-cal-theme="noir"] .cal-gradient{display:none;}
        body[data-cal-theme="noir"] .cal-backdrop{background:#191919 !important;}
        body[data-cal-theme="ciel"] .cal-backdrop{
          background:
            radial-gradient(120% 90% at 80% 5%, #bcd8ee 0%, rgba(188,216,238,0) 60%),
            radial-gradient(100% 80% at 10% 90%, #a9cce6 0%, rgba(169,204,230,0) 55%),
            linear-gradient(160deg, #cfe2f1 0%, #bed7ea 60%, #b4d2e9 100%) !important;
        }
        .root *{box-sizing:border-box;}
        .nav{width:104px;background:var(--nav-bg);backdrop-filter:blur(22px);
          -webkit-backdrop-filter:blur(22px);border-right:1px solid var(--steel);
          display:flex;flex-direction:column;align-items:center;padding:22px 0;gap:4px;flex-shrink:0;}
        .logo{font-family:'Fraunces',serif;font-weight:500;font-size:13px;letter-spacing:.24em;
          color:var(--brass);margin-bottom:26px;}
        .navbtn{width:80px;padding:11px 0;border:none;background:transparent;color:var(--slate);
          font-size:11px;letter-spacing:.04em;cursor:pointer;display:flex;flex-direction:column;
          align-items:center;gap:5px;border-radius:9px;transition:.18s;font-family:inherit;}
        .navbtn .ic{font-size:19px;line-height:1;}
        .navbtn:hover{color:var(--ivory);background:var(--tint-a);}
        .navbtn.on{color:var(--brass);background:var(--tint-b);}
        .syncdot{margin-top:auto;width:9px;height:9px;border-radius:50%;flex-shrink:0;}
        .main{flex:1;padding:32px 40px;overflow-y:auto;max-height:100dvh;
          background:var(--main-bg);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);}
        .h1{font-family:'Fraunces',serif;font-weight:500;font-size:27px;margin:0 0 3px;letter-spacing:.01em;color:var(--ivory);}
        .sub{color:var(--slate);font-size:13px;margin:0 0 26px;}
        .mono{font-family:'IBM Plex Mono',monospace;}

        /* focus */
        .dial{display:flex;flex-direction:column;align-items:center;gap:6px;width:100%;}
        .dial-svg{width:100%;max-width:640px;height:auto;display:block;}
        .dial-ghost{font-family:'IBM Plex Mono',monospace;font-size:30px;font-weight:600;letter-spacing:.05em;}
        .dial-big{font-family:'IBM Plex Mono',monospace;font-size:82px;fill:var(--ivory);letter-spacing:.01em;}
        .dial-mode{font-family:'IBM Plex Mono',monospace;font-size:13px;letter-spacing:.18em;}
        .dial-desc{font-family:'IBM Plex Sans',sans-serif;font-size:14.5px;fill:var(--slate);}
        .dial-ctrl{display:flex;gap:10px;}
        .crown{background:var(--brass);color:var(--on-accent);border:none;padding:11px 30px;border-radius:22px;
          font-weight:600;font-size:13px;cursor:pointer;letter-spacing:.03em;font-family:inherit;}
        .crown:active{background:var(--brass-lo);}
        .ghost{background:var(--tint-a);border:1px solid var(--steel);color:var(--case);padding:11px 20px;
          border-radius:22px;font-size:13px;cursor:pointer;font-family:inherit;}
        .ghost:hover{border-color:var(--brass);background:var(--tint-b);}
        .focus-task{margin-top:22px;text-align:center;font-size:13px;color:var(--slate);}
        .focus-task b{color:var(--ivory);font-weight:500;}
        .stat-row{display:flex;gap:14px;justify-content:center;margin-top:26px;flex-wrap:wrap;}
        .stat{background:var(--surface);box-shadow:var(--shadow);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
          border:1px solid var(--steel);border-radius:11px;
          padding:14px 22px;text-align:center;min-width:112px;}
        .stat .num{font-family:'IBM Plex Mono',monospace;font-size:23px;color:var(--brass);}
        .stat .lbl{font-size:10px;color:var(--slate);letter-spacing:.07em;margin-top:2px;}

        /* tasks */
        .toolbar{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:16px;}
        .chip{background:var(--tint-a);border:1px solid var(--steel);color:var(--slate);
          padding:6px 13px;border-radius:16px;font-size:12px;cursor:pointer;font-family:inherit;}
        .chip.on{border-color:var(--brass);color:var(--brass);background:var(--tint-b);}
        .ledger{background:var(--surface);box-shadow:var(--shadow);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
          border:1px solid var(--steel);border-radius:11px;overflow:hidden;color:var(--ivory);}
        .lrow{display:flex;align-items:center;gap:13px;padding:13px 18px;border-bottom:1px solid var(--row-line);}
        .lrow:last-child{border-bottom:none;}
        .tick{width:21px;height:21px;border-radius:5px;border:1.5px solid var(--brass-lo);cursor:pointer;
          display:flex;align-items:center;justify-content:center;font-size:13px;color:var(--brass-lo);flex-shrink:0;
          background:transparent;padding:0;font-family:inherit;}
        .tick.on{background:var(--brass-lo);color:var(--on-accent);}
        .tick:focus-visible{outline:2px solid var(--brass);outline-offset:2px;}
        .lbody{flex:1;min-width:0;}
        .llabel{font-size:14px;line-height:1.3;color:var(--ivory);}
        .llabel.done{text-decoration:line-through;opacity:.4;}
        .lmeta{display:flex;gap:8px;margin-top:4px;align-items:center;flex-wrap:wrap;}
        .badge{font-size:10px;padding:2px 8px;border-radius:10px;letter-spacing:.03em;font-family:'IBM Plex Mono',monospace;}
        .proj{font-size:10px;color:var(--slate);letter-spacing:.04em;}
        .duetag{font-size:10px;font-family:'IBM Plex Mono',monospace;color:var(--slate);}
        .duetag.over{color:var(--crimson);}
        .laction{background:none;border:none;cursor:pointer;font-size:12px;color:var(--slate);padding:3px 6px;font-family:inherit;}
        .laction:hover{color:var(--brass);}
        .laction.del:hover{color:var(--crimson);}
        .composer{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap;}
        .inp{background:var(--surface-2);border:1px solid var(--steel);color:var(--ivory);
          padding:10px 13px;border-radius:8px;font-size:13px;font-family:inherit;}
        .inp::placeholder{color:var(--slate);}
        .inp:focus{outline:none;border-color:var(--brass);}
        .inp:focus-visible{outline:2px solid var(--brass);outline-offset:1px;}
        select.inp{cursor:pointer;}
        select.inp option{background:var(--opt-bg);color:var(--ivory);}
        .t-nuit input[type="date"].inp,.t-nuit input[type="time"].inp,
        .t-noir input[type="date"].inp,.t-noir input[type="time"].inp{color-scheme:dark;}
        .t-ciel input[type="date"].inp,.t-ciel input[type="time"].inp{color-scheme:light;}
        .addbtn{background:var(--brass);border:none;color:var(--on-accent);padding:0 20px;border-radius:8px;
          font-weight:600;cursor:pointer;font-family:inherit;min-height:38px;}
        .addbtn:active{background:var(--brass-lo);}

        /* habits */
        .habits-wrap{max-width:780px;}
        .hhead{display:flex;align-items:center;gap:16px;margin-bottom:14px;flex-wrap:wrap;}
        .hprog{flex:1;min-width:140px;height:6px;border-radius:3px;background:var(--tint-b);overflow:hidden;}
        .hprog i{display:block;height:100%;background:var(--jade);border-radius:3px;transition:width .25s;}
        .hrow{border-bottom:1px solid var(--row-line);}
        .hrow:last-child{border-bottom:none;}
        .hmain{display:flex;align-items:center;gap:12px;padding:8px 16px;min-height:46px;}
        .hcheck{width:26px;height:26px;border-radius:50%;border:1.5px solid var(--brass-lo);background:transparent;
          color:var(--on-accent);cursor:pointer;display:flex;align-items:center;justify-content:center;
          font-size:14px;flex-shrink:0;padding:0;font-family:inherit;}
        .hcheck:hover{background:var(--tint-b);}
        .hcheck.on{background:var(--jade);border-color:var(--jade);}
        .hcheck:focus-visible{outline:2px solid var(--brass);outline-offset:2px;}
        .hname{flex:1;min-width:0;text-align:left;background:none;border:none;color:var(--ivory);font-size:14px;
          font-family:inherit;cursor:pointer;padding:4px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .hrow.done .hname{color:var(--slate);}
        .hstreak{font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--brass);background:var(--tint-a);
          border-radius:10px;padding:2px 8px;flex-shrink:0;}
        .hdots{display:flex;gap:3px;flex-shrink:0;}
        .hdots i{width:8px;height:8px;border-radius:50%;background:var(--tint-c);}
        .hdots i.f{background:var(--jade);}
        .hdetail{padding:2px 16px 14px 54px;}
        .hheat{display:grid;grid-template-columns:repeat(21,10px);gap:2px;margin-top:8px;}
        .hheat i{width:10px;height:10px;border-radius:2px;background:var(--heat0);}
        .hheat i.f{background:var(--heat3);}
        .hfold{display:flex;align-items:center;gap:8px;width:100%;padding:11px 16px;border:none;border-top:1px solid var(--row-line);
          background:var(--tint-a);color:var(--slate);font-size:12px;cursor:pointer;font-family:inherit;text-align:left;}
        .hfold:hover{color:var(--ivory);}
        .harch{margin-top:18px;}
        .hgrid-wrap{overflow-x:auto;}
        .hgrid{min-width:430px;border:1px solid var(--steel);border-radius:11px;background:var(--surface);
          box-shadow:var(--shadow);padding:6px 14px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);}
        .hgrid-row{display:grid;grid-template-columns:minmax(120px,1fr) repeat(7,34px) 46px;align-items:center;gap:6px;
          padding:5px 0;border-bottom:1px solid var(--row-line);}
        .hgrid-row:last-child{border-bottom:none;}
        .hgrid-head{font-family:'IBM Plex Mono',monospace;font-size:10px;color:var(--slate);text-align:center;text-transform:uppercase;}
        .hgrid-head span{display:flex;flex-direction:column;align-items:center;line-height:1.25;}
        .hgrid-head b{font-size:13px;color:var(--ivory);font-weight:500;}
        .hgrid-head .today b{color:var(--brass);}
        .hgrid-name{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .hcell{width:28px;height:28px;margin:0 auto;border-radius:7px;border:1.5px solid var(--steel);
          background:transparent;cursor:pointer;padding:0;}
        .hcell:hover{background:var(--tint-b);}
        .hcell.on{background:var(--jade);border-color:var(--jade);}
        .hcell.today{border-color:var(--brass-lo);}
        .hcell.on.today{border-color:var(--jade);}
        .hcell:focus-visible{outline:2px solid var(--brass);outline-offset:2px;}
        .hgrid-streak{text-align:center;font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--brass);}
        .heatwrap{overflow-x:auto;padding-bottom:6px;}
        .heatmonths{display:flex;gap:2px;margin-bottom:5px;}
        .heatmonth{width:9px;flex-shrink:0;font-size:8px;color:var(--slate);white-space:nowrap;overflow:visible;}
        .heatgrid{display:flex;gap:2px;width:fit-content;}
        .heatcol{display:flex;flex-direction:column;gap:2px;}
        .heatcell{width:9px;height:9px;border-radius:2px;flex-shrink:0;}

        /* reserve */
        .reserve-wrap{max-width:820px;}
        .sleep-q{font-size:16px;color:var(--ivory);margin-bottom:4px;}
        .sleep-q b{font-family:'IBM Plex Mono',monospace;color:var(--brass);font-weight:500;}
        .sleep-actions{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:12px;}
        .tlabel{display:flex;flex-direction:column;gap:4px;font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--slate);}
        .addbtn:disabled{opacity:.45;cursor:default;}
        .swin{display:grid;grid-template-columns:30px 1fr;gap:8px;}
        .swin-axis{position:relative;}
        .swin-axis span{position:absolute;right:0;transform:translateY(-50%);font-family:'IBM Plex Mono',monospace;font-size:9px;color:var(--slate);}
        .swin-main{position:relative;}
        .swin-bg{position:absolute;left:0;right:0;top:0;}
        .swin-grid{position:absolute;left:0;right:0;height:0;border-top:1px solid var(--row-line);}
        .swin-band{position:absolute;left:0;right:0;background:var(--tint-b);border-top:1px dashed var(--steel-strong);border-bottom:1px dashed var(--steel-strong);}
        .swin-cols{position:relative;display:grid;grid-template-columns:repeat(7,1fr);gap:6px;}
        .swin-col{background:none;border:none;padding:0;cursor:pointer;font-family:inherit;color:inherit;border-radius:8px;}
        .swin-col:focus-visible{outline:2px solid var(--brass);outline-offset:2px;}
        .swin-col:hover .swin-cell{background:var(--tint-a);border-radius:8px;}
        .swin-col.sel .swin-cell{background:var(--tint-a);outline:1px solid var(--steel-strong);border-radius:8px;}
        .swin-cell{position:relative;}
        .swin-bar{position:absolute;left:22%;right:22%;border-radius:7px;}
        .swin-bar.ok{background:var(--jade);}
        .swin-bar.off{background:#e8a93a;}
        .swin-bar.legacy{background:var(--slate);opacity:.4;}
        .swin-bar.empty{border:1.5px dashed var(--steel-strong);display:flex;align-items:center;justify-content:center;color:var(--slate);font-size:18px;}
        .swin-lbl{display:flex;flex-direction:column;align-items:center;gap:1px;padding-top:6px;line-height:1.25;}
        .swin-lbl span{font-family:'IBM Plex Mono',monospace;font-size:9px;text-transform:uppercase;color:var(--slate);letter-spacing:.1em;}
        .swin-lbl b{font-family:'IBM Plex Mono',monospace;font-size:13px;color:var(--ivory);font-weight:500;}
        .swin-lbl em{font-style:normal;font-family:'IBM Plex Mono',monospace;font-size:10px;color:var(--slate);}

        /* insights */
        .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:14px;margin-bottom:26px;}
        .card{background:var(--surface);box-shadow:var(--shadow);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
          border:1px solid var(--steel);border-radius:11px;padding:16px;}
        .card .cn{font-family:'IBM Plex Mono',monospace;font-size:26px;color:var(--brass);}
        .card .cl{font-size:11px;color:var(--slate);letter-spacing:.05em;margin-top:3px;}
        .panel{background:var(--surface);box-shadow:var(--shadow);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
          border:1px solid var(--steel);border-radius:11px;padding:20px;margin-bottom:18px;}
        .panel h3{font-family:'Fraunces',serif;font-weight:500;font-size:15px;margin:0 0 14px;color:var(--ivory);}
        .barchart{display:flex;align-items:flex-end;gap:12px;height:120px;}
        .bc{flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;height:100%;justify-content:flex-end;}
        .bcbar{width:100%;max-width:34px;background:var(--brass);border-radius:4px 4px 0 0;min-height:2px;}
        .bcl{font-size:9px;color:var(--slate);}
        .bcv{font-size:9px;color:var(--slate);font-family:'IBM Plex Mono',monospace;}
        .prow{display:flex;align-items:center;gap:12px;margin-bottom:9px;}
        .plbl{width:76px;font-size:12px;color:var(--ivory);flex-shrink:0;}
        .ptrack{flex:1;height:9px;background:var(--tint-b);border-radius:5px;overflow:hidden;}
        .pfill{height:100%;background:var(--brass);border-radius:5px;}
        .pval{width:56px;text-align:right;font-size:11px;color:var(--slate);font-family:'IBM Plex Mono',monospace;flex-shrink:0;}

        /* regulator */
        .setrow{display:flex;align-items:center;justify-content:space-between;padding:14px 0;border-bottom:1px solid var(--steel);gap:12px;flex-wrap:wrap;}
        .setrow:last-child{border-bottom:none;}
        .setlbl{font-size:14px;color:var(--ivory);}
        .setsub{font-size:11px;color:var(--slate);margin-top:2px;}
        .stepper{display:flex;align-items:center;gap:10px;}
        .stepbtn{width:30px;height:30px;border-radius:7px;border:1px solid var(--steel);
          background:var(--tint-a);color:var(--ivory);cursor:pointer;font-size:16px;font-family:inherit;}
        .stepbtn:hover{border-color:var(--brass);background:var(--tint-b);}
        .stepval{font-family:'IBM Plex Mono',monospace;font-size:16px;width:34px;text-align:center;color:var(--brass);}
        .toggle{width:46px;height:26px;border-radius:13px;background:var(--tint-c);position:relative;cursor:pointer;border:none;}
        .toggle.on{background:var(--brass);}
        .toggle::after{content:'';position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;
          background:var(--ivory);transition:.2s;}
        .toggle.on::after{left:23px;}
        .t-noir .toggle.on::after{background:var(--on-accent);}
        .notes{width:100%;min-height:110px;background:var(--surface-2);border:1px solid var(--steel);
          color:var(--ivory);border-radius:10px;padding:14px;font-family:inherit;font-size:13px;resize:vertical;line-height:1.6;}
        .notes::placeholder{color:var(--slate);}
        .notes:focus{outline:none;border-color:var(--brass);}
        .danger{background:transparent;border:1px solid var(--crimson);color:var(--crimson);
          padding:9px 18px;border-radius:8px;cursor:pointer;font-size:13px;font-family:inherit;margin-top:8px;margin-right:10px;}
        .danger:hover{background:rgba(255,107,107,.12);}
        .quiet{background:transparent;border:1px solid var(--steel);color:var(--slate);
          padding:9px 18px;border-radius:8px;cursor:pointer;font-size:13px;font-family:inherit;margin-top:8px;}
        .quiet:hover{border-color:var(--brass);color:var(--brass);}
        .empty{padding:30px;text-align:center;color:var(--slate);font-size:13px;}
        .authmsg{font-size:12px;color:var(--slate);margin-top:10px;}

        /* programme */
        .phase-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;}
        .phase-chip{font-size:9px;font-family:'IBM Plex Mono',monospace;letter-spacing:.14em;
          padding:3px 9px;border-radius:10px;border:1px solid var(--steel);color:var(--slate);}
        .phase-chip.current{border-color:var(--brass);color:var(--brass);background:var(--tint-b);}
        .phase-chip.done{border-color:var(--jade);color:var(--jade);}
        .week{border-left:2px solid var(--steel);padding-left:14px;margin-top:18px;}
        .week.now{border-left-color:var(--brass);}
        .week-title{font-size:13px;font-weight:600;color:var(--ivory);}

        /* timer helpers */
        .late-row{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:16px;}
        .forgot{margin-top:18px;text-align:center;}
        .forgot .laction b{color:var(--brass);font-weight:600;}
        .addtime{max-width:560px;margin:0 auto;text-align:left;background:var(--surface);box-shadow:var(--shadow);
          border:1px solid var(--steel);border-radius:11px;padding:14px 16px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);}

        /* anki */
        .anki-row{display:flex;align-items:center;gap:22px;}
        .anki-big{font-family:'IBM Plex Mono',monospace;font-size:38px;line-height:1;color:var(--brass);}
        .anki-help{margin-top:14px;}
        .anki-help summary{cursor:pointer;font-size:12px;color:var(--brass);}
        .anki-cfg{margin:10px 0;padding:10px 12px;border:1px solid var(--steel);border-radius:8px;background:var(--surface-2);
          font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--ivory);white-space:pre-wrap;word-break:break-all;user-select:all;}

        /* planning */
        .card-sub{font-size:10px;color:var(--slate);margin-top:3px;}
        .agenda-weekhead{display:flex;align-items:baseline;gap:12px;padding-bottom:10px;margin-bottom:2px;
          border-bottom:1px solid var(--steel);font-family:'IBM Plex Mono',monospace;font-size:11px;
          letter-spacing:.1em;text-transform:uppercase;color:var(--slate);}
        .agenda-weekhead .wk{margin-left:auto;font-size:10px;}
        .agenda-day{display:grid;grid-template-columns:62px minmax(0,1fr);gap:16px;padding:13px 0;
          border-bottom:1px solid var(--row-line);}
        .agenda-day:last-child{border-bottom:none;padding-bottom:2px;}
        .agenda-date{display:flex;flex-direction:column;align-items:center;justify-content:center;
          line-height:1.15;padding:7px 0;border-radius:10px;background:var(--tint-a);align-self:start;}
        .agenda-wd{font-family:'IBM Plex Mono',monospace;font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--slate);}
        .agenda-dn{font-family:'IBM Plex Mono',monospace;font-size:24px;color:var(--ivory);}
        .agenda-mo{font-size:10px;color:var(--slate);}
        .agenda-day.today .agenda-date{background:var(--brass);}
        .agenda-day.today .agenda-wd,.agenda-day.today .agenda-dn,.agenda-day.today .agenda-mo{color:var(--on-accent);}
        .agenda-evs{display:flex;flex-direction:column;gap:12px;justify-content:center;}
        .agenda-ev{display:flex;align-items:center;gap:12px;}
        .agenda-ev .llabel{font-size:14px;}
        .agenda-ev.past,.agenda-day.past .agenda-date{opacity:.5;}

        /* today */
        .today-grid{display:grid;grid-template-columns:minmax(340px,1.15fr) minmax(0,1fr);gap:32px;align-items:start;}
        .today-side .panel{margin-bottom:14px;}
        .drow{display:flex;align-items:center;gap:11px;padding:8px 0;border-bottom:1px solid var(--row-line);}
        .drow:last-child{border-bottom:none;}

        /* shared bits */
        .proj{display:inline-flex;align-items:center;gap:5px;}
        .pdot{width:8px;height:8px;border-radius:50%;display:inline-block;flex-shrink:0;}
        .esttag{font-size:10px;font-family:'IBM Plex Mono',monospace;color:var(--slate);}
        .swatch{width:22px;height:22px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0;}
        .swatch.on{border-color:var(--ivory);}
        .kbd{font-family:'IBM Plex Mono',monospace;font-size:11px;border:1px solid var(--steel);
          border-radius:4px;padding:1px 7px;color:var(--ivory);background:var(--tint-a);}
        .toast{position:fixed;bottom:26px;left:50%;transform:translateX(-50%);z-index:60;
          background:var(--toast-bg);border:1px solid var(--steel);color:var(--ivory);
          padding:12px 18px;border-radius:11px;display:flex;gap:16px;align-items:center;font-size:13px;
          backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:0 10px 34px rgba(0,0,0,0.45);}
        .toast button{background:none;border:none;color:var(--brass);cursor:pointer;
          font-weight:600;font-size:13px;font-family:inherit;padding:0;}
        input[type="number"].inp::-webkit-inner-spin-button{opacity:1;}

        /* ---------- calendar (Planning) ---------- */
        .cal-bar{display:flex;align-items:center;gap:10px 16px;flex-wrap:wrap;margin-bottom:14px;}
        .cal-bar .toolbar{margin:0;}
        .cal-navg{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
        .cal-arrow{background:transparent;border:1px solid var(--steel);color:var(--ivory);width:30px;height:30px;
          border-radius:50%;cursor:pointer;font-size:17px;line-height:1;font-family:inherit;padding:0;}
        .cal-arrow:hover{border-color:var(--brass);color:var(--brass);}
        .cal-title{font-family:'Fraunces',serif;font-size:16px;color:var(--ivory);margin:0 4px 0 6px;}
        .cal-bar .addbtn{margin-left:auto;min-height:32px;padding:0 16px;font-size:12px;}
        .cal-scroll{overflow-x:auto;background:var(--surface);box-shadow:var(--shadow);
          backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border:1px solid var(--steel);border-radius:11px;}
        .cal{min-width:700px;}
        .cal.wide{min-width:340px;}
        .cal-row{display:grid;grid-template-columns:44px repeat(var(--cols),minmax(0,1fr));}
        .cal-sticky{border-bottom:1px solid var(--steel);}
        .cal-gut{font-size:9.5px;color:var(--slate);font-family:'IBM Plex Mono',monospace;text-align:right;padding-right:7px;}
        .cal-dh{padding:8px 4px 4px;border-left:1px solid var(--row-line);display:flex;flex-direction:column;align-items:center;gap:1px;}
        .cal-dh-wd{font-family:'IBM Plex Mono',monospace;font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--slate);}
        .cal-dh-dn{font-family:'IBM Plex Mono',monospace;font-size:17px;color:var(--ivory);width:30px;height:30px;line-height:30px;
          text-align:center;border-radius:50%;}
        .cal-dh.today .cal-dh-dn{background:var(--brass);color:var(--on-accent);}
        .cal-dh.past{opacity:.55;}
        .cal-dh-load{font-size:9.5px;font-family:'IBM Plex Mono',monospace;color:var(--brass);min-height:12px;}
        .cal-allday{border-top:1px solid var(--row-line);}
        .cal-allday .cal-gut{padding-top:8px;}
        .cal-ad{border-left:1px solid var(--row-line);padding:4px 3px;display:flex;flex-direction:column;gap:3px;min-height:28px;min-width:0;}
        .cal-pill{display:block;font-size:10.5px;padding:3px 6px;border-radius:5px;border:none;text-align:left;font-family:inherit;
          white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--ivory);max-width:100%;
          background:color-mix(in srgb,var(--c) 26%,transparent);border-left:3px solid var(--c);}
        .cal-pill.ds{font-weight:600;}
        .cal-pill.due{cursor:pointer;background:transparent;border:1px dashed color-mix(in srgb,var(--c) 70%,transparent);color:var(--slate);}
        .cal-pill.due:hover{color:var(--ivory);}
        .cal-hl{transform:translateY(-6px);}
        .cal-hl:first-child{transform:none;padding-top:2px;}
        .cal-col{position:relative;border-left:1px solid var(--row-line);cursor:cell;
          background-image:linear-gradient(to bottom,var(--row-line) 1px,transparent 1px);background-size:100% ${HOUR_PX}px;}
        .cal-col.today{background-color:color-mix(in srgb,var(--brass) 5%,transparent);}
        .cal-ev{position:absolute;border-radius:6px;padding:3px 6px 3px 7px;font-size:11px;line-height:1.25;overflow:hidden;
          display:flex;flex-direction:column;gap:1px;color:var(--ivory);cursor:pointer;z-index:1;
          background:color-mix(in srgb,var(--c) 26%,var(--opt-bg));border-left:3px solid var(--c);}
        .cal-ev b{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:16px;}
        .cal-ev span{font-size:9.5px;color:var(--slate);font-family:'IBM Plex Mono',monospace;white-space:nowrap;}
        .cal-ev.colle{cursor:default;z-index:2;
          background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--c) 34%,var(--opt-bg)) 0 6px,color-mix(in srgb,var(--c) 20%,var(--opt-bg)) 6px 12px);}
        .cal-ev.colle b{padding-right:0;font-weight:600;}
        .cal-ev.past{opacity:.5;}
        .cal-ev.blk:hover{filter:brightness(1.15);}
        .cal-ev.blk:focus-visible{outline:2px solid var(--brass);outline-offset:1px;}
        .cal-ev.done{opacity:.55;}
        .cal-ev.done b{text-decoration:line-through;}
        .cal-tick{position:absolute;top:4px;right:4px;width:13px;height:13px;border-radius:3px;border:1.3px solid var(--c);
          background:transparent;color:var(--on-accent);font-size:9px;padding:0;cursor:pointer;line-height:1;
          display:flex;align-items:center;justify-content:center;font-family:inherit;}
        .cal-ev.done .cal-tick{background:var(--c);}
        .cal-now{position:absolute;left:0;right:0;height:2px;background:var(--crimson);z-index:4;pointer-events:none;}
        .cal-now::before{content:"";position:absolute;left:-4px;top:-3px;width:8px;height:8px;border-radius:50%;background:var(--crimson);}
        .cal-hint{font-size:11px;color:var(--slate);margin:8px 2px 0;}
        .we-grid{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(270px,1fr);gap:18px;align-items:start;}
        .we-load{display:flex;gap:12px;margin-bottom:12px;}
        .we-load .card{flex:1;}
        .we-side .panel{margin-bottom:14px;}
        .we-side .panel h3 .esttag{font-family:'IBM Plex Mono',monospace;}
        .mgrid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px;}
        .mhead{font-size:10px;font-family:'IBM Plex Mono',monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--slate);
          text-align:center;padding:2px 0 4px;}
        .mcell{background:var(--surface);border:1px solid var(--steel);border-radius:8px;min-height:98px;padding:6px;text-align:left;
          cursor:pointer;display:flex;flex-direction:column;gap:3px;font-family:inherit;color:var(--ivory);min-width:0;
          backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);}
        .mcell:hover{border-color:var(--brass);}
        .mcell.we{background:var(--surface-2);}
        .mcell.out{opacity:.35;}
        .mcell.past{opacity:.6;}
        .mcell.out.past{opacity:.3;}
        .mday{font-family:'IBM Plex Mono',monospace;font-size:12px;width:22px;height:22px;line-height:22px;text-align:center;border-radius:50%;flex-shrink:0;}
        .mcell.today .mday{background:var(--brass);color:var(--on-accent);}
        .mcell .cal-pill{font-size:10px;padding:2px 5px;}
        .mmore{font-size:9.5px;color:var(--brass);font-family:'IBM Plex Mono',monospace;margin-top:auto;}
        .qlink{display:flex;align-items:center;gap:12px;padding:13px 16px;margin-bottom:14px;border-radius:11px;
          background:var(--surface);border:1px solid var(--steel);color:var(--ivory);text-decoration:none;
          box-shadow:var(--shadow);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);}
        .qlink:hover{border-color:var(--brass);}
        .qlink:focus-visible{outline:2px solid var(--brass);outline-offset:2px;}
        .qlink-ic{width:34px;height:34px;border-radius:8px;display:flex;align-items:center;justify-content:center;
          background:var(--tint-b);color:var(--brass);flex-shrink:0;}
        .qlink-t{font-size:14px;font-weight:500;display:block;}
        .qlink-go{color:var(--slate);font-size:15px;}
        .theme-pick{display:flex;gap:7px;flex-wrap:wrap;}
        .theme-sw{width:12px;height:12px;border-radius:50%;display:inline-block;margin-right:7px;vertical-align:-1px;
          border:1px solid rgba(128,128,128,.5);}
        .plantag{font-size:10px;font-family:'IBM Plex Mono',monospace;color:var(--brass);background:none;border:none;padding:0;cursor:pointer;}
        .plantag:hover{text-decoration:underline;}
        .modal-bg{position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;}
        .modal{background:var(--toast-bg);border:1px solid var(--steel-strong);border-radius:14px;padding:20px;width:100%;max-width:440px;
          display:flex;flex-direction:column;gap:10px;box-shadow:0 18px 50px rgba(0,0,0,.5);color:var(--ivory);
          backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);max-height:calc(100dvh - 32px);overflow:auto;}
        .modal h3{font-family:'Fraunces',serif;font-weight:500;font-size:17px;margin:0 0 2px;}
        .modal-row{display:flex;gap:8px;}
        .modal-row .inp{flex:1;min-width:0;}
        .modal .toolbar{margin:0;}
        .modal-warn{font-size:11px;color:var(--crimson);}
        .modal-actions{display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap;}
        .modal .addbtn:disabled{opacity:.45;cursor:default;}

        /* ---------- mobile ---------- */
        @media (max-width: 700px){
          .we-grid{grid-template-columns:1fr;}
          .cal-bar .addbtn{margin-left:0;}
          .mgrid{gap:3px;}
          .mcell{min-height:58px;padding:4px;gap:2px;}
          .mcell .cal-pill{font-size:0;height:5px;padding:0;border-left:none;background:var(--c);}
          .mmore{font-size:0;}
          .mmore::before{content:"▦";font-size:10px;}
          .root{flex-direction:column;}
          .nav{position:fixed;bottom:0;left:0;right:0;width:100%;height:auto;flex-direction:row;
            justify-content:space-around;padding:6px 4px calc(6px + env(safe-area-inset-bottom));
            border-right:none;border-top:1px solid var(--steel);z-index:20;gap:0;}
          .logo{display:none;}
          .syncdot{display:none;}
          .navbtn{width:auto;flex:1;min-width:0;padding:7px 0;font-size:9.5px;letter-spacing:0;gap:3px;}
          .navbtn .ic{font-size:17px;}
          .agenda-day{grid-template-columns:52px minmax(0,1fr);gap:12px;}
          .main{padding:22px 16px 100px;max-height:none;}
          .h1{font-size:23px;}
          .stat{min-width:96px;padding:12px 14px;}
          .today-grid{grid-template-columns:1fr;gap:22px;}
          .toast{bottom:calc(76px + env(safe-area-inset-bottom));width:calc(100% - 32px);max-width:420px;}
        }
      `}</style>

      <nav className="nav" aria-label="Main navigation">
        <div className="logo">CAL</div>
        {NAV.map((n) => (
          <button key={n.id} className={`navbtn ${tab === n.id ? "on" : ""}`} onClick={() => setTab(n.id)} aria-current={tab === n.id ? "page" : undefined}>
            <span className="ic" aria-hidden="true">{n.icon}</span>{n.label}
          </button>
        ))}
        <div className="syncdot" style={{ background: SYNC.color }} title={SYNC.label} role="status" aria-label={SYNC.label} />
      </nav>

      <div className="main">
        {/* TODAY */}
        {tab === "today" && (
          <>
            <h1 className="h1">Today</h1>
            <p className="sub">{new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })} — {S.work} on, {S.break} to rest.</p>
            <div className="today-grid">
              <div>
                <Dial mode={timer.mode} secondsLeft={secondsLeft} total={total} running={timer.running}
                  cycle={timer.cycle} cycles={S.cycles}
                  taskLabel={pinned?.label || null}
                  onToggle={toggleTimer} onReset={resetTimer} onSkip={skip} />
                {timer.mode === "work" && !timer.running && timer.remaining == null && (
                  <div className="late-row" role="group" aria-label="Already working? Start the timer backdated">
                    <span className="setsub">Already working?</span>
                    {[5, 10, 15, 30, 45].filter((m) => m * 60 < total).map((m) => (
                      <button key={m} className="chip" onClick={() => startBackdated(m)}>{m} min ago</button>
                    ))}
                  </div>
                )}
                <div className="focus-task">
                  {pinned
                    ? <>Winding on <b>{pinned.label}</b> · <button className="laction" onClick={() => setActiveTask(null)}>clear</button></>
                    : <>Nothing pinned — press focus on one of today's blocks to count its time toward its project.</>}
                </div>
                <div className="stat-row">
                  <div className="stat"><div className="num">{stats.todayMins}</div><div className="lbl">MIN TODAY</div></div>
                  <div className="stat"><div className="num">{stats.sessionsToday}</div><div className="lbl">SESSIONS TODAY</div></div>
                  <div className="stat"><div className="num">{Math.round(data.focusMinutesTotal / 60)}h</div><div className="lbl">ALL-TIME</div></div>
                </div>
                <div className="forgot">
                  {!addOpen ? (
                    <button className="laction" onClick={() => { setAddOpen(true); setAddBlockId(pinned ? pinned.id : ""); }}>
                      Worked without the timer? <b>＋ Add time</b>
                    </button>
                  ) : (
                    <div className="addtime">
                      <div className="setsub" style={{ marginBottom: 8 }}>How long did you work?</div>
                      <div className="toolbar" role="group" aria-label="Quick durations" style={{ marginBottom: 10 }}>
                        {[15, 25, 45, 60, 90].map((m) => (
                          <button key={m} className={`chip ${addMin === String(m) ? "on" : ""}`} onClick={() => setAddMin(String(m))}
                            aria-pressed={addMin === String(m)}>{m} min</button>
                        ))}
                      </div>
                      <div className="composer" style={{ marginTop: 0 }}>
                        <input className="inp" type="number" min="1" max="600" style={{ width: 100 }} placeholder="minutes" aria-label="Minutes worked"
                          value={addMin} onChange={(e) => setAddMin(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addTime()} />
                        <select className="inp" style={{ maxWidth: 210 }} value={addBlockId} onChange={(e) => setAddBlockId(e.target.value)} aria-label="Calendar block">
                          <option value="">No block</option>
                          {blocksOn(addDate || t).sort((a, b) => a.start.localeCompare(b.start))
                            .map((b) => <option key={b.id} value={b.id}>{b.start} · {b.label}</option>)}
                        </select>
                        <input type="date" className="inp" max={t} value={addDate || t} onChange={(e) => setAddDate(e.target.value)} aria-label="Day worked" />
                        <button className="addbtn" disabled={!(parseInt(addMin, 10) >= 1)} onClick={addTime}>Add</button>
                        <button className="laction" onClick={() => setAddOpen(false)}>cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
              <div className="today-side">
                <a className="qlink" href={DRIVE_URL} target="_blank" rel="noreferrer">
                  <span className="qlink-ic" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M8.3 3h7.4l6.3 11-3.7 6.4L12 9.4zm-1.2 2.1 3.7 6.4L4.4 22 .7 15.6zM9.8 15.6h12.5L18.6 22H6.1z" /></svg>
                  </span>
                  <span className="lbody">
                    <span className="qlink-t">Google Drive</span>
                    <span className="setsub" style={{ display: "block" }}>Handouts, DS and summary sheets</span>
                  </span>
                  <span className="qlink-go" aria-hidden="true">↗</span>
                </a>
                {sleepMode !== "done" && renderSleepPanel()}
                <div className="panel" style={{ borderColor: "var(--steel-strong)" }}>
                  <h3>Programme · {currentWeek ? currentWeek.title : currentPhase.title.split("—")[0].trim()}</h3>
                  {nextProgramItem ? (
                    <div className="drow">
                      <button className="tick" onClick={() => toggleProgramItem(nextProgramItem.id)}
                        role="checkbox" aria-checked={false} aria-label={`Mark "${nextProgramItem.label}"`} />
                      <div className="llabel" style={{ fontSize: 13, flex: 1 }}>{nextProgramItem.label}</div>
                      <button className="laction" onClick={() => setTab("program")}>see all</button>
                    </div>
                  ) : (
                    <div className="setsub">Phase complete ✦ — <button className="laction" style={{ padding: 0 }} onClick={() => setTab("program")}>see what's next</button></div>
                  )}
                </div>
                <div className="panel">
                  <h3>Planned today</h3>
                  {todayBlocks.length === 0 && <div className="setsub">Nothing planned for today.</div>}
                  {todayBlocks.map((b) => (
                    <div className="drow" key={b.id}>
                      <button className={`tick ${b.done ? "on" : ""}`} onClick={() => toggleBlock(b.id)}
                        role="checkbox" aria-checked={b.done} aria-label={`Mark "${blockLabel(b)}"`}>{b.done ? "✓" : ""}</button>
                      <span className="esttag" style={{ width: 40, flexShrink: 0 }}>{b.start}</span>
                      <div className={`llabel ${b.done ? "done" : ""}`} style={{ fontSize: 13, flex: 1 }}>{blockLabel(b)}</div>
                      {!b.done && (activeTask === b.id
                        ? <span className="esttag" style={{ color: "var(--brass)" }}>pinned</span>
                        : <button className="laction" onClick={() => setActiveTask(b.id)}>focus</button>)}
                    </div>
                  ))}
                  <button className="laction" style={{ padding: "8px 0 0" }} onClick={() => { setCalAnchor(t); setCalViewSaved("week"); setTab("planning"); }}>plan my week →</button>
                </div>
                <div className="panel">
                  <h3>Coming up</h3>
                  {upcoming.length === 0 && <div className="setsub">Nothing left on the planner.</div>}
                  {upcoming.slice(0, 4).map((e) => (
                    <div className="drow" key={e.id}>
                      <span className="pdot" style={{ background: SUBJECTS[e.subj].color }} aria-hidden="true" />
                      <div className="lbody">
                        <div className="llabel" style={{ fontSize: 13 }}>{evTitle(e)}</div>
                        <div className="setsub" style={{ marginTop: 1 }}>
                          {relDayLabel(e.date, t)}{e.kind === "colle" ? ` · ${evMeta(e)}` : dayDiff(e.date, t) > 1 ? ` · in ${dayDiff(e.date, t)} days` : ""}
                        </div>
                      </div>
                    </div>
                  ))}
                  <button className="laction" style={{ padding: "8px 0 0" }} onClick={() => setTab("planning")}>full planner →</button>
                </div>
                {anki.cfg.on && (
                  <div className="panel">
                    <h3>Anki</h3>
                    {anki.state.status === "ok" && (
                      <div className="anki-row">
                        <div>
                          <div className="anki-big">{anki.state.due}</div>
                          <div className="setsub">to review</div>
                        </div>
                        <div className="setsub" style={{ lineHeight: 1.6 }}>
                          {anki.state.due === 0 && anki.state.done > 0
                            ? <b style={{ color: "var(--jade)" }}>Queue finished ✓</b>
                            : anki.state.due === 0 ? "Nothing to review right now" : "Cards due today"}
                          <br />{anki.state.done} reviewed today · {anki.state.streak}-day streak
                        </div>
                      </div>
                    )}
                    {anki.state.status === "loading" && <div className="setsub">Connecting to Anki…</div>}
                    {anki.state.status === "error" && (
                      <>
                        <div className="setsub" style={{ color: "var(--crimson)" }}>{anki.state.msg}</div>
                        <button className="laction" style={{ padding: "8px 0 0" }} onClick={anki.refresh}>retry</button>
                      </>
                    )}
                  </div>
                )}
                <div className="panel">
                  <h3>Habits{activeHabits.length > 0 && <span className="esttag" style={{ marginLeft: 10 }}>{habitsDone.length}/{activeHabits.length} today</span>}</h3>
                  {activeHabits.length === 0 && <div className="setsub">No habits yet — add them in the Habits tab.</div>}
                  {activeHabits.length > 0 && habitsTodo.length === 0 && <div className="setsub"><b style={{ color: "var(--jade)" }}>All done for today ✓</b></div>}
                  {habitsTodo.slice(0, 5).map((h) => (
                    <div className="drow" key={h.id}>
                      <button className="hcheck" onClick={() => toggleHabit(h.id)} role="checkbox" aria-checked={false}
                        aria-label={`Tick "${h.name}" for today`} />
                      <div className="lbody"><span style={{ fontSize: 13 }}>{h.name}</span></div>
                      {calcStreak(h.history) > 0 && <span className="hstreak">{calcStreak(h.history)} d</span>}
                    </div>
                  ))}
                  {habitsTodo.length > 5 && <div className="setsub" style={{ marginTop: 6 }}>+{habitsTodo.length - 5} more to do</div>}
                  {activeHabits.length > 0 && <button className="laction" style={{ padding: "8px 0 0" }} onClick={() => setTab("habits")}>all habits →</button>}
                </div>
                {sleepMode === "done" && renderSleepPanel()}
              </div>
            </div>
          </>
        )}

        {/* PLANNING */}
        {tab === "planning" && (
          <>
            <h1 className="h1">Planning</h1>
            <p className="sub">Sup MPSI 2 · Janson de Sailly · 2026/27 — group {COLLE_GROUP}. Semester 1 khôlles and the year's supervised tests (DS).</p>

            <div className="cards" style={{ maxWidth: 940 }}>
              <div className="card">
                <div className="cn" style={{ fontSize: 20, lineHeight: 1.25, paddingTop: 3 }}>{nextColle ? relDayLabel(nextColle.date, t) : "—"}</div>
                <div className="cl">NEXT KHÔLLE</div>
                {nextColle && <div className="card-sub">{SUBJECTS[nextColle.subj].label} · {nextColle.time}</div>}
              </div>
              <div className="card">
                <div className="cn" style={{ fontSize: 20, lineHeight: 1.25, paddingTop: 3 }}>{nextDS ? relDayLabel(nextDS.date, t) : "—"}</div>
                <div className="cl">NEXT DS</div>
                {nextDS && <div className="card-sub">{nextDS.label}</div>}
              </div>
              <div className="card">
                <div className="cn">{collesDone}<span style={{ fontSize: 15, color: "var(--slate)" }}> / {totalColles}</span></div>
                <div className="cl">KHÔLLES DONE</div>
                <div className="card-sub">semester 1</div>
              </div>
              <div className="card">
                <div className="cn">{dsDone}<span style={{ fontSize: 15, color: "var(--slate)" }}> / {totalDS}</span></div>
                <div className="cl">DS TAKEN</div>
                <div className="card-sub">this year</div>
              </div>
            </div>

            <div className="cal-bar">
              <div className="toolbar" role="group" aria-label="Planner view">
                {[["week", "Week"], ["weekend", "Weekend"], ["month", "Month"], ["list", "List"]].map(([k, lbl]) => (
                  <button key={k} className={`chip ${calView === k ? "on" : ""}`} onClick={() => setCalViewSaved(k)} aria-pressed={calView === k}>{lbl}</button>
                ))}
              </div>
              {calView !== "list" && (
                <div className="cal-navg">
                  <button className="cal-arrow" onClick={() => shiftCal(-1)} aria-label="Previous period">‹</button>
                  <button className="chip" onClick={() => setCalAnchor(t)}>Today</button>
                  <button className="cal-arrow" onClick={() => shiftCal(1)} aria-label="Next period">›</button>
                  <span className="cal-title">{calTitle}</span>
                  {calView !== "month" && calWkNo > 0 && <span className="esttag">colloscope week {calWkNo}</span>}
                </div>
              )}
              {(calView === "week" || calView === "weekend") && <button className="addbtn" onClick={addBlockHere}>+ Block</button>}
            </div>

            {calView === "week" && (
              <>
                {renderCalGrid(calWeek, false)}
                <p className="cal-hint">Click a slot to add a block · drag a block to move it · tick it once done. Khôlles (striped) and DS come from the colloscope.</p>
                {renderOldTasks(calWeek.includes(t) ? t : calWeek[0])}
              </>
            )}

            {calView === "weekend" && (
              <div className="we-grid">
                <div>
                  <div className="we-load">
                    {[wkSat, wkSun].map((ds) => (
                      <div className="card" key={ds}>
                        <div className="cn" style={{ fontSize: 20 }}>{plannedMin(ds) === 0 ? "—" : fmtLen(plannedMin(ds))}</div>
                        <div className="cl">{enDay(ds).wd.toUpperCase()} {enDay(ds).day} · PLANNED</div>
                        <div className="card-sub">≈ {fmtLen(freeMin(ds))} still free (09:00–22:00)</div>
                      </div>
                    ))}
                  </div>
                  {renderCalGrid([wkSat, wkSun], true)}
                  <p className="cal-hint">Drag an idea into the grid, or click "place": it goes into the first free slot.</p>
                </div>
                <div className="we-side">
                  <div className="panel">
                    <h3>On the horizon</h3>
                    {weHorizon.length === 0 && <div className="setsub">No khôlle or DS before the end of next week.</div>}
                    {weHorizon.map((e) => (
                      <div className="drow" key={e.id}>
                        <span className="pdot" style={{ background: SUBJECTS[e.subj].color }} aria-hidden="true" />
                        <div className="lbody">
                          <div className="llabel" style={{ fontSize: 13 }}>{evTitle(e)}</div>
                          <div className="setsub">{relDayLabel(e.date, t)}{e.kind === "colle" ? ` · ${e.time} · ${e.who}` : ""}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="panel">
                    <h3>Ideas for this weekend</h3>
                    {weSuggestions.map((sg) => {
                      const placed = weBlocks.some((b) => b.label === sg.label);
                      return (
                        <div className="drow" key={sg.key} draggable={!placed} style={{ cursor: placed ? "default" : "grab" }}
                          onDragStart={(e) => { dragRef.current = { suggestion: sg, grab: 0 }; e.dataTransfer.setData("text/plain", sg.label); }}>
                          <span className="pdot" style={{ background: sg.color }} aria-hidden="true" />
                          <div className="lbody">
                            <div className={`llabel ${placed ? "done" : ""}`} style={{ fontSize: 13 }}>{sg.label}</div>
                            <div className="setsub">{fmtLen(sg.dur)} · {sg.why}</div>
                          </div>
                          {placed ? <span className="esttag">placed ✓</span>
                            : <button className="laction" onClick={() => placeSuggestion(sg)}>place</button>}
                        </div>
                      );
                    })}
                  </div>
                  {renderOldTasks(weTarget)}
                </div>
              </div>
            )}

            {calView === "month" && (
              <div className="mgrid" role="grid" aria-label={calTitle}>
                {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="mhead" role="columnheader">{d}</div>)}
                {monthGrid.map((ds) => {
                  const evs = AGENDA.filter((e) => e.date === ds);
                  const bl = blocksOn(ds);
                  const inMonth = Number(ds.split("-")[1]) === calM;
                  const wd = (new Date(ds + "T12:00:00").getDay() + 6) % 7;
                  return (
                    <button key={ds} className={`mcell ${inMonth ? "" : "out"} ${ds === t ? "today" : ""} ${wd >= 5 ? "we" : ""} ${ds < t ? "past" : ""}`}
                      onClick={() => { setCalAnchor(ds); setCalViewSaved(wd >= 5 ? "weekend" : "week"); }}
                      aria-label={`${enDay(ds).long}: ${evs.map(evTitle).join(", ") || "nothing on the colloscope"}${bl.length ? `, ${bl.length} block${bl.length > 1 ? "s" : ""}` : ""}`}>
                      <span className="mday">{Number(ds.slice(8))}</span>
                      {evs.map((e) => (
                        <span key={e.id} className={`cal-pill ${e.kind}`} style={{ "--c": SUBJECTS[e.subj].color }}>
                          {e.kind === "colle" ? `${e.time} ${SUBJECTS[e.subj].label} khôlle` : e.label}
                        </span>
                      ))}
                      {bl.length > 0 && <span className="mmore">▦ {bl.length} block{bl.length > 1 ? "s" : ""} · {fmtLen(plannedMin(ds))}</span>}
                    </button>
                  );
                })}
              </div>
            )}

            {calView === "list" && (<>
            <div className="toolbar" role="group" aria-label="Filter the planner">
              {[["all", "All"], ["colle", "Khôlles"], ["ds", "Supervised tests (DS)"]].map(([k, lbl]) => (
                <button key={k} className={`chip ${planFilter === k ? "on" : ""}`} onClick={() => setPlanFilter(k)} aria-pressed={planFilter === k}>{lbl}</button>
              ))}
              {planPastCount > 0 && (
                <button className="chip" style={{ marginLeft: "auto" }} onClick={() => setShowPast(!showPast)} aria-pressed={showPast}>
                  {showPast ? "Hide past" : `Show past (${planPastCount})`}
                </button>
              )}
            </div>

            {planWeeks.length === 0 && <div className="panel"><div className="empty" style={{ padding: "14px 0" }}>Nothing planned in this view.</div></div>}
            {planWeeks.map((w) => {
              const wkNo = COLLE_WEEKS.indexOf(w.mon) + 1;
              return (
                <div className="panel agenda-week" key={w.mon}>
                  <div className="agenda-weekhead">
                    <span>Week of {enDay(w.mon).long}</span>
                    {wkNo > 0 && <span className="wk">colloscope week {wkNo}</span>}
                  </div>
                  {w.days.map((d) => {
                    const f = enDay(d.date);
                    const isToday = d.date === t;
                    const allPast = d.events.every(evPast);
                    return (
                      <div className={`agenda-day ${isToday ? "today" : ""} ${allPast ? "past" : ""}`} key={d.date} data-date={d.date}>
                        <div className="agenda-date" aria-label={`${f.wd} ${f.long}`}>
                          <span className="agenda-wd">{f.wd}</span>
                          <span className="agenda-dn">{f.day}</span>
                          <span className="agenda-mo">{f.mon}</span>
                        </div>
                        <div className="agenda-evs">
                          {d.events.map((e) => {
                            const past = evPast(e);
                            const n = dayDiff(e.date, t);
                            return (
                              <div className={`agenda-ev ${past ? "past" : ""}`} key={e.id}>
                                <span className="pdot" style={{ background: SUBJECTS[e.subj].color, width: 10, height: 10 }} aria-hidden="true" />
                                <div className="lbody">
                                  <div className="llabel">{evTitle(e)}</div>
                                  <div className="setsub" style={{ marginTop: 2 }}
                                    title={e.q ? "Room read from handwriting — check it on the colloscope" : undefined}>{evMeta(e)}</div>
                                </div>
                                {isToday && !past && <span className="phase-chip current">TODAY</span>}
                                {!isToday && !past && n <= 14 && <span className="esttag">{n === 1 ? "tomorrow" : `in ${n} days`}</span>}
                                {past && <span className="esttag">past</span>}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {planFilter !== "ds" && (
              <p className="setsub" style={{ marginTop: 4 }}>
                The semester 2 colloscope isn't in the app yet — add it once you receive it. Rooms followed by "?" were read from handwriting: double-check them.
              </p>
            )}
            </>)}
          </>
        )}

        {/* PROGRAMME */}
        {tab === "program" && (
          <>
            <h1 className="h1">Programme</h1>
            <p className="sub">MPSI Janson de Sailly → MP✦ → X or CentraleSupélec. Entrance exams 2028.</p>

            <div className="cards" style={{ maxWidth: 720 }}>
              <div className="card"><div className="cn">{daysToEcrits}</div><div className="cl">DAYS UNTIL THE WRITTEN EXAMS</div></div>
              <div className="card">
                <div className="cn">{PROGRAM.reduce((a, p) => a + phaseAllItems(p).filter((it) => data.programDone[it.id]).length, 0)}<span style={{ fontSize: 15, color: "var(--slate)" }}> / {PROGRAM.reduce((a, p) => a + phaseAllItems(p).length, 0)}</span></div>
                <div className="cl">MILESTONES REACHED</div>
              </div>
              <div className="card">
                <div className="cn" style={{ fontSize: 16, lineHeight: 1.3, paddingTop: 6 }}>{currentPhase.title.split("—")[0].trim()}</div>
                <div className="cl">CURRENT PHASE</div>
              </div>
            </div>

            <div className="panel">
              <h3>Toolkit</h3>
              <div className="drow">
                <div className="lbody">
                  <div className="llabel" style={{ fontSize: 13 }}><a href={DRIVE_URL} target="_blank" rel="noreferrer" style={{ color: "var(--brass)" }}>The prépa Drive ↗</a></div>
                  <div className="setsub">Handouts, DS and summary sheets — one folder per chapter, filed the same day.</div>
                </div>
              </div>
              <button className="quiet" onClick={adoptRhythm}>Adopt the prépa rhythm (projects + habits)</button>
            </div>

            {PROGRAM.map((p) => {
              const st = phaseStatus(p);
              const done = phaseAllItems(p).filter((it) => data.programDone[it.id]).length;
              const totalItems = phaseAllItems(p).length;
              return (
                <div className="panel" key={p.id} style={{ opacity: st === "done" ? 0.65 : 1, borderColor: st === "current" ? "var(--steel-strong)" : undefined }}>
                  <div className="phase-head">
                    <h3 style={{ margin: 0 }}>{p.title}</h3>
                    <span className={`phase-chip ${st}`}>{st === "done" ? "DONE" : st === "current" ? "CURRENT" : "UPCOMING"}</span>
                    <span className="esttag" style={{ marginLeft: "auto" }}>{done}/{totalItems}</span>
                  </div>
                  <div className="setsub" style={{ margin: "6px 0 12px" }}>
                    {p.period.map((ds) => {
                      const [y, m, d] = ds.split("-").map(Number);
                      return new Date(y, m - 1, d).toLocaleDateString("en-GB", { month: "short", year: "numeric" });
                    }).join(" → ")} · {p.focus}
                  </div>
                  {p.items.map((it) => {
                    const isDone = !!data.programDone[it.id];
                    return (
                      <div className="drow" key={it.id}>
                        <button className={`tick ${isDone ? "on" : ""}`} onClick={() => toggleProgramItem(it.id)}
                          role="checkbox" aria-checked={isDone} aria-label={`Mark "${it.label}"`}>
                          {isDone ? "✓" : ""}
                        </button>
                        <div className={`llabel ${isDone ? "done" : ""}`} style={{ fontSize: 13, flex: 1 }}>{it.label}</div>
                      </div>
                    );
                  })}
                  {p.weeks?.map((w) => {
                    const wDone = w.items.filter((it) => data.programDone[it.id]).length;
                    const isNow = t >= w.period[0] && t <= w.period[1];
                    const isPast = t > w.period[1];
                    return (
                      <div className={`week ${isNow ? "now" : ""}`} key={w.id}
                        style={{ opacity: isPast && wDone === w.items.length ? 0.6 : 1 }}>
                        <div className="phase-head" style={{ marginBottom: 2 }}>
                          <span className="week-title">{w.title}</span>
                          <span className="esttag">{fmtDue(w.period[0])} → {fmtDue(w.period[1])}</span>
                          {isNow && <span className="phase-chip current">THIS WEEK</span>}
                          <span className="esttag" style={{ marginLeft: "auto" }}>{wDone}/{w.items.length}</span>
                        </div>
                        {w.items.map((it) => {
                          const isDone = !!data.programDone[it.id];
                          return (
                            <div className="drow" key={it.id}>
                              <button className={`tick ${isDone ? "on" : ""}`} onClick={() => toggleProgramItem(it.id)}
                                role="checkbox" aria-checked={isDone} aria-label={`Mark "${it.label}"`}>
                                {isDone ? "✓" : ""}
                              </button>
                              <div className={`llabel ${isDone ? "done" : ""}`} style={{ fontSize: 13, flex: 1 }}>{it.label}</div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </>
        )}

        {/* HABITS */}
        {tab === "habits" && (
          <>
            <h1 className="h1">Habits</h1>
            <p className="sub">
              {activeHabits.length === 0
                ? "Small actions, repeated. Add your first one below."
                : habitsTodo.length === 0 ? "Everything is done for today." : `${habitsTodo.length} left today — ${habitsDone.length} of ${activeHabits.length} done.`}
            </p>
            <div className="habits-wrap">
            {activeHabits.length > 0 && (
              <div className="hhead">
                <div className="hprog" role="progressbar" aria-label="Habits done today" aria-valuemin={0}
                  aria-valuemax={activeHabits.length} aria-valuenow={habitsDone.length}>
                  <i style={{ width: `${(habitsDone.length / activeHabits.length) * 100}%` }} />
                </div>
                <div className="toolbar" role="group" aria-label="Habit view" style={{ margin: 0 }}>
                  <button className={`chip ${habitView === "list" ? "on" : ""}`} onClick={() => setView("list")} aria-pressed={habitView === "list"}>Today</button>
                  <button className={`chip ${habitView === "week" ? "on" : ""}`} onClick={() => setView("week")} aria-pressed={habitView === "week"}>Week</button>
                </div>
              </div>
            )}

            {habitView === "list" && activeHabits.length > 0 && (
              <div className="ledger">
                {habitsTodo.length === 0 && <div className="empty" style={{ padding: 18 }}><b style={{ color: "var(--jade)" }}>All done for today ✓</b></div>}
                {habitsTodo.map(renderHabitRow)}
                {habitsDone.length > 0 && (
                  <>
                    <button className="hfold" onClick={() => setShowDoneHabits(!showDoneHabits)} aria-expanded={showDoneHabits}>
                      <span aria-hidden="true">{showDoneHabits ? "▾" : "▸"}</span> {habitsDone.length} done today
                    </button>
                    {showDoneHabits && habitsDone.map(renderHabitRow)}
                  </>
                )}
              </div>
            )}

            {habitView === "week" && activeHabits.length > 0 && (
              <div className="hgrid-wrap">
                <div className="hgrid" role="grid" aria-label="Habits over the last 7 days">
                  <div className="hgrid-row hgrid-head" role="row">
                    <span />
                    {wk7.map((ds) => (
                      <span key={ds} className={ds === t ? "today" : ""} role="columnheader">{enDay(ds).wd.slice(0, 1)}<b>{enDay(ds).day}</b></span>
                    ))}
                    <span role="columnheader">streak</span>
                  </div>
                  {activeHabits.map((h) => (
                    <div className="hgrid-row" role="row" key={h.id}>
                      <span className="hgrid-name" title={h.name} role="rowheader">{h.name}</span>
                      {wk7.map((ds) => (
                        <button key={ds} className={`hcell ${h.history[ds] ? "on" : ""} ${ds === t ? "today" : ""}`}
                          onClick={() => toggleHabit(h.id, ds)} aria-pressed={!!h.history[ds]} aria-label={`${h.name}, ${enDay(ds).wd} ${enDay(ds).long}`} />
                      ))}
                      <span className="hgrid-streak">{calcStreak(h.history)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="composer">
              <input className="inp" style={{ flex: 1, minWidth: 180 }} placeholder="New habit…" aria-label="New habit" value={newHabit}
                onChange={(e) => setNewHabit(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addHabit()} />
              <button className="addbtn" onClick={addHabit}>Add</button>
            </div>

            {archivedHabits.length > 0 && (
              <div className="harch">
                <button className="laction" onClick={() => setShowArchived(!showArchived)} aria-expanded={showArchived}>
                  {showArchived ? "▾" : "▸"} Archived ({archivedHabits.length})
                </button>
                {showArchived && archivedHabits.map((h) => (
                  <div className="drow" key={h.id}>
                    <div className="lbody"><span style={{ fontSize: 13, color: "var(--slate)" }}>{h.name}</span></div>
                    <button className="laction" onClick={() => archiveHabit(h.id)}>restore</button>
                    <button className="laction del" onClick={() => delHabit(h.id)}>delete</button>
                  </div>
                ))}
              </div>
            )}
            <YearHeatmap habits={activeHabits} />
            </div>
          </>
        )}

        {/* RESERVE */}
        {tab === "reserve" && (
          <>
            <h1 className="h1">Reserve</h1>
            <p className="sub">
              {sleepMode === "log" ? "Last night isn't logged yet — one tap if it went as planned."
                : sleepMode === "pending" ? "Sleeping… tap “I'm up” in the morning."
                : debtMin >= 30 ? `You're ${fmtDur(debtMin)} short this week — tonight: bed at ${tonightBed}.`
                : "Rested this week. Keep the rhythm."}
            </p>
            <div className="reserve-wrap">
              {renderSleepPanel("Right now")}

              <div className="cards">
                <div className="card">
                  <div className="cn">{debtMin >= 30 ? fmtDur(debtMin) : "0"}</div>
                  <div className="cl">SLEEP DEBT / 7 NIGHTS</div>
                  <div className="card-sub">{debtMin >= 30 ? "short of your target" : "all caught up"}</div>
                </div>
                <div className="card">
                  <div className="cn">{avg7 ? avg7.toFixed(1) : "—"}<span style={{ fontSize: 14, color: "var(--slate)" }}>{avg7 ? " h" : ""}</span></div>
                  <div className="cl">AVERAGE NIGHT</div>
                  <div className="card-sub">target {targetHours.toFixed(1)} h</div>
                </div>
                <div className="card">
                  <div className="cn">{loggedNights.length}<span style={{ fontSize: 14, color: "var(--slate)" }}> / 7</span></div>
                  <div className="cl">NIGHTS LOGGED</div>
                  <div className="card-sub">{loggedNights.length === 7 ? "complete week" : `${7 - loggedNights.length} to fill in below`}</div>
                </div>
                <div className="card">
                  <div className="cn">{tonightBed}</div>
                  <div className="cl">BED TONIGHT</div>
                  <div className="card-sub">{tonightExtra > 0 ? `${tonightExtra} min earlier than usual` : "your target"}</div>
                </div>
              </div>

              <div className="panel">
                <h3>The last 7 nights</h3>
                <SleepWindows nights={nights7} targetBed={S.targetBed} targetWake={S.targetWake} targetHours={targetHours}
                  selected={selDate} onPick={(ds) => { setSleepSel(ds); setBedInput(""); setWakeInput(""); }} />
                <div className="setsub" style={{ marginTop: 12 }}>
                  Each bar is a night, from bedtime to wake-up. The shaded band is your target window: <b style={{ color: "var(--jade)" }}>green</b> = on schedule,
                  {" "}<b style={{ color: "#e8a93a" }}>amber</b> = off it, dashed = not logged. Tap any night — including a forgotten one — to fill it in below.
                </div>
              </div>

              {/* when last night is unlogged, the top card already holds this exact form */}
              {!(sleepMode === "log" && selDate === t) && (
                <div className="panel">
                  <h3>{selDate === t ? "Last night" : `Night ending ${enDay(selDate).wd} ${enDay(selDate).long}`}</h3>
                  {sleepTimesRow(selDate)}
                  {data.sleepLog[selDate] && <button className="laction del" style={{ padding: "10px 0 0" }} onClick={() => delSleep(selDate)}>remove this night</button>}
                </div>
              )}

              <div className="panel">
                <h3>Sleep and focus</h3>
                {sleepInsight ? (
                  <>
                    <div className="setlbl" style={{ fontSize: 14, lineHeight: 1.55 }}>
                      After nights of {sleepInsight.thr.toFixed(1)} h or more, you focus <b style={{ color: "var(--brass)" }}>{sleepInsight.hi} min</b> that day on average —
                      {" "}{Math.abs(sleepInsight.hi - sleepInsight.lo) < 10
                        ? <>about the same as after shorter nights ({sleepInsight.lo} min). No clear effect yet.</>
                        : <>versus <b>{sleepInsight.lo} min</b> after shorter ones ({sleepInsight.hi > sleepInsight.lo ? "+" : ""}{sleepInsight.hi - sleepInsight.lo} min).</>}
                    </div>
                    <div className="setsub" style={{ marginTop: 6 }}>{sleepInsight.nHi} longer and {sleepInsight.nLo} shorter nights in the last 60 days that had focus sessions.</div>
                  </>
                ) : (
                  <div className="setsub">Log a few more nights and use the timer on those days — this will show how your sleep changes the focus time you get done.</div>
                )}
              </div>

              <div className="panel">
                <h3>Target schedule</h3>
                <div className="setrow">
                  <div><div className="setlbl">Bedtime</div><div className="setsub">Aim to be asleep by</div></div>
                  <input type="time" className="inp" value={S.targetBed} onChange={(e) => setS({ targetBed: e.target.value })} aria-label="Target bedtime" />
                </div>
                <div className="setrow">
                  <div><div className="setlbl">Wake time</div><div className="setsub">Aim to be up by</div></div>
                  <input type="time" className="inp" value={S.targetWake} onChange={(e) => setS({ targetWake: e.target.value })} aria-label="Target wake time" />
                </div>
                <div className="setsub" style={{ marginTop: 8 }}>Target: {targetHours.toFixed(1)} h a night</div>
              </div>
            </div>
          </>
        )}

        {/* INSIGHTS */}
        {tab === "insights" && (
          <>
            <h1 className="h1">Insights</h1>
            <p className="sub">The week at a glance — where the movement is running true.</p>
            <div className="toolbar" role="group" aria-label="Insights time range" style={{ marginBottom: 20 }}>
              {[7, 30, 90].map((d) => (
                <button key={d} className={`chip ${insightRange === d ? "on" : ""}`} onClick={() => setInsightRange(d)} aria-pressed={insightRange === d}>
                  {d}D
                </button>
              ))}
            </div>
            <div className="cards">
              <div className="card"><div className="cn">{stats.todayMins}</div><div className="cl">FOCUS MIN TODAY</div></div>
              <div className="card"><div className="cn">{rangeStats.avgSleep.toFixed(1)}h</div><div className="cl">AVG SLEEP / {insightRange}D</div></div>
              {(() => {
                const band = consistencyBand(rangeStats.consistency);
                return (
                  <div className="card">
                    <div className="cn">{rangeStats.consistency ?? "—"}</div>
                    <div className="cl">SLEEP CONSISTENCY</div>
                    <div style={{ fontSize: 10, marginTop: 3, color: band.color }}>{band.label}</div>
                  </div>
                );
              })()}
              <div className="card"><div className="cn">{stats.bestStreak}</div><div className="cl">TOP STREAK</div></div>
              <div className="card"><div className="cn">{stats.clearedToday}</div><div className="cl">BLOCKS DONE TODAY</div></div>
            </div>

            <div className="panel">
              <h3>Focus minutes — last {insightRange} days</h3>
              {insightRange <= 7 ? (
                <div className="barchart">
                  {rangeStats.series.map((d, i) => {
                    const max = Math.max(...rangeStats.series.map((x) => x.mins), 25);
                    return (
                      <div className="bc" key={i}>
                        <div className="bcv">{d.mins || ""}</div>
                        <div className="bcbar" style={{ height: `${(d.mins / max) * 100}%` }} />
                        <div className="bcl">{["S", "M", "T", "W", "T", "F", "S"][new Date(d.ds + "T12:00:00").getDay()]}</div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <>
                  <Spark points={rangeStats.series.map((d) => d.mins)} color="var(--brass)" width={600} height={90} responsive />
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "var(--slate)", marginTop: 8 }}>
                    <span>{fmtDue(rangeStats.series[0].ds)}</span>
                    <span>avg {rangeStats.avgMins} min/day</span>
                    <span>{fmtDue(rangeStats.series[rangeStats.series.length - 1].ds)}</span>
                  </div>
                </>
              )}
            </div>

            <div className="panel">
              <h3>Focus by project — last {insightRange} days</h3>
              {rangeStats.projectRows.length === 0 && <div className="empty" style={{ padding: "12px 0" }}>No sessions recorded in this window yet.</div>}
              {rangeStats.projectRows.map(([p, mins]) => {
                const max = rangeStats.projectRows[0][1];
                return (
                  <div className="prow" key={p}>
                    <div className="plbl">{p}</div>
                    <div className="ptrack"><div className="pfill" style={{ width: `${(mins / max) * 100}%` }} /></div>
                    <div className="pval">{mins} min</div>
                  </div>
                );
              })}
            </div>

            <div className="panel">
              <h3>Sleep vs focus — do they track?</h3>
              <div style={{ display: "flex", gap: 24, alignItems: "center", flexWrap: "wrap" }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ fontSize: 11, color: "var(--slate)", marginBottom: 6 }}>Sleep (hrs)</div>
                  <Spark points={rangeStats.series.map((d) => d.sleep)} color="var(--jade)" max={9} width={insightRange <= 7 ? 240 : 500} height={50} responsive={insightRange > 7} />
                </div>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ fontSize: 11, color: "var(--slate)", marginBottom: 6 }}>Focus (min)</div>
                  <Spark points={rangeStats.series.map((d) => d.mins)} color="var(--brass)" width={insightRange <= 7 ? 240 : 500} height={50} responsive={insightRange > 7} />
                </div>
              </div>
            </div>

            <div className="panel">
              <h3>Sleep vs that day's focus</h3>
              {rangeStats.corr.n >= 3 ? (
                <div style={{ display: "flex", gap: 24, alignItems: "flex-start", flexWrap: "wrap" }}>
                  <div>
                    <Scatter points={rangeStats.corr.pairs} />
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "var(--slate)", marginTop: 4, width: 300 }}>
                      <span>Sleep (hrs) →</span><span>↑ Next-day focus (min)</span>
                    </div>
                  </div>
                  <div style={{ flex: 1, minWidth: 180 }}>
                    <div className="setsub">Each point is one night's sleep against the focus minutes logged on the day that night led into ({rangeStats.corr.n} nights compared).</div>
                    <div className="setlbl" style={{ marginTop: 10, fontSize: 13 }}>{corrLabel(rangeStats.corr.r)}</div>
                  </div>
                </div>
              ) : (
                <div className="empty" style={{ padding: "12px 0" }}>Log a few more nights of sleep to see whether it tracks with your focus that day.</div>
              )}
            </div>
          </>
        )}

        {/* REGULATOR */}
        {tab === "regulator" && (
          <>
            <h1 className="h1">Regulator</h1>
            <p className="sub">Fine-tune the movement. Adjust intervals, sound, sync, and keep working notes.</p>
            <div className="panel">
              {[
                { k: "work", lbl: "Session length", sub: "Deep-focus interval", min: 5, max: 90, step: 5 },
                { k: "break", lbl: "Short rest", sub: "Between sessions", min: 1, max: 30, step: 1 },
                { k: "longBreak", lbl: "Long rest", sub: "After a full cycle", min: 5, max: 45, step: 5 },
                { k: "cycles", lbl: "Cycle length", sub: "Sessions before a long rest", min: 2, max: 8, step: 1 },
              ].map((r) => (
                <div className="setrow" key={r.k}>
                  <div><div className="setlbl">{r.lbl}</div><div className="setsub">{r.sub}</div></div>
                  <div className="stepper">
                    <button className="stepbtn" onClick={() => setS({ [r.k]: Math.max(r.min, S[r.k] - r.step) })} aria-label={`Decrease ${r.lbl}`}>−</button>
                    <span className="stepval">{S[r.k]}</span>
                    <button className="stepbtn" onClick={() => setS({ [r.k]: Math.min(r.max, S[r.k] + r.step) })} aria-label={`Increase ${r.lbl}`}>+</button>
                  </div>
                </div>
              ))}
              <div className="setrow">
                <div><div className="setlbl">Chime on completion</div><div className="setsub">Soft three-note signal</div></div>
                <button className={`toggle ${S.sound ? "on" : ""}`} onClick={() => setS({ sound: !S.sound })}
                  role="switch" aria-checked={S.sound} aria-label="Chime on completion" />
              </div>
              <div className="setrow">
                <div><div className="setlbl">Auto-start rests</div><div className="setsub">The rest begins by itself the moment a session ends — nothing to press.</div></div>
                <button className={`toggle ${S.autoBreak ? "on" : ""}`} onClick={() => setS({ autoBreak: !S.autoBreak })}
                  role="switch" aria-checked={S.autoBreak} aria-label="Auto-start rests" />
              </div>
              <div className="setrow">
                <div><div className="setlbl">Auto-start next session</div><div className="setsub">…and the next session begins when the rest ends. Off: it waits for you.</div></div>
                <button className={`toggle ${S.autoWork ? "on" : ""}`} onClick={() => setS({ autoWork: !S.autoWork })}
                  role="switch" aria-checked={S.autoWork} aria-label="Auto-start next session" />
              </div>
              <div className="setrow">
                <div>
                  <div className="setlbl">Reminders</div>
                  <div className="setsub">Wind-down 30 min before target bedtime · "log your night" nudge after you wake up · a nudge 5 min before each calendar block. Works while the app is open.</div>
                </div>
                <button className={`toggle ${S.reminders ? "on" : ""}`} onClick={toggleReminders}
                  role="switch" aria-checked={S.reminders} aria-label="Reminders" />
              </div>
              <div className="setrow">
                <div>
                  <div className="setlbl">Theme</div>
                  <div className="setsub">Nuit: deep blue over the moving gradient · Ciel: light, easier in daylight · Noir: flat black and greys.</div>
                </div>
                <div className="theme-pick" role="radiogroup" aria-label="Theme">
                  {Object.entries(THEMES).map(([k, th]) => {
                    const on = (THEMES[S.theme] ? S.theme : "nuit") === k;
                    return (
                      <button key={k} className={`chip ${on ? "on" : ""}`} role="radio" aria-checked={on} onClick={() => setS({ theme: k })}>
                        <span className="theme-sw" style={{ background: th.chrome }} aria-hidden="true" />{th.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="panel">
              <h3>Cloud sync</h3>
              {!supabase && (
                <div className="setsub">Not configured — data lives in this browser only. Add Supabase keys to enable sync.</div>
              )}
              {supabase && session && (
                <>
                  <div className="setlbl" style={{ fontSize: 13 }}>
                    Signed in as <b>{session.user.email}</b>
                  </div>
                  <div className="setsub" style={{ marginTop: 4 }}>
                    <span style={{ color: SYNC.color }}>●</span> {SYNC.label}
                  </div>
                  <button className="quiet" onClick={signOut}>Sign out</button>
                </>
              )}
              {supabase && !session && (
                <>
                  <div className="setsub" style={{ marginBottom: 10 }}>
                    Sign in to sync across devices. Until then, data stays in this browser only.
                  </div>
                  <div className="composer" style={{ marginTop: 0 }}>
                    <input className="inp" type="email" style={{ flex: 1, minWidth: 200 }} placeholder="you@example.com"
                      aria-label="Email for sign-in link" value={email}
                      onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendLink()} />
                    <button className="addbtn" onClick={sendLink}>Send sign-in link</button>
                  </div>
                  {authMsg && <div className="authmsg">{authMsg}</div>}
                </>
              )}
            </div>

            <div className="panel">
              <h3>Anki</h3>
              <div className="setrow" style={{ paddingTop: 0 }}>
                <div>
                  <div className="setlbl">Connect Anki on this computer</div>
                  <div className="setsub">Cards to review, today's reviews and your streak on the Today screen. Set per device — Anki (desktop version) must be open.</div>
                </div>
                <button className={`toggle ${anki.cfg.on ? "on" : ""}`} onClick={() => anki.setCfg({ on: !anki.cfg.on })}
                  role="switch" aria-checked={anki.cfg.on} aria-label="Connect Anki" />
              </div>
              {anki.cfg.on && (
                <>
                  <div className="setrow">
                    <div className="setsub" style={{ color: anki.state.status === "error" ? "var(--crimson)" : anki.state.status === "ok" ? "var(--jade)" : undefined }}>
                      {anki.state.status === "ok" && `Connected · ${anki.decks.length} deck${anki.decks.length > 1 ? "s" : ""}`}
                      {anki.state.status === "loading" && "Connecting…"}
                      {anki.state.status === "error" && anki.state.msg}
                    </div>
                    <button className="quiet" style={{ marginTop: 0 }} onClick={anki.refresh}>Test the connection</button>
                  </div>
                  {anki.state.status === "ok" && (
                    <>
                      <div className="setrow">
                        <div><div className="setlbl">Tracked deck</div><div className="setsub">Subdecks included. The day streak always covers all of Anki.</div></div>
                        <select className="inp" value={anki.cfg.deck} onChange={(e) => anki.setCfg({ deck: e.target.value })} aria-label="Tracked Anki deck">
                          <option value="">All decks</option>
                          {anki.decks.map((d) => <option key={d} value={d}>{d}</option>)}
                        </select>
                      </div>
                      {!data.habits.some((h) => /anki/i.test(h.name)) && (
                        <div className="setrow">
                          <div><div className="setlbl">"Anki" habit</div><div className="setsub">Ticked automatically when you finish today's queue.</div></div>
                          <button className="quiet" style={{ marginTop: 0 }} onClick={addAnkiHabit}>Create the habit</button>
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
              <details className="anki-help">
                <summary>Setup (once)</summary>
                <ol className="setsub" style={{ lineHeight: 1.7, paddingLeft: 18, margin: "8px 0 0" }}>
                  <li>In Anki: Tools → Add-ons → Get Add-ons → code <b className="mono">2055492159</b> (AnkiConnect), then restart Anki.</li>
                  <li>Tools → Add-ons → AnkiConnect → Config: add this address to the list.</li>
                </ol>
                <pre className="anki-cfg">{`"webCorsOriginList": ["http://localhost", "${typeof window !== "undefined" ? window.location.origin : ""}"]`}</pre>
                <div className="setsub">3. Leave Anki open and use Chrome, Edge or Firefox. On the first connection, the browser may ask for permission to access your local network: accept.</div>
              </details>
            </div>

            <div className="panel">
              <h3>Google Calendar</h3>
              <div className="setsub" style={{ marginBottom: 10 }}>
                Every block you add, move, rename or delete in the calendar is copied to your primary Google Calendar within a couple of seconds. One-way: Calibre → Google. Set up per device; it syncs while Calibre is open.
              </div>
              {!GCAL_CLIENT_ID ? (
                <div className="setsub">Not configured: add <b className="mono">VITE_GOOGLE_CLIENT_ID</b> to the app's environment (see README).</div>
              ) : (
                <div className="setrow">
                  <div>
                    <div className="setlbl">{gcal.on ? (gcal.ok ? "Connected" : "Needs attention") : "Not connected"}</div>
                    {gcal.msg && <div className="setsub" style={{ color: "var(--crimson)" }}>{gcal.msg}</div>}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="quiet" style={{ marginTop: 0 }} onClick={gcalConnect}>{gcal.on ? "Reconnect" : "Connect Google"}</button>
                    {gcal.on && <button className="laction del" onClick={gcalOff}>disconnect</button>}
                  </div>
                </div>
              )}
            </div>

            <div className="panel">
              <h3>Projects</h3>
              {data.projects.map((p) => (
                <div className="setrow" key={p.name}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="pdot" style={{ background: p.color, width: 11, height: 11 }} />
                    <span className="setlbl">{p.name}</span>
                  </div>
                  <button className="laction del" onClick={() => delProject(p.name)} aria-label={`Remove project "${p.name}"`}>remove</button>
                </div>
              ))}
              <div className="composer">
                <input className="inp" style={{ flex: 1, minWidth: 140 }} placeholder="New project…" aria-label="New project name"
                  value={newProjName} onChange={(e) => setNewProjName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addProject()} />
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  {PROJECT_COLORS.map((c) => (
                    <button key={c} className={`swatch ${newProjColor === c ? "on" : ""}`} style={{ background: c }}
                      onClick={() => setNewProjColor(c)} aria-label={`Colour ${c}`} aria-pressed={newProjColor === c} />
                  ))}
                </div>
                <button className="addbtn" onClick={addProject}>Add</button>
              </div>
            </div>

            <div className="panel">
              <h3>Backup</h3>
              <div className="setsub" style={{ marginBottom: 4 }}>
                Download everything as a JSON file, or restore from a previous export.
              </div>
              <button className="quiet" onClick={exportData}>Export data</button>
              <button className="quiet" style={{ marginLeft: 10 }} onClick={() => importRef.current?.click()}>Import backup…</button>
              <input ref={importRef} type="file" accept="application/json,.json" style={{ display: "none" }}
                onChange={(e) => { importData(e.target.files?.[0]); e.target.value = ""; }} />
            </div>

            <div className="panel">
              <h3>Shortcuts</h3>
              <div className="setsub">
                <span className="kbd">Space</span> wind / pause · <span className="kbd">1–{NAV.length}</span> switch tabs · <span className="kbd">N</span> new block
              </div>
            </div>

            <div className="panel">
              <h3>Working notes</h3>
              <textarea className="notes" placeholder="Scratchpad — thoughts, reminders, anything worth keeping…"
                aria-label="Working notes" value={data.notes} onChange={(e) => saveNotes(e.target.value)} />
            </div>

            <button className="danger" onClick={() => { if (confirm("Reset all Calibre data? This clears every task, habit, session and note. It cannot be undone.")) save(emptyData()); }}>
              Reset all data
            </button>
            <button className="quiet" onClick={() => { if ((data.tasks.length === 0 && data.blocks.length === 0) || confirm("Replace current data with sample data?")) save(demoData()); }}>
              Load sample data
            </button>
          </>
        )}
      </div>

      {blockEd && (() => {
        const ed = blockEd;
        const s0 = /^\d{2}:\d{2}$/.test(ed.start) ? hhmmToMin(ed.start) : null;
        const clash = s0 == null ? [] : [
          ...AGENDA.filter((e) => e.kind === "colle" && e.date === ed.date && s0 < hhmmToMin(e.time) + COLLE_MIN && s0 + ed.dur > hhmmToMin(e.time))
            .map((e) => `${evTitle(e)} at ${e.time}`),
          ...AGENDA.filter((e) => e.kind === "ds" && e.date === ed.date).map((e) => `${e.label} that day`),
          ...data.blocks.filter((b) => b.id !== ed.id && b.date === ed.date && s0 < hhmmToMin(b.start) + b.dur && s0 + ed.dur > hhmmToMin(b.start))
            .map((b) => `"${blockLabel(b)}" at ${b.start}`),
        ];
        const durs = DUR_CHOICES.includes(ed.dur) ? DUR_CHOICES : [...DUR_CHOICES, ed.dur].sort((a, b) => a - b);
        return (
          <div className="modal-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) setBlockEd(null); }}>
            <div className="modal" role="dialog" aria-modal="true" aria-labelledby="blk-title"
              onKeyDown={(e) => { if (e.key === "Escape") setBlockEd(null); }}>
              <h3 id="blk-title">{ed.id ? "Edit block" : "New block"}</h3>
              <input className="inp" autoFocus placeholder="What? e.g. Exercises ch. 7, physics homework…" aria-label="Block title"
                value={ed.label} onChange={(e) => setBlockEd({ ...ed, label: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Enter") saveBlock(); }} />
              <div className="modal-row">
                <input type="date" className="inp" aria-label="Day" value={ed.date} onChange={(e) => setBlockEd({ ...ed, date: e.target.value })} />
                <input type="time" className="inp" aria-label="Start" step="900" value={ed.start} onChange={(e) => setBlockEd({ ...ed, start: e.target.value })} />
              </div>
              <div className="toolbar" role="group" aria-label="Duration">
                {durs.map((d) => (
                  <button key={d} className={`chip ${ed.dur === d ? "on" : ""}`} onClick={() => setBlockEd({ ...ed, dur: d })} aria-pressed={ed.dur === d}>{fmtLen(d)}</button>
                ))}
              </div>
              <select className="inp" aria-label="Project" value={ed.project || ""} onChange={(e) => setBlockEd({ ...ed, project: e.target.value })}>
                <option value="">No project</option>
                {data.projects.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
              </select>
              <div className="setsub">
                {s0 != null && <>{enDay(ed.date || t).long} · {fmtHM(s0)} → {fmtHM(s0 + ed.dur)}</>}
              </div>
              {clash.length > 0 && <div className="modal-warn">Overlaps: {clash.join(" · ")}</div>}
              <div className="modal-actions">
                {ed.id && <button className="laction del" onClick={() => delBlock(ed.id)}>delete</button>}
                {ed.id && <button className="laction" onClick={() => { toggleBlock(ed.id); setBlockEd(null); }}>{ed.done ? "mark as to do" : "mark done ✓"}</button>}
                <span style={{ flex: 1 }} />
                <button className="quiet" style={{ margin: 0 }} onClick={() => setBlockEd(null)}>Cancel</button>
                <button className="addbtn" onClick={saveBlock} disabled={!ed.label.trim()}>Save</button>
              </div>
            </div>
          </div>
        );
      })()}

      {toast && (
        <div className="toast" role="status">
          <span>{toast.msg}</span>
          <button onClick={undoNow}>Undo</button>
        </div>
      )}
    </div>
  );
}
