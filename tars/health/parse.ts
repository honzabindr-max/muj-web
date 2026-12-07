import { createHash } from "node:crypto";

/**
 * Parser for the Health Auto Export (HAE) REST API JSON payload: `{ data: { metrics[], workouts[] } }`.
 * Accepts export format v1 and v2. Pure functions, no I/O.
 *
 * Data minimisation (DEC-012 D4, extended by owner decision D6 2026-12-07): only an allowlist is kept —
 * the Health Metrics an Apple Watch measures (ALLOWED_METRICS, daily values; heart rate as daily min / avg / max;
 * sleep as daily stage totals + start / end in SleepRow); workouts type, start, end, duration, distance, id and
 * workout-level active energy (kcal) and average / max heart rate (re-gate D4a).
 * No raw JSON, no GPS, no sample series, no other metric. Everything else is dropped and only counted.
 *
 * Supported HAE setting: Summarize Data on, Time Grouping = Day (one bucket per day at 00:00). The metric key uses
 * the device wall clock, so sub-day buckets on the DST fall-back night (02:00 +0200 and 02:00 +0100) would collapse.
 *
 * Rules:
 * - A bad item is skipped and counted in `rejected`, it never fails the whole batch.
 * - Timestamps must carry an offset ("yyyy-MM-dd HH:mm:ss Z" or ISO 8601). Without it the day is ambiguous.
 * - Duplicate keys inside one payload are collapsed (last wins), so a single SQL upsert never
 *   touches the same row twice.
 */

/**
 * The only metrics stored in health_metrics (DEC-012 D6a: what an Apple Watch measures). Anything else in the payload
 * is counted in `ignoredMetrics` and dropped. Keep in sync with the check constraint in db/migrations/0002_*.sql.
 * Not here on purpose: nutrition, glucose, insulin, alcohol, sexual activity, body measurements, AFib burden.
 */
export const ALLOWED_METRICS = [
  // activity
  "step_count",
  "walking_running_distance",
  "active_energy",
  "basal_energy_burned",
  "apple_exercise_time",
  "apple_move_time",
  "apple_stand_time",
  "apple_stand_hour",
  "flights_climbed",
  "physical_effort",
  "vo2_max",
  "cycling_distance",
  "cycling_cadence",
  "cycling_power",
  "cycling_speed",
  "cycling_functional_threshold_power",
  "swimming_distance",
  "swimming_stroke_count",
  "distance_downhill_snow_sports",
  "running_power",
  "running_speed",
  "underwater_depth",
  // heart
  "heart_rate",
  "resting_heart_rate",
  "walking_heart_rate_average",
  "heart_rate_variability",
  "cardio_recovery",
  // breathing, oxygen, sleep-related
  "respiratory_rate",
  "blood_oxygen_saturation",
  "breathing_disturbances",
  "apple_sleeping_wrist_temperature",
  // mobility
  "walking_speed",
  "walking_step_length",
  "walking_asymmetry_percentage",
  "walking_double_support_percentage",
  "six_minute_walking_test_distance",
  "stair_speed_up",
  "stair_speed_down",
  "running_ground_contact_time",
  "running_stride_length",
  "running_vertical_oscillation",
  // environment and lifestyle measured by the watch
  "environmental_audio_exposure",
  "headphone_audio_exposure",
  "time_in_daylight",
  "underwater_temperature",
  "handwashing",
  "number_of_times_fallen",
  "mindful_minutes",
] as const;

/** Sleep is stored in its own table (daily stage totals), not in health_metrics. */
export const SLEEP_METRIC = "sleep_analysis";

/** Heart-rate metrics: plausible range 20–250 bpm, enforced here and in the database. */
export const HEART_RATE_METRICS: readonly string[] = ["heart_rate", "resting_heart_rate", "walking_heart_rate_average"];

