-- TARS Health — Apple Health data from the Health Auto Export app (REST API automation).
-- Target: dedicated database tars_health on the hz Postgres (DEC-012, D1 = B). Roles and grants are in
-- tars/health/deploy/setup-db.sql, not here: this file only creates tables, so tests can run it as any user.
--
-- Data minimisation (DEC-012 D4): only an allowlist is stored. No raw JSON, no GPS, no heart-rate series, no other
-- metric. Workouts carry three workout-level numbers by the owner's decision of 2026-12-05 (pending GPT re-gate):
-- active energy and average / max heart rate. The check constraint enforces the metric allowlist in the database too.

-- One row per (metric, sample wall-clock time on the device, source). Re-sending the same export is an
-- idempotent upsert on this key. The key uses the device wall clock (local_ts), not the instant: a daily bucket
-- "2026-11-30 00:00" re-exported after a timezone change must update, not duplicate.
-- With "Summarize Data" + daily grouping one row = one day per source. Only Time Grouping = Day is supported
-- (sub-day buckets on the DST fall-back night would share a wall-clock key).
create table if not exists health_metrics (
  id bigserial primary key,
  name text not null,
  metric_date timestamptz not null,          -- sample instant (HAE "date" with the device offset)
  local_ts timestamp not null,               -- the same "date" as wall-clock time on the device, no offset
  local_date date not null,                  -- calendar day as written by the device (day bucket for summaries)
  source text not null default '',           -- HAE "source" (device name); '' when absent
  units text,
  qty double precision not null,
  first_received_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint health_metrics_key unique (name, local_ts, source),
  constraint health_metrics_allowlist check (name in ('step_count', 'walking_running_distance'))
);

create index if not exists health_metrics_name_local_date_idx on health_metrics (name, local_date);

-- One row per workout. Key = HAE workout id (export v2). Export v1 has no id; the parser derives a
-- deterministic "v1-<sha256(name|start instant)>" id instead.
create table if not exists health_workouts (
  id text primary key,
  workout_type text not null,                -- HAE "name", e.g. Traditional Strength Training, Outdoor Walk
  start_at timestamptz not null,
  end_at timestamptz not null,
  prague_date date not null,                 -- calendar day of start_at in Europe/Prague (week = Mon–Sun Prague)
  duration_s double precision not null,
  distance_m double precision,               -- normalised to metres (km, mi, m, yd, ft accepted)
  active_kcal double precision,              -- workout active energy, kcal (kJ accepted)
  avg_hr double precision,                   -- workout average heart rate, bpm (one number, never the series)
  max_hr double precision,                   -- workout maximum heart rate, bpm
  first_received_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint health_workouts_time_order check (end_at >= start_at),
  constraint health_workouts_hr_range check (avg_hr between 20 and 250 and max_hr between 20 and 250),
  constraint health_workouts_hr_order check (avg_hr <= max_hr),           -- DEC-012 D4a
  constraint health_workouts_kcal_range check (active_kcal between 0 and 20000) -- DEC-012 D4a: never negative
);

create index if not exists health_workouts_start_at_idx on health_workouts (start_at desc);
create index if not exists health_workouts_prague_date_idx on health_workouts (prague_date);

-- One row per accepted ingest request. Counts only, never data. Drives the freshness check
-- ("last successful import") on the Notion page: missing data must never read as zero.
create table if not exists health_ingest_runs (
  id bigserial primary key,
  received_at timestamptz not null default now(),
  metrics_received integer not null,
  workouts_received integer not null,
  metrics_inserted integer not null,
  metrics_updated integer not null,
  workouts_inserted integer not null,
  workouts_updated integer not null,
  rejected integer not null,
  ignored_metrics integer not null,
  max_local_date date,                       -- newest metric day in this batch (null = no metrics)
  metrics_present boolean not null,          -- batch reported metrics (HAE: one automation per data type)
  workouts_present boolean not null          -- batch reported workouts; freshness is tracked per type
);

create index if not exists health_ingest_runs_received_at_idx on health_ingest_runs (received_at desc);

-- One row per Notion sync attempt. Status + error code only.
create table if not exists health_sync_runs (
  id bigserial primary key,
  ran_at timestamptz not null default now(),
  ok boolean not null,
  error_code text                            -- e.g. notion_http_502; never a message body
);

create index if not exists health_sync_runs_ran_at_idx on health_sync_runs (ran_at desc);
