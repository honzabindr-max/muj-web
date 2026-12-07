import type { Pool, PoolClient } from "pg";

/** A pool or one client inside a transaction (the sync reads everything from one snapshot). */
export type Db = Pool | PoolClient;

import { toMetres } from "./parse";

/**
 * Read side for the TARS area "🏋️ Tělo" (Mapa života). Answers "kolik jsem tento týden nachodil",
 * "poslední tréninky" and gives evidence for the neglect check (rhythm e.g. posilovna 3×/týden).
 *
 * This module never writes into TARS. The result is rendered onto one Notion page (DEC-012 D2) that TARS
 * modules only read. Per Planning OS §19 bod 5 a workout is only evidence for a ❓ návrh; the counter
 * `Tento týden` in Mapa života is still written by modul Plánovač after an explicit confirmation (D3 = a).
 *
 * Week = Monday–Sunday in Europe/Prague. Workouts are bucketed by the Prague day of their start instant.
 * Daily metric buckets use the day written by the device (equal to the Prague day while the phone is set to
 * Prague time; documented limitation when travelling).
 */

/** HealthKit workout names that count as "posilovna". */
export const STRENGTH_WORKOUT_TYPES: readonly string[] = ["Traditional Strength Training", "Functional Strength Training"];

/** A successful import older than this makes the page say "data zastaralá". */
export const DEFAULT_MAX_AGE_HOURS = 30;

export type DayMetrics = { day: string; steps: number | null; km: number | null };

export type WorkoutItem = {
  type: string;
  start: string; // ISO instant
  pragueDate: string;
  minutes: number;
  km: number | null;
  kcal: number | null;
  avgHr: number | null;
  maxHr: number | null;
};

export type WeekSummary = {
  weekStart: string; // Monday, YYYY-MM-DD (Prague)
  weekEnd: string; // Sunday
  today: string; // Prague
  days: DayMetrics[]; // Monday..min(today, Sunday); null = no data for that metric (not zero)
  daysElapsed: number;
  stepDays: number; // days with a step value
  kmDays: number; // days with a distance value
  steps: number; // sum over days with a step value
  walkingRunningKm: number; // sum over days with a distance value
  workouts: { type: string; count: number; minutes: number; km: number; kcal: number }[];
  strengthDays: string[]; // distinct Prague days with a strength workout (one day = one rhythm slot at most)
  duplicateWorkoutsMerged: number;
};

export type TypeFreshness = {
  lastAt: string | null; // ISO, last successful import that reported this data type
  ageHours: number | null;
  status: "fresh" | "stale" | "never";
};

/** Freshness per data type: HAE runs one automation per type, either one can die alone. */
export type Freshness = {
  metrics: TypeFreshness;
  workouts: TypeFreshness;
  lastIngestAt: string | null; // any import
  newestMetricDay: string | null;
};

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Monday of the ISO week that contains `isoDate`. */
export function mondayOf(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  const shift = (d.getUTCDay() + 6) % 7; // Monday = 0
  return addDays(isoDate, -shift);
}

const PRAGUE_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" });

/** Today's date in Europe/Prague as YYYY-MM-DD. */
export function pragueToday(now: Date): string {
  return PRAGUE_DAY.format(now);
}

type WorkoutDbRow = {
  id: string;
  workout_type: string;
  start_at: Date;
  end_at: Date;
  prague_date: string;
  duration_s: number;
  distance_m: number | null;
  active_kcal: number | null;
  avg_hr: number | null;
  max_hr: number | null;
};

const WORKOUT_COLUMNS = `id, workout_type, start_at, end_at, to_char(prague_date, 'YYYY-MM-DD') as prague_date, duration_s, distance_m,
  active_kcal, avg_hr, max_hr`;

/**
 * Watch and iPhone (or a third-party app) can record the same session twice with different ids.
 * Two workouts of the same type whose time ranges overlap count once; the longer one is kept.
 */