/** Ignored metric names from these categories are never written to a log, not even by name. */
const SENSITIVE_NAME_RE = /sexual|menstrua|pregnan|ovulation|contracept|lactation|cervical|progesterone|alcohol|insulin|glucose|dietary|inhaler|medication|symptom/;

export type MetricRow = {
  name: string;
  metric_date: string; // ISO 8601 with offset
  local_ts: string; // YYYY-MM-DDTHH:MM:SS[.fff] wall clock on the device (part of the unique key)
  local_date: string; // YYYY-MM-DD as written by the device (daily bucket label)
  source: string; // "" when absent (part of the unique key)
  units: string | null;
  qty: number; // daily value; for heart_rate the daily average
  qty_min: number | null; // heart_rate only: daily minimum
  qty_max: number | null; // heart_rate only: daily maximum
};

/** One night summarised by HAE (Summarize Data = on): hours per stage and start / end. */
export type SleepRow = {
  local_date: string; // day HAE labels the summary with (wake-up day)
  source: string;
  total_sleep_h: number | null;
  asleep_h: number | null;
  core_h: number | null;
  deep_h: number | null;
  rem_h: number | null;
  awake_h: number | null;
  in_bed_h: number | null;
  sleep_start: string | null; // ISO with offset
  sleep_end: string | null;
  in_bed_start: string | null;
  in_bed_end: string | null;
};

export type WorkoutRow = {
  id: string;
  workout_type: string;
  start_at: string;
  end_at: string;
  prague_date: string; // calendar day of start in Europe/Prague (week boundaries)
  duration_s: number;
  distance_m: number | null;
  active_kcal: number | null; // workout active energy, normalised to kcal
  avg_hr: number | null; // workout average heart rate, bpm (one number per workout, never the series)
  max_hr: number | null; // workout maximum heart rate, bpm
};

export type RejectReason =
  | "metric_not_object"
  | "metric_missing_name"
  | "metric_missing_data"
  | "metric_item_not_object"
  | "metric_item_bad_date"
  | "metric_item_bad_characters"
  | "metric_item_no_qty"
  | "metric_item_out_of_range"
  | "metric_sleep_not_summarized"
  | "workout_not_object"
  | "workout_missing_name"
  | "workout_bad_start_or_end"
  | "workout_end_before_start"
  | "workout_bad_characters";

export type ParsedPayload = {
  metrics: MetricRow[];
  sleep: SleepRow[];
  workouts: WorkoutRow[];
  rejected: Partial<Record<RejectReason, number>>;
  duplicatesCollapsed: number;
  ignoredMetrics: number; // data points of metrics outside ALLOWED_METRICS (dropped by design)
  ignoredNames: string[]; // names of ignored metrics (no values), sensitive categories left out; for spotting HAE name changes
  /**
   * Which data types this batch reports on. HAE runs one automation per data type, so freshness is tracked per type.
   * A type counts as present when its array is in the payload and it is not entirely rejected
   * (an empty array = "nothing recorded" is still a valid, fresh report).
   */
  present: { metrics: boolean; workouts: boolean };
};

export class PayloadShapeError extends Error {}

const MAX_ITEMS = 200_000;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

const HAE_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(Z|[+-]\d{2}:?\d{2})$/;

export type ParsedDate = { iso: string; localTs: string; localDate: string; epochMs: number };

/**
 * "2026-12-04 18:00:00 +0100" → iso "2026-12-04T18:00:00+01:00", localDate "2026-12-04".
 * localDate is the wall-clock day of the device, not the UTC day.
 */
