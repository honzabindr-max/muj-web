-- TARS Health — all metrics an Apple Watch measures (DEC-012 D6, owner decision 2026-12-07).
-- Idempotent: install.sh re-runs every migration file on each install (tests run it once via the migration table).
--
-- health_metrics: allowlist widened to parse.ts ALLOWED_METRICS (daily values only, Summarize Data = Day).
-- heart_rate keeps the daily average in qty and the daily min / max in qty_min / qty_max. No sample series.
alter table health_metrics add column if not exists qty_min double precision;
alter table health_metrics add column if not exists qty_max double precision;

alter table health_metrics drop constraint if exists health_metrics_allowlist;
alter table health_metrics add constraint health_metrics_allowlist check (name in (
    'step_count',
    'walking_running_distance',
    'active_energy',
    'basal_energy_burned',
    'apple_exercise_time',
    'apple_move_time',
    'apple_stand_time',
    'apple_stand_hour',
    'flights_climbed',
    'physical_effort',
    'vo2_max',
    'cycling_distance',
    'cycling_cadence',
    'cycling_power',
    'cycling_speed',
    'cycling_functional_threshold_power',
    'swimming_distance',
    'swimming_stroke_count',
    'distance_downhill_snow_sports',
    'running_power',
    'running_speed',
    'underwater_depth',
    'heart_rate',
    'resting_heart_rate',
    'walking_heart_rate_average',
    'heart_rate_variability',
    'cardio_recovery',
    'respiratory_rate',
    'blood_oxygen_saturation',
    'breathing_disturbances',
    'apple_sleeping_wrist_temperature',
    'walking_speed',
    'walking_step_length',
    'walking_asymmetry_percentage',
    'walking_double_support_percentage',
    'six_minute_walking_test_distance',
    'stair_speed_up',
    'stair_speed_down',
    'running_ground_contact_time',
    'running_stride_length',
    'running_vertical_oscillation',
    'environmental_audio_exposure',
    'headphone_audio_exposure',
    'time_in_daylight',
    'underwater_temperature',
    'handwashing',
    'number_of_times_fallen',
    'mindful_minutes'
));

-- qty_min / qty_max only for heart_rate; heart-rate metrics within 20–250 bpm and min <= avg <= max.
alter table health_metrics drop constraint if exists health_metrics_values;
alter table health_metrics add constraint health_metrics_values check (
  qty between -1e9 and 1e9
  and (name = 'heart_rate' or (qty_min is null and qty_max is null))
  and (name not in ('heart_rate', 'resting_heart_rate', 'walking_heart_rate_average')
       or (qty between 20 and 250
           and coalesce(qty_min, qty) between 20 and 250
           and coalesce(qty_max, qty) between 20 and 250
           and coalesce(qty_min, qty) <= qty and qty <= coalesce(qty_max, qty)))
);

-- One row per night and source, as summarised by HAE (Summarize Data = on): hours per stage + start / end.
-- local_date = the day HAE labels the summary with. Re-sending replaces the row (upsert), never adds.
create table if not exists health_sleep (
  id bigserial primary key,
  local_date date not null,
  source text not null default '',
  total_sleep_h double precision,
  asleep_h double precision,                 -- asleep without a recorded stage
  core_h double precision,
  deep_h double precision,
  rem_h double precision,
  awake_h double precision,
  in_bed_h double precision,
  sleep_start timestamptz,
  sleep_end timestamptz,
  in_bed_start timestamptz,
  in_bed_end timestamptz,
  first_received_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint health_sleep_key unique (local_date, source),
  constraint health_sleep_hours check (
    coalesce(total_sleep_h, 0) between 0 and 24 and coalesce(asleep_h, 0) between 0 and 24
    and coalesce(core_h, 0) between 0 and 24 and coalesce(deep_h, 0) between 0 and 24
    and coalesce(rem_h, 0) between 0 and 24 and coalesce(awake_h, 0) between 0 and 24
    and coalesce(in_bed_h, 0) between 0 and 24)
);

create index if not exists health_sleep_local_date_idx on health_sleep (local_date);

alter table health_ingest_runs add column if not exists sleep_received integer not null default 0;
alter table health_ingest_runs add column if not exists sleep_inserted integer not null default 0;
alter table health_ingest_runs add column if not exists sleep_updated integer not null default 0;