export function mergeOverlappingWorkouts<T extends { workout_type: string; start_at: Date; end_at: Date; duration_s: number }>(
  rows: T[],
): { kept: T[]; merged: number } {
  const sorted = [...rows].sort((a, b) => a.start_at.getTime() - b.start_at.getTime());
  const kept: T[] = [];
  let merged = 0;
  for (const row of sorted) {
    const clashIndex = kept.findIndex(
      (k) => k.workout_type === row.workout_type && row.start_at < k.end_at && k.start_at < row.end_at,
    );
    if (clashIndex === -1) {
      kept.push(row);
      continue;
    }
    merged += 1;
    if (row.duration_s > kept[clashIndex]!.duration_s) kept[clashIndex] = row;
  }
  return { kept, merged };
}

async function workoutsBetween(pool: Db, from: string, to: string): Promise<WorkoutDbRow[]> {
  const { rows } = await pool.query<WorkoutDbRow>(
    `select ${WORKOUT_COLUMNS} from health_workouts where prague_date between $1 and $2`,
    [from, to],
  );
  return rows;
}

export async function weekSummary(pool: Db, today: string): Promise<WeekSummary> {
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);
  const lastDay = today < sunday ? today : sunday;

  // Sum per (day, source, units); then per day take the largest source. Max instead of sum prevents double
  // counting when iPhone and Watch arrive as separate sources.
  const metricRows = await pool.query<{ name: string; local_date: string; source: string; units: string | null; total: number }>(
    `select name, to_char(local_date, 'YYYY-MM-DD') as local_date, source, units, sum(qty)::float8 as total
       from health_metrics
      where local_date between $1 and $2
      group by name, local_date, source, units`,
    [monday, lastDay],
  );
  const perDaySource = new Map<string, number>();
  for (const row of metricRows.rows) {
    const value = row.name === "walking_running_distance" ? toMetres(row.total, row.units) : row.total;
    if (value === null) continue;
    const key = `${row.name}|${row.local_date}|${row.source}`;
    perDaySource.set(key, (perDaySource.get(key) ?? 0) + value);
  }
  const perDay = new Map<string, number>();
  for (const [key, value] of perDaySource) {
    const [name, day] = key.split("|");
    const dayKey = `${name}|${day}`;
    perDay.set(dayKey, Math.max(perDay.get(dayKey) ?? 0, value));
  }

  const days: DayMetrics[] = [];
  for (let day = monday; day <= lastDay; day = addDays(day, 1)) {
    const steps = perDay.get(`step_count|${day}`);
    const metres = perDay.get(`walking_running_distance|${day}`);
    days.push({
      day,
      steps: steps === undefined ? null : Math.round(steps),
      km: metres === undefined ? null : Math.round((metres / 1000) * 10) / 10,
    });
  }

  // Merge duplicates before cutting to the week: a Watch record Sunday 23:55 and its iPhone copy Monday 00:01 must count
  // once, in the week of the record that is kept (same rule as lastWorkouts). One day of margin covers the overlap.
  const window = await workoutsBetween(pool, addDays(monday, -1), addDays(sunday, 1));
  // Up to the summary's day (lastDay), like the metrics: a report "as of" a past day must not count later workouts.
  const inWeek = (w: { prague_date: string }) => w.prague_date >= monday && w.prague_date <= lastDay;
  const kept = mergeOverlappingWorkouts(window).kept.filter(inWeek);
  const merged = window.filter(inWeek).length - kept.length; // records of this week dropped as duplicates
  const byType = new Map<string, { count: number; seconds: number; metres: number; kcal: number }>();
  for (const w of kept) {
    const t = byType.get(w.workout_type) ?? { count: 0, seconds: 0, metres: 0, kcal: 0 };
    t.count += 1;
    t.seconds += w.duration_s;
    t.metres += w.distance_m ?? 0;
    t.kcal += w.active_kcal ?? 0;
    byType.set(w.workout_type, t);
  }
  const strengthDays = [...new Set(kept.filter((w) => STRENGTH_WORKOUT_TYPES.includes(w.workout_type)).map((w) => w.prague_date))].sort();

  return {
    weekStart: monday,
    weekEnd: sunday,
    today,
    days,
    daysElapsed: days.length,
    stepDays: days.filter((d) => d.steps !== null).length,
    kmDays: days.filter((d) => d.km !== null).length,
    steps: days.reduce((n, d) => n + (d.steps ?? 0), 0),
    // Sum unrounded metres, round once (7 × 1,04 km = 7,3 km, not 7,0 km).
    walkingRunningKm: Math.round(days.reduce((n, d) => n + (perDay.get(`walking_running_distance|${d.day}`) ?? 0), 0) / 100) / 10,
    workouts: [...byType.entries()]
      .map(([type, t]) => ({
        type,
        count: t.count,
        minutes: Math.round(t.seconds / 60),
        km: Math.round((t.metres / 1000) * 10) / 10,
        kcal: Math.round(t.kcal),
      }))
      .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
    strengthDays,
    duplicateWorkoutsMerged: merged,
  };
}

