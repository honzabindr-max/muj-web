import type { Pool, PoolClient } from "pg";

import type { MetricRow, ParsedPayload, WorkoutRow } from "./parse";

export type UpsertCounts = { inserted: number; updated: number; unchanged: number };

export type IngestResult = { metrics: UpsertCounts; workouts: UpsertCounts };

const CHUNK = 2_000;

/**
 * Idempotent upsert. Key: metrics (name, local_ts, source) = name + date as written by the device + source,
 * workouts (id). The upsert replaces values, it never adds: with Summarize Data a row is a whole time bucket,
 * so the HAE date range must re-send whole buckets (Default: previous day + today), never "Since Last Sync" (DEC-012).
 * A re-sent identical row is a no-op (`unchanged`); `updated_at` moves only when a value changed.
 * Both tables and the ingest run row are written in one transaction: a batch is stored whole or not at all.
 */
const METRICS_SQL = `
  with input as (
    select * from jsonb_to_recordset($1::jsonb) as x(
      name text, metric_date timestamptz, local_ts timestamp, local_date date, source text, units text, qty float8)
  )
  insert into health_metrics as t (name, metric_date, local_ts, local_date, source, units, qty)
  select name, metric_date, local_ts, local_date, source, units, qty from input
  on conflict on constraint health_metrics_key do update set
    metric_date = excluded.metric_date, local_date = excluded.local_date, units = excluded.units,
    qty = excluded.qty, updated_at = now()
  where (t.metric_date, t.local_date, t.units, t.qty)
    is distinct from (excluded.metric_date, excluded.local_date, excluded.units, excluded.qty)
  returning (xmax = 0) as inserted`;

const WORKOUTS_SQL = `
  with input as (
    select * from jsonb_to_recordset($1::jsonb) as x(
      id text, workout_type text, start_at timestamptz, end_at timestamptz, prague_date date,
      duration_s float8, distance_m float8, active_kcal float8, avg_hr float8, max_hr float8)
  )
  insert into health_workouts as t (id, workout_type, start_at, end_at, prague_date, duration_s, distance_m,
    active_kcal, avg_hr, max_hr)
  select id, workout_type, start_at, end_at, prague_date, duration_s, distance_m, active_kcal, avg_hr, max_hr from input
  on conflict (id) do update set
    workout_type = excluded.workout_type, start_at = excluded.start_at, end_at = excluded.end_at,
    prague_date = excluded.prague_date, duration_s = excluded.duration_s, distance_m = excluded.distance_m,
    active_kcal = excluded.active_kcal, avg_hr = excluded.avg_hr, max_hr = excluded.max_hr, updated_at = now()
  where (t.workout_type, t.start_at, t.end_at, t.prague_date, t.duration_s, t.distance_m, t.active_kcal, t.avg_hr, t.max_hr)
    is distinct from (excluded.workout_type, excluded.start_at, excluded.end_at, excluded.prague_date,
         excluded.duration_s, excluded.distance_m, excluded.active_kcal, excluded.avg_hr, excluded.max_hr)
  returning (xmax = 0) as inserted`;

const RUN_SQL = `
  insert into health_ingest_runs (metrics_received, workouts_received, metrics_inserted, metrics_updated,
    workouts_inserted, workouts_updated, rejected, ignored_metrics, max_local_date, metrics_present, workouts_present)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

async function upsertChunks<T>(client: PoolClient, sql: string, rows: T[]): Promise<UpsertCounts> {
  const counts: UpsertCounts = { inserted: 0, updated: 0, unchanged: 0 };
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const result = await client.query<{ inserted: boolean }>(sql, [JSON.stringify(chunk)]);
    const inserted = result.rows.filter((r) => r.inserted).length;
    counts.inserted += inserted;
    counts.updated += result.rows.length - inserted;
    counts.unchanged += chunk.length - result.rows.length;
  }
  return counts;
}

function newestDay(rows: MetricRow[]): string | null {
  let max: string | null = null;
  for (const row of rows) if (max === null || row.local_date > max) max = row.local_date;
  return max;
}

export async function storeHealthPayload(pool: Pool, parsed: ParsedPayload): Promise<IngestResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const metrics = await upsertChunks<MetricRow>(client, METRICS_SQL, parsed.metrics);
    const workouts = await upsertChunks<WorkoutRow>(client, WORKOUTS_SQL, parsed.workouts);
    const rejected = Object.values(parsed.rejected).reduce((n, v) => n + (v ?? 0), 0);
    await client.query(RUN_SQL, [
      parsed.metrics.length,
      parsed.workouts.length,
      metrics.inserted,
      metrics.updated,
      workouts.inserted,
      workouts.updated,
      rejected,
      parsed.ignoredMetrics,
      newestDay(parsed.metrics),
      parsed.present.metrics,
      parsed.present.workouts,
    ]);
    await client.query("commit");
    return { metrics, workouts };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Deletes every stored health row and run log (decommission / owner request). Returns deleted row counts. */
export async function purgeHealthData(pool: Pool): Promise<Record<string, number>> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const counts: Record<string, number> = {};
    for (const table of ["health_metrics", "health_workouts", "health_ingest_runs", "health_sync_runs"]) {
      const result = await client.query(`select count(*)::int as n from ${table}`);
      counts[table] = result.rows[0].n;
    }
    // TRUNCATE replaces the table files (DELETE would leave dead tuples on disk until vacuum).
    await client.query("truncate health_metrics, health_workouts, health_ingest_runs, health_sync_runs");
    await client.query("commit");
    return counts;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
