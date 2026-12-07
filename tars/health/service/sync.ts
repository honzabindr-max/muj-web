import type { Pool } from "pg";

import { createHealthPool } from "../db/pool";
import { clearPage, NotionSyncError, replacePageContent, type FetchLike } from "../notion";
import { renderHealthPage } from "../render";
import { bodySummary, DEFAULT_MAX_AGE_HOURS, freshness, lastWorkouts, pragueToday, strengthRhythmEvidence, weekSummary } from "../summary";
import type { LogFn } from "./ingest-handler";
import { jsonLog } from "./log";

/**
 * One-way sync hz Postgres → one Notion page (DEC-012 D2). Runs from a systemd timer before Ranní brief
 * and before Nedělní debrief. Env (/etc/tars-health/sync.env, root 600):
 *   TARS_HEALTH_SYNC_DATABASE_URL   role tars_health_sync (select on data, insert on health_sync_runs)
 *   TARS_HEALTH_NOTION_TOKEN        Notion internal integration shared with the one page only
 *   TARS_HEALTH_NOTION_PAGE_ID      the page "🩺 Zdraví — Apple Health"
 *   TARS_HEALTH_STRENGTH_TARGET     rhythm target per week (Mapa života 🏋️ Tělo), default 3
 *   TARS_HEALTH_PAGE_WORKOUT_DETAILS  "1" = show kcal + heart rate on the page; default off (DEC-012 re-gate)
 */

export type SyncDeps = {
  pool: Pool;
  notion: { token: string; pageId: string; fetch?: FetchLike; sleep?: (ms: number) => Promise<void> };
  strengthTarget: number;
  maxAgeHours?: number;
  workoutDetails?: boolean;
  now: Date;
  log: LogFn;
};

export async function runSync(deps: SyncDeps): Promise<{ ok: boolean; errorCode?: string }> {
  const maxAgeHours = deps.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  let errorCode: string | undefined;
  try {
    const today = pragueToday(deps.now);
    // One read-only REPEATABLE READ snapshot: an ingest committing between the queries must not mix old summary
    // with new freshness / workouts on the page.
    const client = await deps.pool.connect();
    let snapshot: { summary: Awaited<ReturnType<typeof weekSummary>>; body: Awaited<ReturnType<typeof bodySummary>>; workouts: Awaited<ReturnType<typeof lastWorkouts>>; fresh: Awaited<ReturnType<typeof freshness>> };
    try {
      await client.query("begin isolation level repeatable read read only");
      snapshot = {
        summary: await weekSummary(client, today),
        body: await bodySummary(client, today),
        workouts: await lastWorkouts(client, 5),
        fresh: await freshness(client, deps.now, maxAgeHours),
      };
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const summary = snapshot.summary;
    const blocks = renderHealthPage({
      summary,
      workouts: snapshot.workouts,
      freshness: snapshot.fresh,
      rhythm: strengthRhythmEvidence(summary, deps.strengthTarget),
      syncedAt: deps.now.toISOString(),
      maxAgeHours,
      workoutDetails: deps.workoutDetails ?? false,
      body: snapshot.body,
    });
    const result = await replacePageContent(deps.notion, blocks);
    deps.log("sync_ok", { appended: result.appended, deleted: result.deleted });
  } catch (error) {
    errorCode =
      error instanceof NotionSyncError ? error.code : `db_${String((error as { code?: unknown }).code ?? "unknown").slice(0, 10)}`;
    deps.log("sync_failed", { code: errorCode });
  }
  await deps.pool
    .query("insert into health_sync_runs (ok, error_code) values ($1, $2)", [errorCode === undefined, errorCode ?? null])
    .catch(() => deps.log("sync_run_record_failed"));
  return errorCode === undefined ? { ok: true } : { ok: false, errorCode };
}

function notionEnv() {
  const token = process.env.TARS_HEALTH_NOTION_TOKEN;
  const pageId = process.env.TARS_HEALTH_NOTION_PAGE_ID;
  if (!token || !pageId) throw new Error("TARS_HEALTH_NOTION_TOKEN / TARS_HEALTH_NOTION_PAGE_ID not set");
  return { token, pageId };
}

export async function startSync(): Promise<number> {
  const pool = createHealthPool(process.env.TARS_HEALTH_SYNC_DATABASE_URL, 1);
  try {
    const target = Number(process.env.TARS_HEALTH_STRENGTH_TARGET ?? 3);
    const result = await runSync({
      pool,
      notion: notionEnv(),
      strengthTarget: Number.isFinite(target) && target > 0 ? target : 3,
      workoutDetails: process.env.TARS_HEALTH_PAGE_WORKOUT_DETAILS === "1",
      now: new Date(),
      log: jsonLog,
    });
    return result.ok ? 0 : 1;
  } finally {
    await pool.end();
  }
}

/** Decommission helper: replace the page body with one line. Used by deploy/decommission.sh. */
export async function startClearPage(): Promise<number> {
  try {
    const result = await clearPage(
      notionEnv(),
      "TARS Health je vypnuté. Data z Apple Health byla smazána, tato stránka nic neobsahuje. Nečíst jako nulu.",
    );
    jsonLog("notion_cleared", { deleted: result.deleted });
    return 0;
  } catch (error) {
    jsonLog("notion_clear_failed", { code: error instanceof NotionSyncError ? error.code : "unknown" });
    return 1;
  }
}