export function parseHaeDate(value: unknown): ParsedDate | null {
  if (typeof value !== "string") return null;
  const m = HAE_DATE_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s = "00", frac, zone] = m;
  const year = Number(y);
  if (year < 1900 || year > 2200) return null; // Postgres has no year 0; Date.UTC maps 0–99 to 19xx
  const offset = zone === "Z" ? "Z" : `${zone!.slice(0, 3)}:${zone!.slice(-2)}`;
  // Real offsets are -12:00…+14:00; Postgres rejects hours above 15, which would abort the whole batch.
  if (offset !== "Z" && (Math.abs(Number(offset.slice(0, 3))) > 14 || Number(offset.slice(-2)) > 59)) return null;
  // Canonical text form: Postgres reads 00:00:00 and 00:00:00.000 as the same timestamp, so the dedupe key must too.
  // Truncated to milliseconds, the precision of Date.parse, so every check here sees exactly what Postgres stores.
  const fraction = (frac ?? "").slice(0, 3).replace(/0+$/, "");
  const localTs = `${y}-${mo}-${d}T${h}:${mi}:${s}${fraction ? `.${fraction}` : ""}`;
  const iso = `${localTs}${offset}`;
  const epochMs = Date.parse(iso);
  if (!Number.isFinite(epochMs)) return null;
  // Reject impossible calendar dates (Date.parse rolls 2026-02-31 over to March).
  const check = new Date(Date.UTC(year, Number(mo) - 1, Number(d)));
  if (check.getUTCMonth() !== Number(mo) - 1 || check.getUTCDate() !== Number(d)) return null;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null; // :60 would roll over in Postgres
  return { iso, localTs, localDate: `${y}-${mo}-${d}`, epochMs };
}

/** {qty, units} or a bare number → value in the unit given by `convert`. */
function quantity(value: unknown, convert: (qty: number, units: string | null) => number | null): number | null {
  if (typeof value === "number") return convert(value, null);
  if (isObject(value)) {
    const qty = num(value.qty);
    return qty === null ? null : convert(qty, str(value.units));
  }
  if (Array.isArray(value)) {
    // v1 sometimes sends a time series; sum it. One level only (numbers or {qty, units}), no recursion.
    let total = 0;
    let seen = false;
    for (const item of value) {
      const v = typeof item === "number" ? convert(item, null) : isObject(item) && num(item.qty) !== null ? convert(num(item.qty)!, str(item.units)) : null;
      if (v !== null) {
        total += v;
        seen = true;
      }
    }
    return seen ? total : null;
  }
  return null;
}

export function toMetres(qty: number, units: string | null): number | null {
  switch ((units ?? "m").toLowerCase()) {
    case "m":
      return qty;
    case "km":
      return qty * 1000;
    case "mi":
      return qty * 1609.344;
    case "yd":
      return qty * 0.9144;
    case "ft":
      return qty * 0.3048;
    default:
      return null;
  }
}

export function toKcal(qty: number, units: string | null): number | null {
  switch ((units ?? "kcal").toLowerCase()) {
    case "kcal":
      return qty;
    case "kj":
      return qty / 4.184;
    case "cal":
      return qty / 1000;
    default:
      return null;
  }
}

function toBpm(qty: number, units: string | null): number | null {
  const u = (units ?? "bpm").toLowerCase();
  return u === "bpm" || u === "count/min" ? qty : null;
}

function inRange(value: number | null, min: number, max: number): number | null {
  return value !== null && value >= min && value <= max ? Math.round(value * 10) / 10 : null;
}

/**
 * Average and maximum heart rate of one workout. v2: avgHeartRate / maxHeartRate or heartRate {avg, max};
 * v1: heartRateData series (only reduced to two numbers here, the series itself is never stored).
 */
