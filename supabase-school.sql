-- ============================================================
-- Calibre — school calendar tables (khôlles + DS)
-- Run once in the Supabase SQL Editor. Safe to re-run.
--
-- Replaces the khôlle / DS data that used to be hard-coded in the app.
-- Edit the rows in Table Editor like a spreadsheet; Calibre and Ultron
-- read them (per user, protected by Row Level Security).
--
-- NOTE: rows added from the Table Editor don't know who you are, so fill
-- the user_id column yourself (Authentication → Users → copy your UID).
-- Rows added by the app or the API get it automatically.
-- ============================================================

-- Monday of each colloscope week (weeks 6 and 13 skip the holidays).
create table if not exists public.colle_weeks (
  user_id  uuid not null default auth.uid() references auth.users (id) on delete cascade,
  week     int  not null check (week >= 1),
  monday   date not null,
  primary key (user_id, week)
);

-- One row per khôlle. The date is computed: Monday of `week` + (weekday - 1),
-- so a misread date can't slip in. weekday: 1 = Monday … 5 = Friday.
create table if not exists public.colles (
  id              bigint generated always as identity primary key,
  user_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
  subject         text not null,
  week            int  not null check (week >= 1),
  weekday         int  not null check (weekday between 1 and 5),
  start_time      text not null check (start_time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  colleur         text,
  room            text,
  room_uncertain  boolean not null default false
);

-- Highlighted days: DS, tests, exams.
create table if not exists public.ds_dates (
  id       bigint generated always as identity primary key,
  user_id  uuid not null default auth.uid() references auth.users (id) on delete cascade,
  day      date not null,
  subject  text not null,
  label    text not null
);

-- Row Level Security: each user only sees and edits their own rows.
alter table public.colle_weeks enable row level security;
alter table public.colles      enable row level security;
alter table public.ds_dates    enable row level security;

drop policy if exists "own rows" on public.colle_weeks;
drop policy if exists "own rows" on public.colles;
drop policy if exists "own rows" on public.ds_dates;

create policy "own rows" on public.colle_weeks for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own rows" on public.colles for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own rows" on public.ds_dates for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
