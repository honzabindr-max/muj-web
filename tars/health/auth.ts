import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Bearer token check for the ingest endpoint (DEC-012 D5).
 * The service never holds the token itself, only SHA-256 hashes of it (env TARS_HEALTH_INGEST_TOKEN_SHA256,
 * comma separated, so a new token can be added before the old one is removed = rotation without downtime).
 * The token is generated on the owner's Mac (deploy/new-token.sh), goes to the macOS Keychain and the clipboard,
 * and never passes through a chat, a log or the repo.
 */

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** Parses the env value. Invalid entries are dropped; an empty result means "ingest disabled" (fail closed). */
export function parseTokenHashes(value: string | undefined): Buffer[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => HEX_SHA256.test(s))
    .map((s) => Buffer.from(s, "hex"));
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Tokens shorter than this are refused before hashing (a generated token is 43 characters). */
export const MIN_TOKEN_LENGTH = 32;

export type BearerFailure = "missing" | "no_bearer_prefix" | "bad_length" | "unknown_token";

/**
 * Why a header was refused, for the log (GO 11 diagnosis). Never the value: only a reason code and the length of the
 * part after "Bearer " (a generated token has 43 characters).
 */
export function bearerFailure(header: string | null | undefined): { reason: BearerFailure; tokenLength?: number } {
  if (!header || header.trim() === "") return { reason: "missing" };
  const match = /^Bearer[ ]+(\S+)$/.exec(header.trim());
  if (!match) return { reason: "no_bearer_prefix", tokenLength: Math.min(header.trim().length, 999) };
  const length = match[1]!.length;
  if (length < MIN_TOKEN_LENGTH || length > 512) return { reason: "bad_length", tokenLength: Math.min(length, 999) };
  return { reason: "unknown_token", tokenLength: length };
}

/**
 * Checks `Authorization: Bearer <token>` against every configured hash. All hashes are compared
 * (no early exit) with timingSafeEqual on equal-length digests.
 */
export function isAuthorizedBearer(header: string | null | undefined, hashes: Buffer[]): boolean {
  if (!header || hashes.length === 0) return false;
  const match = /^Bearer[ ]+(\S+)$/.exec(header.trim());
  if (!match || match[1]!.length < MIN_TOKEN_LENGTH || match[1]!.length > 512) return false;
  const given = createHash("sha256").update(match[1]!).digest();
  let ok = false;
  for (const hash of hashes) if (timingSafeEqual(given, hash)) ok = true;
  return ok;
}
