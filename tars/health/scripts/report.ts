import { Pool } from "pg";

import { pageToText, renderHealthPage } from "../render";
import { DEFAULT_MAX_AGE_HOURS, freshness, lastWorkouts, pragueToday, strengthRhythmEvidence, weekSummary } from "../summary";

/**
 * Prints the same text the Notion page gets (local preview, read-only).
 * Usage: npx tsx tars/health/scripts/report.ts [YYYY-MM-DD] [strength target per week]
 * DB: TARS_HEALTH_DEV_DATABASE_URL, default local tars_health_dev.
 */
async function main() {
  const now = new Date();
  const day = process.argv[2] ?? pragueToday(now);
  const target = Number(process.argv[3] ?? "3"); // Mapa života 🏋️ Tělo "Rytmus / týden"
  const pool = new Pool({ connectionString: process.env.TARS_HEALTH_DEV_DATABASE_URL ?? "postgres://localhost:5432/tars_health_dev" });
  try {
    const summary = await weekSummary(pool, day);
    const blocks = renderHealthPage({
      summary,
      workouts: await lastWorkouts(pool, 5),
      freshness: await freshness(pool, now),
      rhythm: strengthRhythmEvidence(summary, target),
      syncedAt: now.toISOString(),
      maxAgeHours: DEFAULT_MAX_AGE_HOURS,
    });
    console.log(pageToText(blocks));
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error("report failed");
  process.exit(1);
});
