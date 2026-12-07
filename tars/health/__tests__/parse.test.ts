import { describe, expect, it } from "vitest";

import { ALLOWED_METRICS, parseHaeDate, parseHealthPayload, PayloadShapeError } from "../parse";
import { loadFixture } from "./helpers";

describe("parseHaeDate", () => {
  it("parses the HAE format with offset and keeps the device day", () => {
    expect(parseHaeDate("2026-12-04 00:30:00 +0100")).toEqual({
      iso: "2026-12-04T00:30:00+01:00",
      localTs: "2026-12-04T00:30:00",
      localDate: "2026-12-04",
      epochMs: Date.parse("2026-12-03T23:30:00Z"),
    });
  });
  it("accepts ISO 8601 with Z or colon offset", () => {
    expect(parseHaeDate("2026-12-04T10:00:00Z")?.localDate).toBe("2026-12-04");
    expect(parseHaeDate("2026-12-04T10:00:00.123+02:00")?.iso).toBe("2026-12-04T10:00:00.123+02:00");
  });
  it("rejects missing offset, impossible dates and non-strings", () => {
    expect(parseHaeDate("2026-12-04 10:00:00")).toBeNull();
    expect(parseHaeDate("2026-02-31 10:00:00 +0100")).toBeNull();
    expect(parseHaeDate("2026-12-04 24:00:00 +0100")).toBeNull();
    expect(parseHaeDate(1733300000)).toBeNull();
    expect(parseHaeDate("0000-01-01 00:00:00 +0000")).toBeNull(); // Postgres has no year 0
    expect(parseHaeDate("0050-01-01 00:00:00 +0000")).toBeNull();
  });
});

