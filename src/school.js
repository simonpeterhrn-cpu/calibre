/* School calendar (khôlles + DS) — read from the user's Supabase tables
   (colle_weeks, colles, ds_dates; see supabase-school.sql). A copy is kept
   in localStorage so the calendar still shows offline / before sign-in. */
import { supabase } from "./supabase";

const CACHE_KEY = "calibre:school:v1";
const EMPTY = { weeks: [], colles: [], ds: [] };

export function readSchoolCache() {
  try {
    const v = JSON.parse(localStorage.getItem(CACHE_KEY));
    return v && Array.isArray(v.weeks) && Array.isArray(v.colles) && Array.isArray(v.ds) ? v : EMPTY;
  } catch {
    return EMPTY;
  }
}

/* → { weeks: ["2026-09-14", …] (index = week - 1),
       colles: [[subj, week, weekday, "HH:MM", colleur, room, uncertain]],
       ds: [[date, subj, label]] }  — or null if the read failed */
export async function fetchSchool() {
  if (!supabase) return null;
  const [w, c, d] = await Promise.all([
    supabase.from("colle_weeks").select("week, monday").order("week"),
    supabase.from("colles").select("subject, week, weekday, start_time, colleur, room, room_uncertain").order("week").order("weekday"),
    supabase.from("ds_dates").select("day, subject, label").order("day"),
  ]);
  if (w.error || c.error || d.error) return null;
  const weeks = [];
  for (const r of w.data) weeks[r.week - 1] = r.monday;
  const out = {
    weeks: Array.from(weeks, (m) => m || ""),
    colles: c.data.map((r) => [r.subject, r.week, r.weekday, r.start_time, r.colleur || "", r.room || "", !!r.room_uncertain]),
    ds: d.data.map((r) => [r.day, r.subject, r.label]),
  };
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(out)); } catch { /* quota */ }
  return out;
}
