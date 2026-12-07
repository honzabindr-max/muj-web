import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { parseTokenHashes, sha256Hex } from "../auth";
import { MAX_BODY_BYTES, type IngestDeps } from "../service/ingest-handler";
import { jsonLog } from "../service/log";
import { FixedWindowLimiter } from "../service/rate-limit";
import { createIngestServer } from "../service/server";
import { runSync } from "../service/sync";
import type { FetchLike } from "../notion";
import { parseHealthPayload } from "../parse";
import { storeHealthPayload } from "../store";
import { createTestDatabase, dropTestDatabase, loadFixture } from "./helpers";

const DB_NAME = "tars_health_test_service";

// Synthetic test tokens (not secrets): random-looking, long enough.
const TOKEN = "test-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ROTATED = "test-token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
// A marker inside the payload: it must never appear in any log line.
const MARKER = "LEAKCHECK-7f3a91";

// DEC-012 D4a: distinctive synthetic workout values; they must never reach logs, nor the Notion page by default.
// Czech number format puts a (narrow) no-break space into 4 322, so kcal is matched with \s?.
const D4A_VALUES = [/4\s?32[12]/, /133[.,]7/, /\b134\b/, /177[.,]7/, /\b178\b/];
const d4aWorkout = () => ({
  data: { workouts: [{
    id: "D4A-SYNTHETIC-0001", name: "Traditional Strength Training",
    start: "2026-12-05 18:00:00 +0100", end: "2026-12-05 19:00:00 +0100",
    activeEnergyBurned: { qty: 4321.9, units: "kcal" },
    avgHeartRate: { qty: 133.7, units: "bpm" }, maxHeartRate: { qty: 177.7, units: "bpm" },
  }] },
});