describe("parseHealthPayload", () => {
  it("keeps the watch metrics from the v2 sample (DEC-012 D4 + D6)", () => {
    const parsed = parseHealthPayload(loadFixture());
    expect(parsed.metrics).toHaveLength(8); // step_count 3 + walking_running_distance 3 + heart_rate 1 + active_energy 1
    expect(new Set(parsed.metrics.map((m) => m.name))).toEqual(new Set(["step_count", "walking_running_distance", "heart_rate", "active_energy"]));
    expect(parsed.metrics.every((m) => (ALLOWED_METRICS as readonly string[]).includes(m.name))).toBe(true);
    expect(parsed.metrics.find((m) => m.name === "heart_rate")).toMatchObject({ qty: 71, qty_min: 52, qty_max: 148, units: "count/min" });
    expect(parsed.sleep).toEqual([{
      local_date: "2026-12-04", source: "Apple Watch", total_sleep_h: 6.9, asleep_h: 0, core_h: 3.9, deep_h: 1.1, rem_h: 1.9,
      awake_h: null, in_bed_h: null, sleep_start: "2026-12-03T23:20:00+01:00", sleep_end: "2026-12-04T06:40:00+01:00",
      in_bed_start: null, in_bed_end: null,
    }]);
    expect(parsed.ignoredMetrics).toBe(0);
    expect(parsed.workouts).toHaveLength(3);
    expect(parsed.rejected).toEqual({});
    expect(parsed.present).toEqual({ metrics: true, workouts: true });

    const walk = parsed.workouts.find((w) => w.workout_type === "Outdoor Walk")!;
    expect(walk).toEqual({
      id: "1D9E6B77-2C34-4F8A-B1E0-7A6C5D3F9B02",
      workout_type: "Outdoor Walk",
      start_at: "2026-12-04T07:30:00+01:00",
      end_at: "2026-12-04T08:10:00+01:00",
      prague_date: "2026-12-04",
      duration_s: 2400,
      distance_m: 3100,
      active_kcal: 160,
      avg_hr: 102,
      max_hr: 121,
    });
    // v2 heartRate {min, avg, max} shape
    const strength = parsed.workouts.find((w) => w.id === "4B2E9C55-0A1D-4E77-8C3B-5D6F7A8B9C03")!;
    expect(strength).toMatchObject({ active_kcal: 290, avg_hr: 121, max_hr: 155, distance_m: null });
  });

  it("never carries GPS, heart-rate series, other metrics or raw JSON into the rows", () => {
    const parsed = parseHealthPayload(loadFixture());
    const text = JSON.stringify(parsed);
    for (const banned of ["route", "latitude", "longitude", "heartRate", "heartRateData", "Avg", "activeEnergy", "totalSleep", "isIndoor"]) {
      expect(text).not.toContain(banned);
    }
    for (const w of parsed.workouts) {
      expect(Object.keys(w).sort()).toEqual([
        "active_kcal", "avg_hr", "distance_m", "duration_s", "end_at", "id", "max_hr", "prague_date", "start_at", "workout_type",
      ]);
    }
  });

  it("drops implausible heart rate and energy values instead of storing them", () => {
    const w = parseHealthPayload({ data: { workouts: [{
      name: "Walk", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100",
      avgHeartRate: { qty: 900, units: "count/min" }, maxHeartRate: { qty: 150, units: "furlongs" },
      activeEnergyBurned: { qty: -5, units: "kcal" },
    }] } }).workouts[0]!;
    expect([w.avg_hr, w.max_hr, w.active_kcal]).toEqual([null, null, null]);
  });

  it("D4a: keeps kcal 0, stores missing kcal/heart rate as NULL (never 0) and drops average above maximum", () => {
    const parse = (extra: Record<string, unknown>) =>
      parseHealthPayload({ data: { workouts: [{ name: "Walk", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100", ...extra }] } }).workouts[0]!;
    expect(parse({})).toMatchObject({ active_kcal: null, avg_hr: null, max_hr: null });
    expect(parse({ activeEnergyBurned: { qty: 0, units: "kcal" } }).active_kcal).toBe(0);
    expect(parse({ avgHeartRate: { qty: 160, units: "bpm" }, maxHeartRate: { qty: 150, units: "bpm" } })).toMatchObject({ avg_hr: null, max_hr: null });
    expect(parse({ avgHeartRate: { qty: 150, units: "bpm" }, maxHeartRate: { qty: 150, units: "bpm" } })).toMatchObject({ avg_hr: 150, max_hr: 150 });
    expect(parse({ avgHeartRate: { qty: 19.9, units: "bpm" }, maxHeartRate: { qty: 250.1, units: "bpm" } })).toMatchObject({ avg_hr: null, max_hr: null });
    expect(parse({ avgHeartRate: { qty: 20, units: "bpm" }, maxHeartRate: { qty: 250, units: "bpm" } })).toMatchObject({ avg_hr: 20, max_hr: 250 });
  });

  it("D4a: reduces a v1 heart-rate series to exactly two numbers", () => {
    const w = parseHealthPayload({ data: { workouts: [{
      name: "Walk", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100",
      heartRateData: [{ Avg: 100, Max: 110 }, { Avg: 120, Max: 140 }, { qty: 140 }, { nope: 1 }],
    }] } }).workouts[0]!;
    expect([w.avg_hr, w.max_hr]).toEqual([120, 140]);
    expect(Object.values(w).some((v) => Array.isArray(v))).toBe(false);
  });

  it("an all-invalid metrics batch does not mark metrics present; a valid empty export does", () => {
    expect(parseHealthPayload({ data: { metrics: [null] } }).present.metrics).toBe(false);
    expect(parseHealthPayload({ data: { metrics: [{ name: "step_count" }] } }).present.metrics).toBe(false);
    expect(parseHealthPayload({ data: { metrics: [{ name: "step_count", data: [] }] } }).present.metrics).toBe(true);
    expect(parseHealthPayload({ data: { metrics: [] } }).present.metrics).toBe(true);
    expect(parseHealthPayload({ data: { metrics: [{ name: "", data: [] }] } }).present.metrics).toBe(false);
    expect(parseHealthPayload({ data: { metrics: [{ name: " step_count ", data: [{ date: "bad", qty: 1 }] }] } }).present.metrics).toBe(false);
    expect(parseHealthPayload({ data: { metrics: [{ name: "blood_glucose", data: [{ qty: 60 }] }] } }).present.metrics).toBe(true); // ignored, not rejected
    expect(parseHealthPayload({ data: { metrics: [{ name: "sleep_analysis", data: [{ date: "2026-12-04 00:00:00 +0100", totalSleep: 7 }] }] } }).present.metrics).toBe(true);
  });

  it("D6: heart-rate metrics must be 20–250 bpm with min <= avg <= max; other metrics need a finite qty", () => {
    const hr = (item: Record<string, unknown>, name = "heart_rate") =>
      parseHealthPayload({ data: { metrics: [{ name, units: "count/min", data: [{ date: "2026-12-04 00:00:00 +0100", source: "Apple Watch", ...item }] }] } });
    expect(hr({ Min: 48, Avg: 66, Max: 171 }).metrics[0]).toMatchObject({ qty: 66, qty_min: 48, qty_max: 171 });
    expect(hr({ Avg: 66 }).metrics[0]).toMatchObject({ qty: 66, qty_min: null, qty_max: null });
    expect(hr({ Min: 70, Avg: 66, Max: 171 }).rejected).toEqual({ metric_item_out_of_range: 1 });
    expect(hr({ Min: 10, Avg: 66, Max: 171 }).rejected).toEqual({ metric_item_out_of_range: 1 });
    expect(hr({ qty: 300 }, "resting_heart_rate").rejected).toEqual({ metric_item_out_of_range: 1 });
    expect(hr({ qty: 54, Min: 40 }, "resting_heart_rate").metrics[0]).toMatchObject({ qty: 54, qty_min: null, qty_max: null });
    expect(hr({ qty: 1e12 }, "active_energy").rejected).toEqual({ metric_item_out_of_range: 1 });
  });

  it("D6: sleep is kept only as the daily summary (hours per stage); segment exports are rejected", () => {
    const sleep = (items: Record<string, unknown>[], units = "hr") => parseHealthPayload({ data: { metrics: [{ name: "sleep_analysis", units, data: items }] } });
    const day = { date: "2026-12-05 00:00:00 +0100", source: "Apple Watch" };
    expect(sleep([{ ...day, totalSleep: 7.25, deep: 1, rem: 30 }]).sleep[0]).toMatchObject({ total_sleep_h: 7.25, deep_h: 1, rem_h: null }); // 30 h → null
    expect(sleep([{ ...day, totalSleep: 420, inBed: 480 }], "min").sleep[0]).toMatchObject({ total_sleep_h: 7, in_bed_h: 8 });
    const segment = sleep([{ ...day, start: day.date, end: "2026-12-05 00:30:00 +0100", qty: 0.5, value: "Core" }]);
    expect(segment.sleep).toEqual([]);
    expect(segment.rejected).toEqual({ metric_sleep_not_summarized: 1 });
    const twice = sleep([{ ...day, totalSleep: 6 }, { ...day, totalSleep: 6.5 }]);
    expect(twice.sleep).toHaveLength(1);
    expect(twice.sleep[0]!.total_sleep_h).toBe(6.5);
    expect(twice.duplicatesCollapsed).toBe(1);
  });

  it("D6: ignored metrics are counted and named, but sensitive names never appear", () => {
    const parsed = parseHealthPayload({
      data: {
        metrics: ["body_mass", "dietary_energy", "sexual_activity", "blood_glucose", "menstrual_flow", "Bad Name"].map((name) => ({
          name, data: [{ date: "2026-12-04 00:00:00 +0100", qty: 1 }],
        })),
      },
    });
    expect(parsed.metrics).toEqual([]);
    expect(parsed.ignoredMetrics).toBe(6);
    expect(parsed.ignoredNames).toEqual(["body_mass"]);
  });

  it("treats 00:00:00 and 00:00:00.000 as one sample (Postgres does) and rejects :60 seconds", () => {
    const parsed = parseHealthPayload({ data: { metrics: [{ name: "step_count", data: [
      { date: "2026-12-04 00:00:00 +0100", qty: 1, source: "iPhone" },
      { date: "2026-12-04 00:00:00.000 +0100", qty: 2, source: "iPhone" },
      { date: "2026-12-04 00:00:01.500 +0100", qty: 3, source: "iPhone" },
    ] }] } });
    expect(parsed.metrics.map((m) => m.local_ts)).toEqual(["2026-12-04T00:00:00", "2026-12-04T00:00:01.5"]);
    expect(parsed.duplicatesCollapsed).toBe(1);
    expect(parseHaeDate("2026-12-04 00:00:60 +0100")).toBeNull();
    expect(parseHaeDate("2026-12-04 00:00:00 +1600")).toBeNull(); // Postgres would reject it and abort the batch
    expect(parseHaeDate("2026-12-04 10:00:00.000999 +0100")?.iso).toBe("2026-12-04T10:00:00+01:00"); // ms precision
    expect(parseHaeDate("2026-12-04 00:00:00 +0175")).toBeNull();
    expect(parseHaeDate("2026-12-04 00:00:00 +1400")?.iso).toBe("2026-12-04T00:00:00+14:00");
    expect(parseHaeDate("2026-12-04 00:00:00 -1200")?.iso).toBe("2026-12-04T00:00:00-12:00");
  });

  it("puts a workout into the Prague day of its start, whatever the device offset", () => {
    const w = (start: string, end: string) => parseHealthPayload({ data: { workouts: [{ name: "Walk", start, end }] } }).workouts[0]!;
    // Sunday 23:30 in New York = Monday 05:30 in Prague
    expect(w("2026-12-06 23:30:00 -0500", "2026-12-07 00:30:00 -0500").prague_date).toBe("2026-12-07");
    // DST: 2026-03-29 02:00 CET → 03:00 CEST
    expect(w("2026-03-29 01:30:00 +0100", "2026-03-29 03:30:00 +0200").prague_date).toBe("2026-03-29");
    expect(w("2026-10-24 23:30:00 +0000", "2026-10-25 00:30:00 +0000").prague_date).toBe("2026-10-25"); // 01:30 CEST
    expect(w("2026-03-28 22:59:00 +0000", "2026-03-28 23:30:00 +0000").prague_date).toBe("2026-03-28"); // 23:59 CET
  });

  it("accepts export v1 (no id, activeEnergy, bpm series, miles) with a deterministic id", () => {
    const v1 = {
      data: {
        workouts: [
          {
            name: "Running",
            start: "2026-12-02 07:00:00 +0100",
            end: "2026-12-02 07:30:00 +0100",
            activeEnergy: { qty: 1000, units: "kJ" },
            distance: { qty: 2, units: "mi" },
            heartRateData: [
              { date: "2026-12-02 07:00:00 +0100", qty: 140, units: "bpm" },
              { date: "2026-12-02 07:01:00 +0100", qty: 160, units: "bpm" },
            ],
          },
        ],
      },
    };
    const a = parseHealthPayload(v1).workouts[0]!;
    const b = parseHealthPayload(structuredClone(v1)).workouts[0]!;
    expect(a.id).toMatch(/^v1-[0-9a-f]{32}$/);
    expect(a.id).toBe(b.id);
    expect(a.duration_s).toBe(1800);
    expect(a.distance_m).toBeCloseTo(3218.688);
    expect(a.active_kcal).toBeCloseTo(239.0, 0); // 1000 kJ
    expect([a.avg_hr, a.max_hr]).toEqual([150, 160]); // reduced from the series, the series is not kept
    expect(JSON.stringify(a)).not.toContain("heartRateData");
  });

  it("skips bad items, counts reasons and collapses duplicates", () => {
    const parsed = parseHealthPayload({
      data: {
        metrics: [
          { name: "step_count", units: "count", data: [
            { date: "2026-12-04 00:00:00 +0100", qty: 1, source: "iPhone" },
            { date: "2026-12-04 00:00:00 +0000", qty: 2, source: "iPhone" }, // same device wall clock → duplicate, last wins
            { date: "bad", qty: 3 },
            { date: "2026-12-05 00:00:00 +0100", source: "iPhone" },
            "x",
          ] },
          { units: "count", data: [] },
          7,
        ],
        workouts: [
          { name: "Walk", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 09:00:00 +0100" },
          { start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100" },
          { name: "Walk", start: "nope", end: "2026-12-04 11:00:00 +0100" },
        ],
      },
    });
    expect(parsed.metrics).toHaveLength(1);
    expect(parsed.metrics[0]!.qty).toBe(2);
    expect(parsed.duplicatesCollapsed).toBe(1);
    expect(parsed.workouts).toHaveLength(0);
    expect(parsed.rejected).toEqual({
      metric_item_bad_date: 1,
      metric_item_no_qty: 1,
      metric_item_not_object: 1,
      metric_missing_name: 1,
      metric_not_object: 1,
      workout_end_before_start: 1,
      workout_missing_name: 1,
      workout_bad_start_or_end: 1,
    });
  });

  it("v1 fallback id is the same when the device re-exports under another offset", () => {
    const w = (start: string, end: string) => ({ data: { workouts: [{ name: "Running", start, end }] } });
    const a = parseHealthPayload(w("2026-11-30 23:30:00 +0100", "2026-12-01 00:30:00 +0100")).workouts[0]!;
    const b = parseHealthPayload(w("2026-11-30 22:30:00 +0000", "2026-11-30 23:30:00 +0000")).workouts[0]!;
    expect(a.id).toBe(b.id);
  });

  it("rejects items Postgres would refuse (NUL, lone surrogate) instead of failing the batch", () => {
    const parsed = parseHealthPayload({
      data: {
        metrics: [{ name: "step_count", units: "count", data: [
          { date: "2026-12-04 00:00:00 +0100", qty: 1, source: "iPhone\u0000" },
          { date: "2026-12-05 00:00:00 +0100", qty: 2, source: "x\ud800" },
          { date: "2026-12-06 00:00:00 +0100", qty: 3, source: "😀 iPhone" },
        ] }],
        workouts: [{ name: "Walk\u0000", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100" }],
      },
    });
    expect(parsed.metrics.map((m) => m.qty)).toEqual([3]);
    expect(parsed.rejected).toEqual({ metric_item_bad_characters: 2, workout_bad_characters: 1 });
  });

  it("ignores a huge heart-rate series (not stored) but still counts it against the item cap", () => {
    const heartRateData = Array.from({ length: 150_000 }, (_, i) => ({ qty: 100 + (i % 50) }));
    const parsed = parseHealthPayload({
      data: { workouts: [{ name: "Walk", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100", heartRateData }] },
    });
    expect(parsed.workouts[0]!.max_hr).toBe(149);
    expect(JSON.stringify(parsed.workouts[0])).not.toContain("heartRateData");
    const tooMany = Array.from({ length: 200_001 }, () => ({ qty: 1 }));
    expect(() =>
      parseHealthPayload({ data: { workouts: [{ name: "Walk", start: "2026-12-04 10:00:00 +0100", end: "2026-12-04 11:00:00 +0100", heartRateData: tooMany }] } }),
    ).toThrow(PayloadShapeError);
  });

  it("throws PayloadShapeError on a wrong top-level shape", () => {
    expect(() => parseHealthPayload({})).toThrow(PayloadShapeError);
    expect(() => parseHealthPayload({ data: { metrics: {} } })).toThrow(PayloadShapeError);
    expect(() => parseHealthPayload([])).toThrow(PayloadShapeError);
  });

  it("accepts empty data", () => {
    expect(parseHealthPayload({ data: {} })).toMatchObject({ metrics: [], workouts: [] });
  });
});