/** Last `limit` workouts (overlapping duplicates merged), newest first. */
export async function lastWorkouts(pool: Db, limit = 5): Promise<WorkoutItem[]> {
  const n = Math.max(1, Math.min(limit, 50));
  // Duplicates are merged after reading, so read more rows until n + 1 merged workouts exist (the extra one
  // keeps the n-th stable) or the table is exhausted. Capped so a pathological table cannot read everything.
  let fetch = n * 3;
  let kept: WorkoutDbRow[] = [];
  for (;;) {
    const { rows } = await pool.query<WorkoutDbRow>(
      `select ${WORKOUT_COLUMNS} from health_workouts order by start_at desc, id limit $1`,
      [fetch],
    );
    kept = mergeOverlappingWorkouts(rows).kept;
    if (kept.length > n || rows.length < fetch || fetch >= 2000) break;
    fetch *= 2;
  }
  return kept
    .sort((a, b) => b.start_at.getTime() - a.start_at.getTime())
    .slice(0, n)
    .map((r) => ({
      type: r.workout_type,
      start: r.start_at.toISOString(),
      pragueDate: r.prague_date,
      minutes: Math.round(r.duration_s / 60),
      km: r.distance_m === null ? null : Math.round((r.distance_m / 1000) * 10) / 10,
      kcal: r.active_kcal === null ? null : Math.round(r.active_kcal),
      avgHr: r.avg_hr === null ? null : Math.round(r.avg_hr),
      maxHr: r.max_hr === null ? null : Math.round(r.max_hr),
    }));
}

function typeFreshness(last: Date | null, now: Date, maxAgeHours: number): TypeFreshness {
  if (!last) return { lastAt: null, ageHours: null, status: "never" };
  const ageHours = Math.round(((now.getTime() - last.getTime()) / 3_600_000) * 10) / 10;
  return { lastAt: last.toISOString(), ageHours, status: ageHours <= maxAgeHours ? "fresh" : "stale" };
}

export async function freshness(pool: Db, now: Date, maxAgeHours = DEFAULT_MAX_AGE_HOURS): Promise<Freshness> {
  const { rows } = await pool.query<{ any: Date | null; metrics: Date | null; workouts: Date | null; newest: string | null }>(
    `select (select max(received_at) from health_ingest_runs) as any,
            (select max(received_at) from health_ingest_runs where metrics_present) as metrics,
            (select max(received_at) from health_ingest_runs where workouts_present) as workouts,
            (select to_char(max(local_date), 'YYYY-MM-DD') from health_metrics) as newest`,
  );
  const row = rows[0];
  return {
    metrics: typeFreshness(row?.metrics ?? null, now, maxAgeHours),
    workouts: typeFreshness(row?.workouts ?? null, now, maxAgeHours),
    lastIngestAt: row?.any ? row.any.toISOString() : null,
    newestMetricDay: row?.newest ?? null,
  };
}

export type RhythmEvidence = { done: number; target: number; missing: number; met: boolean };

/** Evidence only. Target comes from Mapa života "Rytmus / týden" (🏋️ Tělo = 3). */
export function strengthRhythmEvidence(summary: WeekSummary, target: number): RhythmEvidence {
  const done = summary.strengthDays.length;
  return { done, target, missing: Math.max(0, Math.ceil(target) - done), met: done >= target };
}
