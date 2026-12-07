import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseHealthPayload } from "../parse";
import { pageToText, pageValidUntilMs, renderHealthPage } from "../render";
import { purgeHealthData, storeHealthPayload } from "../store";
import { bodySummary, freshness, isStrengthWorkout, lastWorkouts, mergeOverlappingWorkouts, mondayOf, strengthRhythmEvidence, weekSummary } from "../summary";
import { createTestDatabase, dropTestDatabase, loadFixture } from "./helpers";

const DB_NAME = "tars_health_test_store_summary";

const workout = (id: string, name: string, start: string, end: string, duration?: number) => ({
  id,
  name,
  start,
  end,
  ...(duration === undefined ? {} : { duration }),
});

describe("storeHealthPayload + summary (real Postgres)", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await createTestDatabase(DB_NAME);
  });
  afterAll(async () => {
    await dropTestDatabase(pool, DB_NAME);
  });

  it("is idempotent: the same payload twice inserts once and logs two ingest runs", async () => {
    const first = await storeHealthPayload(pool, parseHealthPayload(loadFixture()));
    expect(first).toEqual({
      metrics: { inserted: 8, updated: 0, unchanged: 0 },
      sleep: { inserted: 1, updated: 0, unchanged: 0 },
      workouts: { inserted: 3, updated: 0, unchanged: 0 },
    });
    const second = await storeHealthPayload(pool, parseHealthPayload(loadFixture()));
    expect(second).toEqual({
      metrics: { inserted: 0, updated: 0, unchanged: 8 },
      sleep: { inserted: 0, updated: 0, unchanged: 1 },
      workouts: { inserted: 0, updated: 0, unchanged: 3 },
    });
    const counts = await pool.query(
      "select (select count(*) from health_metrics)::int m, (select count(*) from health_workouts)::int w, (select count(*) from health_ingest_runs)::int r",
    );
    expect(counts.rows[0]).toEqual({ m: 8, w: 3, r: 2 });
    const run = await pool.query("select metrics_received, sleep_received, sleep_inserted, ignored_metrics, rejected, to_char(max_local_date,'YYYY-MM-DD') d from health_ingest_runs order by id limit 1");
    expect(run.rows[0]).toEqual({ metrics_received: 8, sleep_received: 1, sleep_inserted: 1, ignored_metrics: 0, rejected: 0, d: "2026-12-04" });
  });

  it("the database refuses a metric outside the allowlist even if the parser were bypassed", async () => {
    await expect(
      pool.query("insert into health_metrics (name, metric_date, local_ts, local_date, qty) values ('blood_glucose', now(), now(), current_date, 60)"),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("D6: the database rejects heart rate out of range, min/max outside heart_rate and sleep hours above 24", async () => {
    const metric = (name: string, qty: number, min: number | null, max: number | null) =>
      pool.query(
        `insert into health_metrics (name, metric_date, local_ts, local_date, source, qty, qty_min, qty_max)
         values ($1, now(), '2001-01-01', '2001-01-01', 'd6-' || gen_random_uuid(), $2, $3, $4)`,
        [name, qty, min, max],
      );
    await expect(metric("heart_rate", 66, 70, 150)).rejects.toMatchObject({ code: "23514" }); // min above avg
    await expect(metric("heart_rate", 66, 50, 260)).rejects.toMatchObject({ code: "23514" });
    await expect(metric("resting_heart_rate", 15, null, null)).rejects.toMatchObject({ code: "23514" });
    await expect(metric("active_energy", 500, 1, 2)).rejects.toMatchObject({ code: "23514" });
    await metric("heart_rate", 66, 50, 150);
    await expect(
      pool.query("insert into health_sleep (local_date, source, total_sleep_h) values ('2001-01-01', 'd6', 25)"),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.query("delete from health_metrics where source like 'd6-%'");
  });

  it("has no column that could hold raw JSON, GPS or a series; workout biometrics only as 3 numbers", async () => {
    const { rows } = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
      "select table_name, column_name, data_type from information_schema.columns where table_schema='public' and table_name like 'health_%'",
    );
    expect(rows.filter((r) => r.data_type === "jsonb" || r.data_type === "json" || r.data_type === "ARRAY")).toEqual([]);
    expect(rows.filter((r) => /raw|route|lat|lon/i.test(r.column_name))).toEqual([]);
    expect(rows.filter((r) => /hr|heart|kcal|energy/i.test(r.column_name)).map((r) => `${r.table_name}.${r.column_name}`).sort()).toEqual([
      "health_workouts.active_kcal", "health_workouts.avg_hr", "health_workouts.max_hr",
    ]);
  });

  it("D4a: the database itself rejects heart rate out of range, average above maximum and negative kcal", async () => {
    const insert = (kcal: number | null, avg: number | null, max: number | null) =>
      pool.query(
        `insert into health_workouts (id, workout_type, start_at, end_at, prague_date, duration_s, active_kcal, avg_hr, max_hr)
         values ('d4a-' || gen_random_uuid(), 'Walk', now(), now(), current_date, 60, $1, $2, $3)`,
        [kcal, avg, max],
      );
    await expect(insert(null, 300, null)).rejects.toMatchObject({ code: "23514" });
    await expect(insert(null, 150, 140)).rejects.toMatchObject({ code: "23514" });
    await expect(insert(-1, null, null)).rejects.toMatchObject({ code: "23514" });
    await insert(null, null, null); // missing values are NULL, allowed
    await pool.query("delete from health_workouts where id like 'd4a-%'");
  });

  it("updates a corrected value in place and keeps first_received_at", async () => {
    const before = await pool.query("select first_received_at from health_metrics where name='step_count' and local_date='2026-12-04'");
    const payload = loadFixture() as { data: { metrics: { name: string; data: { qty: number }[] }[] } };
    payload.data.metrics[0]!.data[2]!.qty = 9000; // late sync: more steps for 4. 12.
    const result = await storeHealthPayload(pool, parseHealthPayload(payload));
    expect(result.metrics).toEqual({ inserted: 0, updated: 1, unchanged: 7 });
    const after = await pool.query("select qty, first_received_at from health_metrics where name='step_count' and local_date='2026-12-04'");
    expect(after.rows[0].qty).toBe(9000);
    expect(after.rows[0].first_received_at).toEqual(before.rows[0].first_received_at);
  });

  it("rolls back the whole batch (rows and ingest run) on a database error", async () => {
    const runsBefore = (await pool.query("select count(*)::int n from health_ingest_runs")).rows[0].n;
    const parsed = parseHealthPayload(loadFixture());
    const bad = { ...parsed, workouts: [{ ...parsed.workouts[0]!, id: "rollback-test", start_at: "2026-12-05T10:00:00Z", end_at: "2026-12-05T09:00:00Z" }] };
    bad.metrics = [{ ...parsed.metrics[0]!, metric_date: "2026-12-05T00:00:00+01:00", local_date: "2026-12-05", local_ts: "2026-12-05T00:00:00" }];
    await expect(storeHealthPayload(pool, bad)).rejects.toThrow();
    const { rows } = await pool.query("select count(*)::int n from health_metrics where local_date='2026-12-05'");
    expect(rows[0].n).toBe(0);
    expect((await pool.query("select count(*)::int n from health_ingest_runs")).rows[0].n).toBe(runsBefore);
  });

  it("answers 'kolik jsem tento týden nachodil' with days without data kept apart from zero", async () => {
    expect(mondayOf("2026-12-05")).toBe("2026-11-30");
    const week = await weekSummary(pool, "2026-12-05");
    expect(week).toMatchObject({
      weekStart: "2026-11-30",
      weekEnd: "2026-12-06",
      daysElapsed: 6,
      stepDays: 3,
      kmDays: 3,
      steps: 7012 + 10450 + 9000,
      walkingRunningKm: 19.1,
      strengthDays: ["2026-12-01", "2026-12-04"],
    });
    expect(week.days.find((d) => d.day === "2026-12-02")).toEqual({ day: "2026-12-02", steps: null, km: null });
    expect(week.workouts[0]).toEqual({ type: "Traditional Strength Training", count: 2, minutes: 115, km: 0, kcal: 601 });
    expect(strengthRhythmEvidence(week, 3)).toEqual({ done: 2, target: 3, missing: 1, met: false });
  });

  it("does not double count when iPhone and Watch arrive as separate metric sources", async () => {
    await storeHealthPayload(pool, parseHealthPayload({ data: { metrics: [
      { name: "walking_running_distance", units: "m", data: [
        { date: "2026-12-06 00:00:00 +0100", qty: 4000, source: "iPhone" },
        { date: "2026-12-06 00:00:00 +0100", qty: 3500, source: "Apple Watch" },
      ] },
    ] } }));
    const week = await weekSummary(pool, "2026-12-06");
    expect(week.walkingRunningKm).toBe(23.1); // 19.1 + max(4.0, 3.5)
  });

  it("a day re-exported under another UTC offset updates the same row (no double count)", async () => {
    const send = (date: string, qty: number) =>
      storeHealthPayload(pool, parseHealthPayload({ data: { metrics: [
        { name: "walking_running_distance", units: "km", data: [{ date, qty, source: "Travel test" }] },
      ] } }));
    expect((await send("2026-11-23 00:00:00 +0100", 5)).metrics.inserted).toBe(1);
    expect((await send("2026-11-23 00:00:00 +0000", 5.2)).metrics).toEqual({ inserted: 0, updated: 1, unchanged: 0 });
    const week = await weekSummary(pool, "2026-11-23");
    expect(week.walkingRunningKm).toBe(5.2);
  });

  it("counts one session recorded by Watch and iPhone (different ids, overlapping) once", async () => {
    await storeHealthPayload(pool, parseHealthPayload({ data: { workouts: [
      workout("dup-watch", "Traditional Strength Training", "2026-11-17 18:00:00 +0100", "2026-11-17 19:00:00 +0100", 3600),
      workout("dup-phone", "Traditional Strength Training", "2026-11-17 18:02:00 +0100", "2026-11-17 18:50:00 +0100", 2880),
      workout("other-type", "Outdoor Walk", "2026-11-17 18:10:00 +0100", "2026-11-17 18:20:00 +0100", 600),
      workout("same-day-later", "Traditional Strength Training", "2026-11-17 20:00:00 +0100", "2026-11-17 20:30:00 +0100", 1800),
    ] } }));
    const week = await weekSummary(pool, "2026-11-17");
    expect(week.duplicateWorkoutsMerged).toBe(1);
    expect(week.workouts.find((w) => w.type === "Traditional Strength Training")).toEqual({ type: "Traditional Strength Training", count: 2, minutes: 90, km: 0, kcal: 0 });
    expect(week.strengthDays).toEqual(["2026-11-17"]); // two sessions on one day = one rhythm slot
  });

  it("uses the Prague week: Sunday night abroad belongs to the next Prague week", async () => {
    await storeHealthPayload(pool, parseHealthPayload({ data: { workouts: [
      workout("ny-sunday", "Functional Strength Training", "2026-11-15 23:30:00 -0500", "2026-11-16 00:15:00 -0500", 2700),
    ] } }));
    const before = await weekSummary(pool, "2026-11-15");
    const after = await weekSummary(pool, "2026-11-16");
    expect(before.strengthDays).toEqual([]);
    expect(after.strengthDays).toContain("2026-11-16");
  });

  it("lists last workouts newest first without duplicates", async () => {
    const list = await lastWorkouts(pool, 2);
    expect(list.map((w) => w.type)).toEqual(["Traditional Strength Training", "Outdoor Walk"]);
    expect(list[0]).toEqual({
      type: "Traditional Strength Training", start: "2026-12-04T14:30:00.000Z", pragueDate: "2026-12-04", minutes: 55, km: null,
      kcal: 290, avgHr: 121, maxHr: 155,
    });
    const base = {
      summary: await weekSummary(pool, "2026-12-05"), workouts: list, freshness: await freshness(pool, new Date()),
      rhythm: { done: 2, target: 3, missing: 1, met: false }, syncedAt: new Date().toISOString(), maxAgeHours: 30,
    };
    expect(pageToText(renderHealthPage(base))).not.toMatch(/290 kcal|tep ø 121|max 155/); // default: not on the page / not in the LLM
    expect(pageToText(renderHealthPage({ ...base, workoutDetails: true }))).toContain("Traditional Strength Training · 55 min · 290 kcal · tep ø 121 / max 155");
  });

  it("reports freshness per data type from the last ingest run", async () => {
    const last = (await pool.query("select max(received_at) t from health_ingest_runs")).rows[0].t as Date;
    const fresh = await freshness(pool, new Date(last.getTime() + 2 * 3_600_000), 30);
    expect(fresh.workouts).toMatchObject({ status: "fresh", ageHours: 2 });
    expect(fresh.newestMetricDay).toBe("2026-12-06");
    const stale = await freshness(pool, new Date(last.getTime() + 31 * 3_600_000), 30);
    expect(stale.workouts.status).toBe("stale");
  });

  it("a live workouts automation does not make dead metrics look fresh (and vice versa)", async () => {
    await purgeHealthData(pool);
    await storeHealthPayload(pool, parseHealthPayload({ data: { workouts: [] } }));
    let f = await freshness(pool, new Date());
    expect([f.metrics.status, f.workouts.status]).toEqual(["never", "fresh"]);
    const week = await weekSummary(pool, "2026-12-05");
    const text = pageToText(renderHealthPage({
      summary: week, workouts: [], freshness: f, rhythm: strengthRhythmEvidence(week, 3), syncedAt: new Date().toISOString(), maxAgeHours: 30,
    }));
    expect(text).toContain("metriky z hodinek (kroky, spánek, tep…): ŽÁDNÁ DATA");
    expect(text).toContain("Chůze a běh: bez dat (≠ nula)");
    expect(text).not.toContain("0,0 km");
    expect(text).toContain("⚠️");

    await purgeHealthData(pool);
    await storeHealthPayload(pool, parseHealthPayload({ data: { metrics: [
      { name: "step_count", units: "count", data: [{ date: "2026-12-04 00:00:00 +0100", qty: 8000, source: "iPhone" }] },
    ] } }));
    f = await freshness(pool, new Date());
    expect([f.metrics.status, f.workouts.status]).toEqual(["fresh", "never"]);
    const week2 = await weekSummary(pool, "2026-12-05");
    const text2 = pageToText(renderHealthPage({
      summary: week2, workouts: [], freshness: f, rhythm: strengthRhythmEvidence(week2, 3), syncedAt: new Date().toISOString(), maxAgeHours: 30,
    }));
    expect(text2).toContain("data tréninků nejsou čerstvá: nelze použít jako důkaz");
    // Steps present, distance missing: distance is "bez dat", not 0 km, and coverage is per metric.
    expect(text2).toContain("Chůze a běh: bez dat (≠ nula)");
    expect(text2).toMatch(/Kroky: 8\s000 \(dny s daty 1\/6\) · bez dat: 30\. 11\., 1\. 12\., 2\. 12\., 3\. 12\., 5\. 12\. \(≠ nula\)/);
  });

  it("a batch whose items were all rejected does not refresh that data type", async () => {
    await purgeHealthData(pool);
    await storeHealthPayload(pool, parseHealthPayload({ data: {
      metrics: [{ name: "step_count", data: [{ date: "2026-12-04 00:00:00", qty: 1 }] }], // no offset = rejected
      workouts: [{ name: "Walk", start: "bad", end: "bad" }],
    } }));
    const f = await freshness(pool, new Date());
    expect([f.metrics.status, f.workouts.status]).toEqual(["never", "never"]);
  });

  it("stores a batch with equivalent timestamps (00:00:00 / 00:00:00.000) without a 21000 upsert error", async () => {
    const result = await storeHealthPayload(pool, parseHealthPayload({ data: { metrics: [{ name: "step_count", data: [
      { date: "2026-11-10 00:00:00 +0100", qty: 1, source: "iPhone" },
      { date: "2026-11-10 00:00:00.000 +0100", qty: 2, source: "iPhone" },
    ] }] } }));
    expect(result.metrics.inserted).toBe(1);
  });

  it("merges a Watch/iPhone duplicate across Sunday midnight before cutting to the week (counted once)", async () => {
    await storeHealthPayload(pool, parseHealthPayload({ data: { workouts: [
      { id: "MIDNIGHT-WATCH", name: "Traditional Strength Training", start: "2026-11-08 23:55:00 +0100", end: "2026-11-09 01:00:00 +0100" },
      { id: "MIDNIGHT-IPHONE", name: "Traditional Strength Training", start: "2026-11-09 00:01:00 +0100", end: "2026-11-09 01:00:00 +0100" },
    ] } }));
    const sundayWeek = await weekSummary(pool, "2026-11-08");
    const mondayWeek = await weekSummary(pool, "2026-11-09");
    expect(sundayWeek.strengthDays).toEqual(["2026-11-08"]);
    expect(sundayWeek.duplicateWorkoutsMerged).toBe(0);
    expect(mondayWeek.strengthDays).toEqual([]);
    expect(mondayWeek.workouts).toEqual([]);
    expect(mondayWeek.duplicateWorkoutsMerged).toBe(1); // the iPhone copy dropped from this week
  });

  it("lastWorkouts reads further until it has n merged workouts (4 copies of each of 6 workouts)", async () => {
    const workouts = [];
    for (let day = 1; day <= 6; day += 1) {
      for (let copy = 0; copy < 4; copy += 1) {
        workouts.push({
          id: `COPY-${day}-${copy}`, name: "Outdoor Walk",
          start: `2026-12-2${day} 10:0${copy}:00 +0100`, end: `2026-12-2${day} 11:00:00 +0100`,
        });
      }
    }
    await storeHealthPayload(pool, parseHealthPayload({ data: { workouts } }));
    const last = await lastWorkouts(pool, 5);
    expect(last.map((w) => w.pragueDate)).toEqual(["2026-12-26", "2026-12-25", "2026-12-24", "2026-12-23", "2026-12-22"]);
    await pool.query("delete from health_workouts where id like 'COPY-%'");
  });

  it("a summary as of a past day counts no later workouts; microsecond times never break the batch", async () => {
    const asOfMonday = await weekSummary(pool, "2026-11-30");
    expect(asOfMonday.strengthDays).toEqual([]); // fixture strength workouts are on 1. 12. and 4. 12.
    expect(asOfMonday.workouts).toEqual([]);
    const result = await storeHealthPayload(pool, parseHealthPayload({ data: { workouts: [
      { id: "MICRO-1", name: "Outdoor Walk", start: "2026-11-11 10:00:00.000999 +0100", end: "2026-11-11 10:00:00.000001 +0100" },
    ] } }));
    expect(result.workouts.inserted).toBe(1);
    await pool.query("delete from health_workouts where id = 'MICRO-1'");
  });

  it("sums the week's distance before rounding (7 × 1,04 km = 7,3 km)", async () => {
    const days = ["16", "17", "18", "19", "20", "21", "22"];
    await storeHealthPayload(pool, parseHealthPayload({ data: { metrics: [{
      name: "walking_running_distance", units: "km",
      data: days.map((d) => ({ date: `2026-11-${d} 00:00:00 +0100`, qty: 1.04, source: "iPhone" })),
    }] } }));
    const week = await weekSummary(pool, "2026-11-22");
    expect(week.kmDays).toBe(7);
    expect(week.walkingRunningKm).toBe(7.3);
  });

  it("page validity ends when fresh data would turn stale, not only 26 h after the sync", () => {
    const syncedAt = "2026-12-05T06:00:00Z";
    const fresh = (hoursBeforeSync: number) => ({
      lastAt: new Date(Date.parse(syncedAt) - hoursBeforeSync * 3_600_000).toISOString(), ageHours: hoursBeforeSync, status: "fresh" as const,
    });
    const never = { lastAt: null, ageHours: null, status: "never" as const };
    const f = (metrics: ReturnType<typeof fresh> | typeof never, workouts: ReturnType<typeof fresh> | typeof never) =>
      ({ metrics, workouts, lastIngestAt: null, newestMetricDay: null });
    const h = (ms: number) => (ms - Date.parse(syncedAt)) / 3_600_000;
    expect(h(pageValidUntilMs(f(fresh(29), fresh(1)), syncedAt, 30))).toBe(1);
    expect(h(pageValidUntilMs(f(fresh(1), fresh(10)), syncedAt, 30))).toBe(20);
    expect(h(pageValidUntilMs(f(fresh(1), fresh(1)), syncedAt, 30))).toBe(26);
    expect(h(pageValidUntilMs(f(never, never), syncedAt, 30))).toBe(26);
    // Sunday 18:30 Prague sync: valid only until Monday 00:00 Prague (end of the shown week), winter and summer time
    expect(new Date(pageValidUntilMs(f(fresh(1), fresh(1)), "2026-11-29T17:30:00Z", 30, "2026-11-29")).toISOString()).toBe("2026-11-29T23:00:00.000Z");
    expect(new Date(pageValidUntilMs(f(fresh(1), fresh(1)), "2026-06-28T16:30:00Z", 30, "2026-06-28")).toISOString()).toBe("2026-06-28T22:00:00.000Z");
    expect(h(pageValidUntilMs(f(fresh(1), fresh(1)), syncedAt, 30, "2026-12-06"))).toBe(26); // Saturday sync: 26 h still earlier
  });

  it("counts strength workouts named in English or Czech (HAE app language), not walks", () => {
    for (const t of ["Traditional Strength Training", "Functional Strength Training", "Funkční posilování", "Tradiční posilování", "Funkční silový trénink"]) {
      expect(isStrengthWorkout(t)).toBe(true);
    }
    for (const t of ["Venku Procházka", "Outdoor Walk", "Core Training", "HIIT"]) expect(isStrengthWorkout(t)).toBe(false);
  });

  it("D6c: weekly means this week vs last week; days without data are not zeros; Watch + iPhone do not add up", async () => {
    await purgeHealthData(pool);
    const m = (name: string, units: string, data: Record<string, unknown>[]) => ({ name, units, data });
    const at = (day: string) => `${day} 00:00:00 +0100`;
    await storeHealthPayload(pool, parseHealthPayload({
      data: {
        metrics: [
          m("resting_heart_rate", "count/min", [
            { date: at("2026-11-30"), qty: 60, source: "Apple Watch" }, { date: at("2026-12-02"), qty: 62, source: "Apple Watch" }, // last week
            { date: at("2026-12-07"), qty: 55, source: "Apple Watch" }, { date: at("2026-12-08"), qty: 57, source: "Apple Watch" },
          ]),
          m("apple_exercise_time", "min", [
            { date: at("2026-12-07"), qty: 30, source: "Apple Watch" }, { date: at("2026-12-07"), qty: 25, source: "iPhone" }, // max, not sum
            { date: at("2026-12-08"), qty: 50, source: "Apple Watch" },
          ]),
          m("blood_oxygen_saturation", "%", [{ date: at("2026-12-08"), qty: 0.97, source: "Apple Watch" }]),
          m("active_energy", "kJ", [{ date: at("2026-12-08"), qty: 4184, source: "Apple Watch" }]),
          m("sleep_analysis", "hr", [
            { date: at("2026-12-01"), totalSleep: 6, source: "Apple Watch" },
            { date: at("2026-12-07"), totalSleep: 7, deep: 1, rem: 2, source: "Apple Watch" },
            { date: at("2026-12-07"), totalSleep: 6.5, source: "AutoSleep" }, // longest source per night
            { date: at("2026-12-08"), totalSleep: 8, deep: 1.5, rem: 1.5, source: "Apple Watch" },
          ]),
        ],
      },
    }));
    const body = await bodySummary(pool, "2026-12-09"); // Wednesday: 3 days elapsed, no data on 9. 12.
    const line = (name: string) => body.lines.find((l) => l.name === name)!;
    expect(body.daysElapsed).toBe(3);
    expect(line("resting_heart_rate")).toMatchObject({ thisWeek: 56, thisDays: 2, lastWeek: 61, lastDays: 2 });
    expect(line("apple_exercise_time")).toMatchObject({ thisWeek: 40, thisDays: 2, lastWeek: null, lastDays: 0 });
    expect(line("blood_oxygen_saturation")).toMatchObject({ thisWeek: 97, thisDays: 1 });
    expect(line("active_energy").thisWeek).toBeCloseTo(1000);
    expect(line("vo2_max")).toMatchObject({ thisWeek: null, thisDays: 0, lastDays: 0 });
    expect(body.sleep).toMatchObject({ avgHours: 7.5, avgDeep: 1.25, avgRem: 1.75, nights: 2, lastAvgHours: 6, lastNights: 1 });

    const week = await weekSummary(pool, "2026-12-09");
    const text = pageToText(renderHealthPage({
      summary: week, workouts: [], freshness: await freshness(pool, new Date()), rhythm: strengthRhythmEvidence(week, 3),
      syncedAt: new Date().toISOString(), maxAgeHours: 30, body,
    }));
    expect(text).toContain("Spánek: ø 7,5 h/noc (noci s daty 2/3) · hluboký ø 1,3 h · REM ø 1,8 h · minulý týden ø 6,0 h/noc (1/7)");
    expect(text).toContain("Klidový tep: ø 56 bpm (dny s daty 2/3) · minulý týden ø 61 bpm (2/7)");
    expect(text).toContain("Cvičení (kroužek): ø 40 min/den (dny s daty 2/3)");
    expect(text).toContain("Kyslík v krvi (SpO₂): ø 97 % (dny s daty 1/3)");
    expect(text).not.toContain("VO₂ max"); // no data in either week: left out, never "0"
    expect(text).toContain("ne zdravotní hodnocení ani diagnóza");
  });

  it("purge deletes every row and freshness becomes 'never'", async () => {
    await storeHealthPayload(pool, parseHealthPayload(loadFixture()));
    const withValues = "select count(*)::int n from health_workouts where active_kcal is not null or avg_hr is not null or max_hr is not null";
    expect((await pool.query(withValues)).rows[0].n).toBeGreaterThan(0);
    const counts = await purgeHealthData(pool);
    expect((await pool.query(withValues)).rows[0].n).toBe(0); // D4a: kcal and heart rate are gone too
    expect(counts.health_metrics).toBeGreaterThan(0);
    expect(counts.health_sleep).toBeGreaterThan(0);
    expect((await pool.query("select count(*)::int n from health_sleep")).rows[0].n).toBe(0); // D6e
    expect(counts.health_workouts).toBeGreaterThan(0);
    const left = await pool.query(
      "select (select count(*) from health_metrics)+(select count(*) from health_workouts)+(select count(*) from health_ingest_runs)+(select count(*) from health_sync_runs) n",
    );
    expect(Number(left.rows[0].n)).toBe(0);
    const after = await freshness(pool, new Date());
    expect([after.metrics.status, after.workouts.status]).toEqual(["never", "never"]);
    const week = await weekSummary(pool, "2026-12-05");
    const text = pageToText(renderHealthPage({
      summary: week, workouts: [], freshness: await freshness(pool, new Date()), rhythm: strengthRhythmEvidence(week, 3),
      syncedAt: "2026-12-05T06:18:00Z", maxAgeHours: 30,
    }));
    expect(text).toContain("ŽÁDNÁ DATA");
    expect(text).toContain("nelze použít jako důkaz");
    expect(text).toContain("❌");
    expect(text).toContain("Stránka platí do 6. 12. 2026 9:18");
  });
});

describe("mergeOverlappingWorkouts", () => {
  const w = (type: string, from: string, to: string, duration: number) => ({
    workout_type: type, start_at: new Date(from), end_at: new Date(to), duration_s: duration,
  });
  it("keeps touching (not overlapping) sessions apart and keeps the longer duplicate", () => {
    const { kept, merged } = mergeOverlappingWorkouts([
      w("A", "2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z", 3600),
      w("A", "2026-12-01T11:00:00Z", "2026-12-01T11:30:00Z", 1800), // touches, not overlap
      w("A", "2026-12-01T10:05:00Z", "2026-12-01T10:30:00Z", 1500), // overlap with the first, shorter
    ]);
    expect(merged).toBe(1);
    expect(kept.map((k) => k.duration_s)).toEqual([3600, 1800]);
  });
});
