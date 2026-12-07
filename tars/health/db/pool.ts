import { Pool } from "pg";

/**
 * Creates a small pool for the TARS Health service. An idle client closed by the server (restart, idle timeout)
 * must not crash the process; only the error code is logged, never a message (it may quote SQL parameters).
 */
export function createHealthPool(connectionString: string | undefined, max = 3): Pool {
  if (!connectionString) throw new Error("database URL is not set");
  const pool = new Pool({ connectionString, max, application_name: "tars-health" });
  pool.on("error", (error) => {
    console.error(JSON.stringify({ event: "pg_idle_error", code: (error as { code?: string }).code ?? "unknown" }));
  });
  return pool;
}