function heartRates(workout: Json): { avg: number | null; max: number | null } {
  const summary = isObject(workout.heartRate) ? workout.heartRate : {};
  let avg = quantity(workout.avgHeartRate ?? summary.avg, toBpm);
  let max = quantity(workout.maxHeartRate ?? summary.max, toBpm);
  if ((avg === null || max === null) && Array.isArray(workout.heartRateData)) {
    let sum = 0;
    let count = 0;
    let peak: number | null = null;
    for (const item of workout.heartRateData) {
      if (!isObject(item)) continue;
      const mean = num(item.Avg ?? item.avg ?? item.qty);
      const high = num(item.Max ?? item.max ?? item.qty);
      if (mean !== null) {
        sum += mean;
        count += 1;
      }
      if (high !== null && (peak === null || high > peak)) peak = high;
    }
    if (avg === null && count > 0) avg = sum / count;
    if (max === null) max = peak;
  }
  const a = inRange(avg, 20, 250);
  const m = inRange(max, 20, 250);
  // DEC-012 D4a: an average above the maximum is inconsistent data, keep neither (NULL, never 0).
  if (a !== null && m !== null && a > m) return { avg: null, max: null };
  return { avg: a, max: m };
}

/** NUL and lone UTF-16 surrogates are valid in JS strings but rejected by Postgres text/jsonb. */
const BAD_STRING_RE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Iterative walk (no recursion, so deep nesting cannot overflow the stack). Checks keys and string values. */
export function hasBadCharacters(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (BAD_STRING_RE.test(current)) return true;
    } else if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
    } else if (isObject(current)) {
      for (const [key, item] of Object.entries(current)) {
        if (BAD_STRING_RE.test(key)) return true;
        stack.push(item);
      }
    }
  }
  return false;
}

function bump(rejected: ParsedPayload["rejected"], reason: RejectReason): void {
  rejected[reason] = (rejected[reason] ?? 0) + 1;
}

const ALLOWED_METRIC_SET: ReadonlySet<string> = new Set(ALLOWED_METRICS);

/** Largest absolute value accepted for any metric (guards float8 and nonsense). */
const MAX_ABS_QTY = 1e9;

function ignoredName(name: string): string | null {
  if (!/^[a-z0-9_]{1,64}$/.test(name) || SENSITIVE_NAME_RE.test(name)) return null;
  return name;
}

/** Hours of a sleep stage; HAE sends "hr", minutes and seconds are converted. Outside 0–24 h → null. */
function sleepHours(value: unknown, units: string | null): number | null {
  const qty = num(value);
  if (qty === null) return null;
  const u = (units ?? "hr").toLowerCase();
  const hours = u === "hr" || u === "h" ? qty : u === "min" ? qty / 60 : u === "s" ? qty / 3600 : null;
  return hours === null || hours < 0 || hours > 24 ? null : Math.round(hours * 1000) / 1000;
}

function parseSleep(items: unknown[], units: string | null, rejected: ParsedPayload["rejected"], byKey: Map<string, SleepRow>): number {
  let total = 0;
  for (const item of items) {
    if (!isObject(item)) {
      bump(rejected, "metric_item_not_object");
      continue;
    }
    const date = parseHaeDate(item.date);
    if (!date) {
      bump(rejected, "metric_item_bad_date");
      continue;
    }
    const source = str(item.source) ?? "";
    if (hasBadCharacters(source)) {
      bump(rejected, "metric_item_bad_characters");
      continue;
    }
    const at = (v: unknown) => parseHaeDate(v)?.iso ?? null;
    const row: SleepRow = {
      local_date: date.localDate,
      source,
      total_sleep_h: sleepHours(item.totalSleep, units),
      asleep_h: sleepHours(item.asleep, units),
      core_h: sleepHours(item.core, units),
      deep_h: sleepHours(item.deep, units),
      rem_h: sleepHours(item.rem, units),
      awake_h: sleepHours(item.awake, units),
      in_bed_h: sleepHours(item.inBed, units),
      sleep_start: at(item.sleepStart),
      sleep_end: at(item.sleepEnd),
      in_bed_start: at(item.inBedStart),
      in_bed_end: at(item.inBedEnd),
    };
    // Segment exports (Summarize Data off: one item per stage with qty + value) are not supported: a segment would
    // replace the night's total. Only the daily summary carries totalSleep / inBed.
    if (row.total_sleep_h === null && row.in_bed_h === null) {
      bump(rejected, "metric_sleep_not_summarized");
      continue;
    }
    total += 1;
    byKey.set(`${row.local_date}\u0000${source}`, row);
  }
  return total;
}