describe("ingest service (node:http + real Postgres)", () => {
  let pool: Pool;
  let server: Server;
  let url: string;
  let deps: IngestDeps;
  const logged: string[] = [];
  const spies: ReturnType<typeof vi.spyOn>[] = [];

  beforeAll(async () => {
    pool = await createTestDatabase(DB_NAME);
  });
  afterAll(async () => {
    await dropTestDatabase(pool, DB_NAME);
  });

  beforeEach(async () => {
    logged.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" "))));
    }
    deps = {
      pool,
      tokenHashes: parseTokenHashes(`${sha256Hex(TOKEN)}, ${sha256Hex(ROTATED)}`),
      authFailures: new FixedWindowLimiter(3, 60_000),
      requests: new FixedWindowLimiter(100, 60_000),
      log: jsonLog,
    };
    server = createIngestServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ingest`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  const post = (body: string, token: string | null = TOKEN, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body,
    });

  function payloadWithMarker(): string {
    const p = loadFixture() as { data: { metrics: { data: { source: string }[] }[]; workouts: { name: string }[] } };
    p.data.metrics[0]!.data[0]!.source = `iPhone ${MARKER}`;
    p.data.workouts[0]!.name = `Traditional Strength Training ${MARKER}`;
    return JSON.stringify(p);
  }

  function expectNoLeak(): void {
    const all = logged.join("\n");
    expect(all).not.toContain(MARKER);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(ROTATED);
    expect(all).not.toContain(sha256Hex(TOKEN));
  }

  it("stores a valid payload, is idempotent, and logs counts only", async () => {
    const first = await post(payloadWithMarker());
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, metrics: { inserted: 8 }, sleep: { inserted: 1 }, workouts: { inserted: 3 }, ignoredMetrics: 0 });
    const second = await post(payloadWithMarker());
    expect(await second.json()).toMatchObject({ metrics: { inserted: 0, unchanged: 8 }, sleep: { unchanged: 1 }, workouts: { inserted: 0, unchanged: 3 } });
    expect(logged.some((l) => l.includes('"event":"ingest_ok"'))).toBe(true);
    expectNoLeak();
  });

  it("D4a: stores kcal and heart rate but never writes them to the logs", async () => {
    const res = await post(JSON.stringify(d4aWorkout()));
    expect(res.status).toBe(200);
    const row = await pool.query("select active_kcal, avg_hr, max_hr from health_workouts where id = 'D4A-SYNTHETIC-0001'");
    expect(row.rows[0]).toEqual({ active_kcal: 4321.9, avg_hr: 133.7, max_hr: 177.7 });
    const all = logged.join("\n");
    for (const v of D4A_VALUES) expect(all).not.toMatch(v);
  });

  it("accepts the rotated token (two hashes configured)", async () => {
    expect((await post(JSON.stringify({ data: {} }), ROTATED)).status).toBe(200);
  });

  it("rejects missing or wrong token with 401, then 429 after repeated failures from one IP", async () => {
    expect((await post("{}", null)).status).toBe(401);
    expect((await post("{}", "x".repeat(40))).status).toBe(401);
    expect((await post("{}", `${TOKEN}x`)).status).toBe(401);
    expect((await post(payloadWithMarker(), TOKEN)).status).toBe(429); // blocked even with the right token
    expectNoLeak();
  });

  it("fails closed (503) without configured token hashes", async () => {
    deps.tokenHashes = [];
    expect((await post("{}")).status).toBe(503);
  });

  it("returns 404 for other paths and 405 for other methods", async () => {
    expect((await fetch(url.replace("/ingest", "/"), { method: "POST" })).status).toBe(404);
    expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
  });

  it("returns 400 for invalid JSON and shape without echoing the body", async () => {
    const bad = await post(`{"data": ${MARKER}`);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).not.toContain(MARKER);
    const shape = await post(JSON.stringify({ nope: MARKER }));
    expect(shape.status).toBe(400);
    expectNoLeak();
  });

  /** The server answers 413 and closes the socket; the client may see that as 413 or as EPIPE/reset mid-upload. */
  async function expectRejectedTooLarge(request: Promise<Response>): Promise<void> {
    const status = await request.then((r) => r.status).catch(() => "connection_closed");
    expect([413, "connection_closed"]).toContain(status);
    expect(logged.some((l) => l.includes('"event":"ingest_too_large"'))).toBe(true);
  }

  it("rejects an oversized body (declared length) without reading it", async () => {
    await expectRejectedTooLarge(post("x".repeat(MAX_BODY_BYTES + 10)));
    const count = (await pool.query("select count(*)::int n from health_ingest_runs")).rows[0].n;
    expect(count).toBeGreaterThan(0); // earlier runs only; nothing new was stored
  });

  it("rejects an oversized chunked body without content-length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("y".repeat(1_000_000));
        for (let i = 0; i < 6; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    const chunked = fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await expectRejectedTooLarge(chunked);
  });

  it("enforces the global request limit", async () => {
    deps.requests = new FixedWindowLimiter(1, 60_000);
    expect((await post(JSON.stringify({ data: {} }))).status).toBe(200);
    expect((await post(JSON.stringify({ data: {} }))).status).toBe(429);
  });

  it("D6: logs ignored metric names without values and never a sensitive name", async () => {
    const res = await post(JSON.stringify({ data: { metrics: [
      { name: "body_mass", data: [{ date: "2026-12-04 00:00:00 +0100", qty: 81.234 }] },
      { name: "sexual_activity", data: [{ date: "2026-12-04 00:00:00 +0100", qty: 1 }] },
    ] } }));
    expect(await res.json()).toMatchObject({ ignoredMetrics: 2, ignoredNames: ["body_mass"] });
    const line = logged.find((l) => l.includes("body_mass"))!;
    expect(line).toContain('"ignored_names":"body_mass"');
    expect(logged.join("\n")).not.toContain("sexual");
    expect(logged.join("\n")).not.toContain("81.234");
  });

  it("logs why a header was refused (reason + length), never the value", async () => {
    const wrong = "x".repeat(43);
    await post("{}", null, { authorization: wrong }); // no "Bearer " prefix
    await post("{}", wrong); // unknown token
    await post("{}", "short");
    const lines = logged.filter((l) => l.includes("ingest_unauthorized"));
    expect(lines.some((l) => l.includes('"reason":"no_bearer_prefix"') && l.includes('"length":43'))).toBe(true);
    expect(lines.some((l) => l.includes('"reason":"unknown_token"') && l.includes('"length":43'))).toBe(true);
    expect(lines.some((l) => l.includes('"reason":"bad_length"') && l.includes('"length":5'))).toBe(true);
    expect(logged.join("\n")).not.toContain(wrong);
  });

  it("warns when the automation uses 'Since Last Sync'", async () => {
    const res = await post(JSON.stringify({ data: {} }), TOKEN, { "automation-period": "Since Last Sync" });
    expect((await res.json()).warnings).toHaveLength(1);
  });

  it("logs only an error code when the database fails, never the SQL parameters", async () => {
    const brokenPool = { connect: async () => { throw Object.assign(new Error(`boom ${MARKER}`), { code: "57P01" }); } } as unknown as Pool;
    deps.pool = brokenPool;
    const res = await post(payloadWithMarker());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "store_failed" });
    expect(logged.some((l) => l.includes('"code":"57P01"'))).toBe(true);
    expectNoLeak();
  });
});

describe("Notion sync", () => {
  let pool: Pool;
  const SYNC_DB = "tars_health_test_sync";
  beforeAll(async () => {
    pool = await createTestDatabase(SYNC_DB);
  });
  afterAll(async () => {
    await dropTestDatabase(pool, SYNC_DB);
  });

  type Call = { method: string; url: string; body?: unknown; headers: Record<string, string> };

  /** Stateful fake page: GET lists the current blocks, PATCH appends, DELETE removes. */
  function fakeNotion(
    failOn?: string,
    opts: { loseAppendResponses?: number } = {},
  ): { fetch: FetchLike; calls: Call[]; blocks: () => string[] } {
    const calls: Call[] = [];
    let blocks = ["old-1", "old-2"];
    let next = 0;
    let lose = opts.loseAppendResponses ?? 0;
    const fetch: FetchLike = async (url, init) => {
      calls.push({ method: init.method, url, headers: init.headers, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
      if (failOn && init.method === failOn) return { ok: false, status: 502, json: async () => ({ message: `upstream ${MARKER}` }) };
      if (init.method === "GET") return { ok: true, status: 200, json: async () => ({ results: blocks.map((id) => ({ id })), has_more: false }) };
      if (init.method === "PATCH") {
        const children = (JSON.parse(init.body!) as { children: unknown[] }).children;
        blocks = [...blocks, ...children.map(() => `new-${(next += 1)}`)];
        if (lose > 0) {
          lose -= 1;
          throw new Error("socket hang up"); // Notion applied the append, the response was lost
        }
      }
      if (init.method === "DELETE") blocks = blocks.filter((id) => !url.endsWith(`/blocks/${id}`));
      return { ok: true, status: 200, json: async () => ({}) };
    };
    return { fetch, calls, blocks: () => blocks };
  }

  const PAGE = "36e0ae49f50781939999000000000001";

  it("appends the new page body before deleting the old blocks and records the run", async () => {
    await storeHealthPayload(pool, parseHealthPayload(loadFixture()));
    const notion = fakeNotion();
    const logs: string[] = [];
    const result = await runSync({
      pool,
      notion: { token: "test-notion-token", pageId: PAGE, fetch: notion.fetch },
      strengthTarget: 3,
      now: new Date(),
      log: (event, fields) => void logs.push(JSON.stringify({ event, ...fields })),
    });
    expect(result).toEqual({ ok: true });
    expect(notion.calls.map((c) => c.method)).toEqual(["GET", "PATCH", "GET", "DELETE", "DELETE"]);
    expect(notion.calls[0]!.headers["Notion-Version"]).toBeTruthy();
    const appended = (notion.calls[1]!.body as { children: unknown[] }).children.length;
    expect(notion.blocks()).toEqual(Array.from({ length: appended }, (_, i) => `new-${i + 1}`));
    const text = JSON.stringify(notion.calls[1]!.body);
    expect(text).toContain("metriky z hodinek (kroky, spánek, tep…): čerstvá");
    expect(text).toContain("Tělo a spánek (týdenní průměry)");
    expect(text).toContain("ne zdravotní hodnocení ani diagnóza");
    expect(text).toContain("tréninky: čerstvá");
    expect(text).toContain("Posilovna podle Apple Health");
    expect(text).toContain("Období:");
    expect(text).toContain("Poslední úspěšný import");
    expect(text).toContain("Poslední synchronizace stránky");
    expect(text).toContain("Posledních 5 tréninků");
    const runs = await pool.query("select ok, error_code from health_sync_runs");
    expect(runs.rows).toEqual([{ ok: true, error_code: null }]);
  });

  it("on a Notion failure keeps the old content, records an error code and logs no response body", async () => {
    const notion = fakeNotion("PATCH");
    const logs: string[] = [];
    const result = await runSync({
      pool,
      notion: { token: "test-notion-token", pageId: PAGE, fetch: notion.fetch, sleep: async () => undefined },
      strengthTarget: 3,
      now: new Date(),
      log: (event, fields) => void logs.push(JSON.stringify({ event, ...fields })),
    });
    expect(result).toEqual({ ok: false, errorCode: "notion_http_502" });
    expect(notion.calls.filter((c) => c.method === "PATCH")).toHaveLength(4); // retried, then gave up
    expect(notion.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(logs.join("\n")).not.toContain(MARKER);
    expect(logs.join("\n")).not.toContain("test-notion-token");
    const last = await pool.query("select ok, error_code from health_sync_runs order by id desc limit 1");
    expect(last.rows[0]).toEqual({ ok: false, error_code: "notion_http_502" });
  });

  it("reads summary, workouts and freshness from one read-only REPEATABLE READ snapshot", async () => {
    const seen: string[] = [];
    const realConnect = pool.connect.bind(pool) as (cb?: unknown) => Promise<import("pg").PoolClient> | undefined;
    // pool.query() calls connect(callback) internally: pass that through untouched, wrap only the promise form.
    const spy = vi.spyOn(pool, "connect").mockImplementation(((cb?: unknown) => {
      if (typeof cb === "function") return realConnect(cb);
      return wrap();
    }) as never);
    const wrap = async () => {
      const client = (await realConnect())!;
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        if (typeof args[0] === "string") seen.push(args[0].trim().split(/\s+/).slice(0, 5).join(" ").toLowerCase());
        return original(...args);
      };
      return client;
    };
    try {
      const result = await runSync({
        pool, notion: { token: "t", pageId: PAGE, fetch: fakeNotion().fetch }, strengthTarget: 3, now: new Date(), log: () => undefined,
      });
      expect(result).toEqual({ ok: true });
    } finally {
      spy.mockRestore();
    }
    expect(seen[0]).toBe("begin isolation level repeatable read");
    const end = seen.indexOf("commit");
    expect(end).toBeGreaterThan(0);
    expect(seen.slice(1, end).every((q) => q.startsWith("select"))).toBe(true);
    expect(end - 1).toBeGreaterThanOrEqual(3); // summary, workouts, freshness all inside the snapshot
  });

  it("a lost append response (append applied, retried) leaves exactly one copy of the new body", async () => {
    const notion = fakeNotion(undefined, { loseAppendResponses: 1 });
    const result = await runSync({
      pool,
      notion: { token: "t", pageId: PAGE, fetch: notion.fetch, sleep: async () => undefined },
      strengthTarget: 3,
      now: new Date(),
      log: () => undefined,
    });
    expect(result).toEqual({ ok: true });
    const appends = notion.calls.filter((c) => c.method === "PATCH");
    expect(appends).toHaveLength(2); // retried once
    const n = (appends[0]!.body as { children: unknown[] }).children.length;
    expect(notion.blocks()).toEqual(Array.from({ length: n }, (_, i) => `new-${n + i + 1}`)); // only the second copy
  });

  it("retries when the connection drops while reading a successful response body", async () => {
    const notion = fakeNotion();
    let cut = false;
    const fetch: FetchLike = async (url, init) => {
      const response = await notion.fetch(url, init);
      if (init.method === "PATCH" && !cut) {
        cut = true;
        return { ...response, json: async () => { throw new Error("terminated"); } };
      }
      return response;
    };
    const result = await runSync({ pool, notion: { token: "t", pageId: PAGE, fetch, sleep: async () => undefined }, strengthTarget: 3, now: new Date(), log: () => undefined });
    expect(result).toEqual({ ok: true });
    const appends = notion.calls.filter((c) => c.method === "PATCH");
    expect(appends).toHaveLength(2);
    const n = (appends[0]!.body as { children: unknown[] }).children.length;
    expect(notion.blocks()).toHaveLength(n); // the duplicate copy was cleaned up
  });

  it("retries Notion 429 with Retry-After and finishes the replace", async () => {
    const calls: string[] = [];
    let failed = false;
    const sleeps: number[] = [];
    const notion = fakeNotion();
    const fetch: FetchLike = async (url, init) => {
      calls.push(init.method);
      if (init.method === "DELETE" && !failed) {
        failed = true;
        return { ok: false, status: 429, headers: { get: (n: string) => (n === "retry-after" ? "2" : null) }, json: async () => ({}) };
      }
      return notion.fetch(url, init);
    };
    const result = await runSync({
      pool,
      notion: { token: "t", pageId: PAGE, fetch, sleep: async (ms) => void sleeps.push(ms) },
      strengthTarget: 3,
      now: new Date(),
      log: () => undefined,
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual(["GET", "PATCH", "GET", "DELETE", "DELETE", "DELETE"]); // first DELETE got 429, retried
    expect(sleeps).toEqual([2000]);
  });

  it("does not retry a 4xx other than 429", async () => {
    const notion = fakeNotion();
    const calls: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push(init.method);
      if (init.method === "GET") return { ok: false, status: 401, json: async () => ({}) };
      return notion.fetch(url, init);
    };
    const result = await runSync({ pool, notion: { token: "t", pageId: PAGE, fetch, sleep: async () => undefined }, strengthTarget: 3, now: new Date(), log: () => undefined });
    expect(result).toEqual({ ok: false, errorCode: "notion_http_401" });
    expect(calls).toEqual(["GET"]);
  });

  it("D4a: by default kcal and heart rate never reach the Notion page (= LLM context) or the sync log", async () => {
    await storeHealthPayload(pool, parseHealthPayload(d4aWorkout()));
    const run = async (workoutDetails?: boolean) => {
      const notion = fakeNotion();
      const logs: string[] = [];
      const result = await runSync({
        pool, notion: { token: "t", pageId: PAGE, fetch: notion.fetch }, strengthTarget: 3, now: new Date(),
        ...(workoutDetails === undefined ? {} : { workoutDetails }),
        log: (event, fields) => void logs.push(JSON.stringify({ event, ...fields })),
      });
      expect(result).toEqual({ ok: true });
      return { page: JSON.stringify(notion.calls.map((c) => c.body ?? null)), logs: logs.join("\n") };
    };
    for (const off of [await run(), await run(false)]) {
      expect(off.page).toContain("Traditional Strength Training · 60 min"); // the workout itself is on the page
      expect(off.page).not.toMatch(/\d kcal(?!\/den)|tep ø \d+ \/ max/); // workout-level values; weekly means are D6c
      for (const v of D4A_VALUES) {
        expect(off.page).not.toMatch(v);
        expect(off.logs).not.toMatch(v);
      }
    }
    expect((await run(true)).page).toMatch(/4\s?322 kcal · tep ø 134 \/ max 178/); // the checks above can see them
  });

  it("marks stale data on the page instead of showing zeros as truth", async () => {
    const notion = fakeNotion();
    await runSync({
      pool,
      notion: { token: "t", pageId: PAGE, fetch: notion.fetch },
      strengthTarget: 3,
      now: new Date(Date.now() + 48 * 3_600_000),
      log: () => undefined,
    });
    const text = JSON.stringify(notion.calls[1]!.body);
    expect(text).toContain("ZASTARALÁ");
    expect(text).toContain("nelze použít jako důkaz");
  });
});

describe("FixedWindowLimiter", () => {
  it("resets after the window and bounds memory", () => {
    const limiter = new FixedWindowLimiter(2, 1000, 3);
    expect([limiter.hit("a", 0), limiter.hit("a", 1), limiter.hit("a", 2)]).toEqual([true, true, false]);
    expect(limiter.blocked("a", 500)).toBe(true);
    expect(limiter.hit("a", 1000)).toBe(true);
    for (const k of ["b", "c", "d", "e"]) limiter.hit(k, 1500);
    expect(limiter.blocked("a", 1500)).toBe(false);
  });
});
