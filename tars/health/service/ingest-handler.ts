import type { Pool } from "pg";

import { bearerFailure, isAuthorizedBearer } from "../auth";
import { parseHealthPayload, PayloadShapeError } from "../parse";
import { storeHealthPayload } from "../store";
import type { FixedWindowLimiter } from "./rate-limit";

/**
 * Framework-agnostic ingest handler for the standalone TARS Health service on hz (DEC-012 D1 = B).
 * Receives the Health Auto Export (iOS) REST API automation, JSON format.
 *
 * Security: fail closed without token hashes; per-IP limit on failed auth; global request limit;
 * body size cap enforced on the stream; logs carry fixed event names and counts only (never the payload,
 * never the token, never a database error message, which can quote SQL parameters).
 */

export const MAX_BODY_BYTES = 4_000_000; // HAE "Batch Requests" splits bigger exports

export type IngestRequest = {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  remoteIp: string;
  body: AsyncIterable<Uint8Array>;
};

export type IngestResponse = { status: number; body: Record<string, unknown> };

export type LogFn = (event: string, fields?: Record<string, string | number | boolean>) => void;

export type IngestDeps = {
  pool: Pool;
  tokenHashes: Buffer[];
  authFailures: FixedWindowLimiter; // per IP, counts failed auth
  requests: FixedWindowLimiter; // global, counts authorized requests
  log: LogFn;
  now?: () => number;
};

export const INGEST_PATH = "/ingest";

class BodyTooLargeError extends Error {}

function header(req: IngestRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function readBodyCapped(body: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function handleIngest(req: IngestRequest, deps: IngestDeps): Promise<IngestResponse> {
  const now = (deps.now ?? Date.now)();
  if (req.path !== INGEST_PATH) return { status: 404, body: { error: "not_found" } };
  if (req.method !== "POST") return { status: 405, body: { error: "method_not_allowed" } };
  if (deps.tokenHashes.length === 0) {
    deps.log("ingest_disabled");
    return { status: 503, body: { error: "disabled" } };
  }
  if (deps.authFailures.blocked(req.remoteIp, now)) {
    deps.log("ingest_rate_limited", { reason: "auth_failures" });
    return { status: 429, body: { error: "too_many_requests" } };
  }
  if (!isAuthorizedBearer(header(req, "authorization"), deps.tokenHashes)) {
    deps.authFailures.hit(req.remoteIp, now);
    const failure = bearerFailure(header(req, "authorization"));
    deps.log("ingest_unauthorized", { reason: failure.reason, ...(failure.tokenLength === undefined ? {} : { length: failure.tokenLength }) });
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!deps.requests.hit("global", now)) {
    deps.log("ingest_rate_limited", { reason: "global" });
    return { status: 429, body: { error: "too_many_requests" } };
  }

  const tooLarge: IngestResponse = { status: 413, body: { error: "payload_too_large", hint: "enable Batch Requests in Health Auto Export" } };
  const declared = Number(header(req, "content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    deps.log("ingest_too_large");
    return tooLarge;
  }
  let text: string;
  try {
    text = await readBodyCapped(req.body);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      deps.log("ingest_too_large");
      return tooLarge;
    }
    deps.log("ingest_body_error");
    return { status: 400, body: { error: "bad_body" } };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    deps.log("ingest_invalid_json");
    return { status: 400, body: { error: "invalid_json" } };
  }

  let parsed;
  try {
    parsed = parseHealthPayload(json);
  } catch (error) {
    deps.log("ingest_invalid_payload");
    // PayloadShapeError messages are fixed strings written in parse.ts (no payload content).
    return { status: 400, body: { error: "invalid_payload", ...(error instanceof PayloadShapeError ? { detail: error.message } : {}) } };
  }

  // Summarized buckets are replaced, never added. "Since Last Sync" would overwrite a day's total with
  // a partial one, so it is flagged (header sent by HAE; value format not documented, hence a heuristic).
  const sinceLastSync = /since|last\s*sync/i.test((header(req, "automation-period") ?? "").slice(0, 40));
  const warnings = sinceLastSync
    ? ["automation-period looks like 'Since Last Sync': daily totals will be overwritten by partial values; use Default (previous day + today), not Today"]
    : [];

  try {
    const stored = await storeHealthPayload(deps.pool, parsed);
    const rejected = Object.values(parsed.rejected).reduce((n, v) => n + (v ?? 0), 0);
    deps.log("ingest_ok", {
      metrics: parsed.metrics.length,
      workouts: parsed.workouts.length,
      inserted: stored.metrics.inserted + stored.workouts.inserted,
      sleep: parsed.sleep.length,
      inserted_sleep: stored.sleep.inserted,
      updated: stored.metrics.updated + stored.sleep.updated + stored.workouts.updated,
      rejected,
      ignored: parsed.ignoredMetrics,
      // Names only (no values), sensitive categories left out (parse.ts): shows HAE metric names outside the allowlist.
      ignored_names: parsed.ignoredNames.join(",").slice(0, 1000),
      since_last_sync: sinceLastSync,
    });
    return {
      status: 200,
      body: {
        ok: true,
        ...stored,
        rejected: parsed.rejected,
        ignoredMetrics: parsed.ignoredMetrics,
        ignoredNames: parsed.ignoredNames,
        duplicatesCollapsed: parsed.duplicatesCollapsed,
        warnings,
      },
    };
  } catch (error) {
    const code = String((error as { code?: unknown }).code ?? "unknown").slice(0, 10);
    deps.log("ingest_store_failed", { code });
    return { status: 500, body: { error: "store_failed" } };
  }
}