function parseMetrics(
  input: unknown[],
  rejected: ParsedPayload["rejected"],
): { rows: MetricRow[]; sleep: SleepRow[]; dup: number; ignored: number; ignoredNames: string[] } {
  const byKey = new Map<string, MetricRow>();
  const sleepByKey = new Map<string, SleepRow>();
  const ignoredNames = new Set<string>();
  let total = 0;
  let ignored = 0;
  for (const metric of input) {
    if (!isObject(metric)) {
      bump(rejected, "metric_not_object");
      continue;
    }
    const name = str(metric.name);
    if (!name) {
      bump(rejected, "metric_missing_name");
      continue;
    }
    if (!Array.isArray(metric.data)) {
      bump(rejected, "metric_missing_data");
      continue;
    }
    const items: unknown[] = metric.data;
    const units = str(metric.units);
    if (name === SLEEP_METRIC) {
      if (hasBadCharacters(units)) {
        bump(rejected, "metric_item_bad_characters");
        continue;
      }
      total += parseSleep(items, units, rejected, sleepByKey);
      continue;
    }
    if (!ALLOWED_METRIC_SET.has(name)) {
      ignored += items.length;
      const label = ignoredName(name);
      if (label && ignoredNames.size < 50) ignoredNames.add(label);
      continue;
    }
    const heartRate = HEART_RATE_METRICS.includes(name);
    for (const item of items) {
      if (!isObject(item)) {
        bump(rejected, "metric_item_not_object");
        continue;
      }
      const date = parseHaeDate(item.date ?? item.startDate ?? item.start);
      if (!date) {
        bump(rejected, "metric_item_bad_date");
        continue;
      }
      const source = str(item.source) ?? "";
      if (hasBadCharacters(source) || hasBadCharacters(units)) {
        bump(rejected, "metric_item_bad_characters");
        continue;
      }
      // heart_rate summaries carry Min / Avg / Max instead of qty.
      const qty = num(item.qty) ?? (name === "heart_rate" ? num(item.Avg ?? item.avg) : null);
      if (qty === null) {
        bump(rejected, "metric_item_no_qty");
        continue;
      }
      let qtyMin: number | null = null;
      let qtyMax: number | null = null;
      if (name === "heart_rate") {
        qtyMin = num(item.Min ?? item.min);
        qtyMax = num(item.Max ?? item.max);
      }
      const values = [qty, qtyMin ?? qty, qtyMax ?? qty];
      const outOfRange = heartRate
        ? values.some((v) => v < 20 || v > 250) || (qtyMin ?? qty) > qty || qty > (qtyMax ?? qty)
        : Math.abs(qty) > MAX_ABS_QTY;
      if (outOfRange) {
        bump(rejected, "metric_item_out_of_range");
        continue;
      }
      total += 1;
      const row: MetricRow = {
        name,
        metric_date: date.iso,
        local_ts: date.localTs,
        local_date: date.localDate,
        source,
        units,
        qty,
        qty_min: qtyMin,
        qty_max: qtyMax,
      };
      byKey.set(`${name}\u0000${date.localTs}\u0000${source}`, row);
    }
  }
  return {
    rows: [...byKey.values()],
    sleep: [...sleepByKey.values()],
    dup: total - byKey.size - sleepByKey.size,
    ignored,
    ignoredNames: [...ignoredNames].sort(),
  };
}

const PRAGUE_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" });

/** Calendar day of an instant in Europe/Prague (handles DST). */
export function pragueDate(epochMs: number): string {
  return PRAGUE_DAY.format(new Date(epochMs));
}

