import { createServer, type IncomingMessage, type Server } from "node:http";

import { parseTokenHashes } from "../auth";
import { createHealthPool } from "../db/pool";
import { handleIngest, type IngestDeps } from "./ingest-handler";
import { jsonLog } from "./log";
import { FixedWindowLimiter } from "./rate-limit";

/**
 * TARS Health ingest service (hz). Listens on 127.0.0.1 only; Caddy terminates TLS and proxies
 * https://<subdomain>/ingest here. Env (from /etc/tars-health/env, root 600, loaded by systemd):
 *   TARS_HEALTH_INGEST_DATABASE_URL   role tars_health_ingest (insert/update only)
 *   TARS_HEALTH_INGEST_TOKEN_SHA256   comma separated SHA-256 hex of accepted tokens; empty = disabled (503)
 *   TARS_HEALTH_PORT                  default 8787
 */

/** Caddy replaces X-Forwarded-For with the real client IP (untrusted incoming values are dropped). */
function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return (first || req.socket.remoteAddress || "unknown").slice(0, 64);
}

export function createIngestServer(deps: IngestDeps): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    handleIngest({ method: req.method ?? "GET", path, headers: req.headers, remoteIp: clientIp(req), body: req }, deps)
      .catch(() => {
        deps.log("ingest_unhandled_error");
        return { status: 500, body: { error: "internal" } };
      })
      .then((result) => {
        const payload = JSON.stringify(result.body);
        res.writeHead(result.status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(payload),
          // Stop reading a rejected upload: close the connection instead of draining it.
          ...(result.status >= 400 ? { connection: "close" } : {}),
        });
        res.end(payload);
      });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  return server;
}

export function startIngestService(): void {
  const port = Number(process.env.TARS_HEALTH_PORT ?? 8787);
  const deps: IngestDeps = {
    pool: createHealthPool(process.env.TARS_HEALTH_INGEST_DATABASE_URL),
    tokenHashes: parseTokenHashes(process.env.TARS_HEALTH_INGEST_TOKEN_SHA256),
    authFailures: new FixedWindowLimiter(10, 15 * 60_000),
    requests: new FixedWindowLimiter(120, 60 * 60_000),
    log: jsonLog,
  };
  const server = createIngestServer(deps);
  server.listen(port, "127.0.0.1", () => jsonLog("ingest_listening", { port, token_hashes: deps.tokenHashes.length }));
  const stop = () => server.close(() => void deps.pool.end().finally(() => process.exit(0)));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
