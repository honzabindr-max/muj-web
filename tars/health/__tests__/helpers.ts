import { readFileSync } from "node:fs";
import path from "node:path";

import { Client, Pool } from "pg";

import { runMigrations } from "../db/migrate";

// CI (.github/workflows/h2-tests.yml) sets the shared Postgres service URL under the other suites' names.
const ADMIN_URL =
  process.env.TARS_HEALTH_TEST_ADMIN_DATABASE_URL ??
  process.env.SAM_BYT_TEST_ADMIN_DATABASE_URL ??
  process.env.H2_TEST_ADMIN_DATABASE_URL ??
  "postgres://localhost:5432/postgres";

/** Each test file gets its own fresh database (same pattern as sam-byt/__tests__/helpers.ts). */
function assertSafeTestDbName(dbName: string): void {
  if (!/^tars_health_test_[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`Unsafe test database name: ${dbName}`);
  }
}

export function buildTestConnectionString(dbName: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  return url.toString();
}

export async function createTestDatabase(dbName: string): Promise<Pool> {
  assertSafeTestDbName(dbName);
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${dbName}`);
  await admin.query(`create database ${dbName}`);
  await admin.end();

  const pool = new Pool({ connectionString: buildTestConnectionString(dbName) });
  await runMigrations(pool, path.join(__dirname, "..", "db", "migrations"));
  return pool;
}

export async function dropTestDatabase(pool: Pool, dbName: string): Promise<void> {
  assertSafeTestDbName(dbName);
  await pool.end();
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${dbName} with (force)`);
  await admin.end();
}

export function loadFixture(name = "sample-v2.json"): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8")) as Record<string, unknown>;
}