function workoutId(workout: Json, name: string, startEpochMs: number): string {
  const id = str(workout.id);
  if (id) return id;
  // Export v1 has no id. Deterministic fallback from the instant (not the formatted string with its
  // offset), so a re-export after a timezone change still upserts the same row.
  return `v1-${createHash("sha256").update(`${name}|${startEpochMs}`).digest("hex").slice(0, 32)}`;
}

function parseWorkouts(input: unknown[], rejected: ParsedPayload["rejected"]): { rows: WorkoutRow[]; dup: number } {
  const byId = new Map<string, WorkoutRow>();
  let total = 0;
  for (const workout of input) {
    if (!isObject(workout)) {
      bump(rejected, "workout_not_object");
      continue;
    }
    const name = str(workout.name);
    if (!name) {
      bump(rejected, "workout_missing_name");
      continue;
    }
    const start = parseHaeDate(workout.start);
    const end = parseHaeDate(workout.end);
    if (!start || !end) {
      bump(rejected, "workout_bad_start_or_end");
      continue;
    }
    if (end.epochMs < start.epochMs) {
      bump(rejected, "workout_end_before_start");
      continue;
    }
    if (hasBadCharacters(name) || hasBadCharacters(workout.id)) {
      bump(rejected, "workout_bad_characters");
      continue;
    }
    total += 1;
    const duration = num(workout.duration) ?? (end.epochMs - start.epochMs) / 1000;
    const hr = heartRates(workout);
    const row: WorkoutRow = {
      id: workoutId(workout, name, start.epochMs),
      workout_type: name,
      start_at: start.iso,
      end_at: end.iso,
      prague_date: pragueDate(start.epochMs),
      duration_s: duration,
      distance_m: quantity(workout.distance, toMetres),
      active_kcal: inRange(quantity(workout.activeEnergyBurned ?? workout.activeEnergy, toKcal), 0, 20_000),
      avg_hr: hr.avg,
      max_hr: hr.max,
    };
    byId.set(row.id, row);
  }
  return { rows: [...byId.values()], dup: total - byId.size };
}

export function parseHealthPayload(body: unknown): ParsedPayload {
  if (!isObject(body) || !isObject(body.data)) {
    throw new PayloadShapeError("expected { data: { metrics?: [], workouts?: [] } }");
  }
  const { metrics = [], workouts = [] } = body.data;
  if (!Array.isArray(metrics) || !Array.isArray(workouts)) {
    throw new PayloadShapeError("data.metrics and data.workouts must be arrays when present");
  }
  const itemCount =
    metrics.reduce<number>((n, m) => n + (isObject(m) && Array.isArray(m.data) ? m.data.length : 0), 0) +
    workouts.reduce<number>(
      (n, w) => n + 1 + (isObject(w) && Array.isArray(w.heartRateData) ? w.heartRateData.length : 0),
      0,
    );
  if (itemCount > MAX_ITEMS) {
    throw new PayloadShapeError(`too many items (${itemCount} > ${MAX_ITEMS}); enable Batch Requests in Health Auto Export`);
  }
  const rejected: ParsedPayload["rejected"] = {};
  const m = parseMetrics(metrics, rejected);
  const w = parseWorkouts(workouts, rejected);
  return {
    metrics: m.rows,
    sleep: m.sleep,
    workouts: w.rows,
    rejected,
    duplicatesCollapsed: m.dup + w.dup,
    ignoredMetrics: m.ignored,
    ignoredNames: m.ignoredNames,
    present: {
      // Same validation as the rows: a batch that stored nothing and had any metric rejection (e.g. [null], name "",
      // only bad samples) must not refresh freshness; a valid export with no samples does.
      metrics:
        Array.isArray(body.data.metrics) &&
        (m.rows.length > 0 || m.sleep.length > 0 || !Object.keys(rejected).some((reason) => reason.startsWith("metric_"))),
      workouts: Array.isArray(body.data.workouts) && (workouts.length === 0 || w.rows.length > 0),
    },
  };
}
