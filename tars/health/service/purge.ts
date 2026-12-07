import { createHealthPool } from "../db/pool";
import { purgeHealthData } from "../store";
import { jsonLog } from "./log";

/**
 * Decommission helper: deletes all TARS Health rows. Runs as the owner role
 * (TARS_HEALTH_ADMIN_DATABASE_URL, used only by deploy/decommission.sh). Prints counts only.
 */
export async function startPurge(): Promise<number> {
  const pool = createHealthPool(process.env.TARS_HEALTH_ADMIN_DATABASE_URL, 1);
  try {
    const counts = await purgeHealthData(pool);
    jsonLog("purge_ok", counts);
    return 0;
  } catch (error) {
    jsonLog("purge_failed", { code: String((error as { code?: unknown }).code ?? "unknown").slice(0, 10) });
    return 1;
  } finally {
    await pool.end();
  }
}
