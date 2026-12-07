import { pragueDate } from "./parse";
import { addDays, type BodySummary, type Freshness, type RhythmEvidence, type TypeFreshness, type WeekSummary, type WorkoutItem } from "./summary";

/**
 * Page model for the Notion page "🩺 Zdraví — Apple Health" (DEC-012 D2, page contract).
 * Pure function: no I/O, so the text the LLM reads is fully unit-tested.
 *
 * Contract: period, last successful import, last sync, week summary, last 5 workouts, freshness state.
 * Missing or stale data must never read as zero: every number line carries the data state.
 */

export type PageBlock =
  | { type: "heading"; text: string }
  | { type: "paragraph"; text: string }
  | { type: "bullet"; text: string }
  | { type: "callout"; text: string; emoji: string };

const TZ = "Europe/Prague";

const cs = (n: number, digits = 0) =>
  n.toLocaleString("cs-CZ", { minimumFractionDigits: digits, maximumFractionDigits: digits });

export function csDay(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  return `${Number(d)}. ${Number(m)}. ${y}`;
}

function csDayShort(isoDate: string): string {
  const [, m, d] = isoDate.split("-");
  return `${Number(d)}. ${Number(m)}.`;
}

const DATE_TIME = new Intl.DateTimeFormat("cs-CZ", {
  timeZone: TZ,
  day: "numeric",
  month: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const TIME = new Intl.DateTimeFormat("cs-CZ", { timeZone: TZ, hour: "numeric", minute: "2-digit" });

export function csDateTime(iso: string): string {
  return DATE_TIME.format(new Date(iso));
}

export type PageInput = {
  summary: WeekSummary;
  workouts: WorkoutItem[];
  freshness: Freshness;
  rhythm: RhythmEvidence;
  syncedAt: string; // ISO
  maxAgeHours: number;
  /**
   * Show kcal and heart rate on the page (= in the LLM context). Off by default: GPT re-gate D4a (DEC-012, 2026-12-06)
   * allows storing them only; showing them (variant B) needs a separate re-gate after the 7-day pilot.
   */
  workoutDetails?: boolean;
  /** Weekly averages of the watch metrics (DEC-012 D6c). Omitted = section not shown. */
  body?: BodySummary;
};

/** The page is valid this long after a sync; the timer syncs daily, so a valid page is always newer than this. */
export const PAGE_VALID_HOURS = 26;

/** Start (00:00) of a calendar day in Europe/Prague as epoch ms. Midnight is never inside a DST gap there. */
export function pragueMidnightMs(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  for (const offsetHours of [1, 2]) {
    const ms = Date.UTC(y!, m! - 1, d!) - offsetHours * 3_600_000;
    if (pragueDate(ms) === isoDate && pragueDate(ms - 1) !== isoDate) return ms;
  }
  throw new Error(`no Prague midnight for ${isoDate}`);
}

/**
 * The page stops being valid at the earliest of: sync + PAGE_VALID_HOURS; the moment a data type that is fresh now
 * crosses maxAgeHours (lastAt + maxAgeHours), otherwise data imported 29 h before the sync would read as fresh for
 * another 26 h; and the end of the shown week (Monday 00:00 Prague), so a Sunday page is never read as "this week"
 * on Monday.
 */
export function pageValidUntilMs(f: Freshness, syncedAt: string, maxAgeHours: number, weekEnd?: string): number {
  let until = Date.parse(syncedAt) + PAGE_VALID_HOURS * 3_600_000;
  if (weekEnd) until = Math.min(until, pragueMidnightMs(addDays(weekEnd, 1)));
  for (const t of [f.metrics, f.workouts]) {
    if (t.status === "fresh" && t.lastAt) until = Math.min(until, Date.parse(t.lastAt) + maxAgeHours * 3_600_000);
  }
  return until;
}

function typeState(label: string, f: TypeFreshness, maxAgeHours: number): string {
  if (f.status === "never") return `${label}: ŽÁDNÁ DATA (import neproběhl)`;
  if (f.status === "stale") return `${label}: ZASTARALÁ (poslední import před ${cs(f.ageHours ?? 0)} h, limit ${maxAgeHours} h)`;
  return `${label}: čerstvá (import před ${cs(f.ageHours ?? 0, 1)} h)`;
}

function freshnessCallout(f: Freshness, syncedAt: string, maxAgeHours: number, weekEnd: string): PageBlock {
  const statuses = [f.metrics.status, f.workouts.status];
  const emoji = statuses.every((x) => x === "fresh") ? "✅" : statuses.every((x) => x === "never") ? "❌" : "⚠️";
  const validUntil = csDateTime(new Date(pageValidUntilMs(f, syncedAt, maxAgeHours, weekEnd)).toISOString());
  return {
    type: "callout",
    emoji,
    text:
      `Stav dat — ${typeState("metriky z hodinek (kroky, spánek, tep…)", f.metrics, maxAgeHours)}; ${typeState("tréninky", f.workouts, maxAgeHours)}. ` +
      `Stránka platí do ${validUntil}; po tomto čase ji celou ber jako ZASTARALOU. ` +
      "Co není čerstvé, není nula a není zanedbání.",
  };
}

function metricLine(label: string, value: string, withData: number, elapsed: number, missing: string[], trusted: boolean): string {
  if (withData === 0) return `${label}: bez dat (≠ nula)`;
  const gaps = missing.length === 0 ? "" : ` · bez dat: ${missing.join(", ")} (≠ nula)`;
  return `${label}: ${value} (dny s daty ${withData}/${elapsed})${gaps}${trusted ? "" : " · data neúplná"}`;
}

export function renderHealthPage(input: PageInput): PageBlock[] {
  const { summary: s, workouts, freshness: f, rhythm, syncedAt, maxAgeHours } = input;
  const metricsTrusted = f.metrics.status === "fresh";
  const workoutsTrusted = f.workouts.status === "fresh";
  const blocks: PageBlock[] = [
    {
      type: "paragraph",
      text: "Generuje služba TARS Health (Apple Health → Health Auto Export). Stránku needitovat, každá synchronizace ji přepíše. Jen důkaz pro ❓ návrh: do Mapy života zapisuje jen modul Plánovač po výslovném potvrzení.",
    },
    freshnessCallout(f, syncedAt, maxAgeHours, s.weekEnd),
    {
      type: "paragraph",
      text: `Období: ${csDayShort(s.weekStart)}–${csDay(s.weekEnd)} (týden po–ne, Europe/Prague), stav k ${csDay(s.today)}.`,
    },
    { type: "paragraph", text: `Poslední úspěšný import: ${f.lastIngestAt ? csDateTime(f.lastIngestAt) : "nikdy"}.` },
    { type: "paragraph", text: `Poslední synchronizace stránky: ${csDateTime(syncedAt)}.` },
    { type: "heading", text: "Tento týden" },
  ];

  const missingSteps = s.days.filter((d) => d.steps === null).map((d) => csDayShort(d.day));
  const missingKm = s.days.filter((d) => d.km === null).map((d) => csDayShort(d.day));
  blocks.push({ type: "bullet", text: metricLine("Chůze a běh", `${cs(s.walkingRunningKm, 1)} km`, s.kmDays, s.daysElapsed, missingKm, metricsTrusted) });
  blocks.push({ type: "bullet", text: metricLine("Kroky", cs(s.steps), s.stepDays, s.daysElapsed, missingSteps, metricsTrusted) });
  blocks.push({
    type: "bullet",
    text:
      s.workouts.length === 0
        ? `Tréninky v Apple Health: žádné zaznamenané${workoutsTrusted ? "" : " (data neúplná, ≠ nula)"}`
        : `Tréninky v Apple Health: ${s.workouts.map((w) => `${w.type} ${w.count}× (${cs(w.minutes)} min)`).join(", ")}${workoutsTrusted ? "" : " (data neúplná)"}`,
  });
  const strengthDays = s.strengthDays.map(csDayShort).join(", ") || "—";
  blocks.push({
    type: "bullet",
    text: workoutsTrusted
      ? `Posilovna podle Apple Health: ${rhythm.done}/${rhythm.target} · dny: ${strengthDays} — důkaz pro ❓ návrh, ne zápis.`
      : `Posilovna podle Apple Health: ${rhythm.done}/${rhythm.target} · dny: ${strengthDays} — data tréninků nejsou čerstvá: nelze použít jako důkaz ani pro hodnocení zanedbání.`,
  });
  if (s.duplicateWorkoutsMerged > 0) {
    blocks.push({ type: "bullet", text: `Sloučené duplicitní tréninky (Watch + iPhone): ${s.duplicateWorkoutsMerged}` });
  }

  if (input.body) blocks.push(...bodyBlocks(input.body, metricsTrusted));

  blocks.push({ type: "heading", text: "Posledních 5 tréninků" });
  if (workouts.length === 0) {
    blocks.push({ type: "bullet", text: "Žádné tréninky v datech." });
  } else {
    for (const w of workouts) {
      const km = w.km === null || w.km === 0 ? "" : ` · ${cs(w.km, 1)} km`;
      const details = input.workoutDetails
        ? `${w.kcal === null ? "" : ` · ${cs(w.kcal)} kcal`}${w.avgHr === null ? "" : ` · tep ø ${cs(w.avgHr)}${w.maxHr === null ? "" : ` / max ${cs(w.maxHr)}`}`}`
        : "";
      blocks.push({ type: "bullet", text: `${csDayShort(w.pragueDate)} ${TIME.format(new Date(w.start))} ${w.type} · ${cs(w.minutes)} min${km}${details}` });
    }
  }
  return blocks;
}

function weekValue(value: number | null, days: number, of: number, unit: string, digits: number): string {
  return value === null ? `bez dat (≠ nula)` : `ø ${cs(value, digits)} ${unit} (dny s daty ${days}/${of})`;
}

/**
 * DEC-012 D6c/D6d: weekly means only, compared with last week, with days that have data. Description, no judgement.
 * A metric with no data in either week is left out (the paragraph says that this is not a zero).
 */
function bodyBlocks(b: BodySummary, trusted: boolean): PageBlock[] {
  const suffix = trusted ? "" : " · data neúplná";
  const blocks: PageBlock[] = [
    { type: "heading", text: "Tělo a spánek (týdenní průměry)" },
    {
      type: "paragraph",
      text:
        "Jen popis čísel a trendu z hodinek, ne zdravotní hodnocení ani diagnóza; při obavách lékař. " +
        "Tento týden = po–dnes, minulý týden = celý po–ne. Metrika bez dat se nezobrazuje a není nula.",
    },
  ];
  const s = b.sleep;
  if (s.nights > 0 || s.lastNights > 0) {
    const now =
      s.avgHours === null
        ? "tento týden bez dat (≠ nula)"
        : `ø ${cs(s.avgHours, 1)} h/noc (noci s daty ${s.nights}/${b.daysElapsed})` +
          `${s.avgDeep === null ? "" : ` · hluboký ø ${cs(s.avgDeep, 1)} h`}${s.avgRem === null ? "" : ` · REM ø ${cs(s.avgRem, 1)} h`}`;
    const before = s.lastAvgHours === null ? "" : ` · minulý týden ø ${cs(s.lastAvgHours, 1)} h/noc (${s.lastNights}/7)`;
    blocks.push({ type: "bullet", text: `Spánek: ${now}${before}${suffix}` });
  }
  for (const line of b.lines) {
    if (line.thisDays === 0 && line.lastDays === 0) continue;
    const now = line.thisWeek === null ? "tento týden bez dat (≠ nula)" : weekValue(line.thisWeek, line.thisDays, b.daysElapsed, line.unit, line.digits);
    const before = line.lastWeek === null ? "" : ` · minulý týden ø ${cs(line.lastWeek, line.digits)} ${line.unit} (${line.lastDays}/7)`;
    blocks.push({ type: "bullet", text: `${line.label}: ${now}${before}${suffix}` });
  }
  if (blocks.length === 2) blocks.push({ type: "bullet", text: "Zatím žádná data spánku ani dalších metrik z hodinek (≠ nula)." });
  return blocks;
}

/** Plain-text rendering of the same model (CLI report, tests). */
export function pageToText(blocks: PageBlock[]): string {
  return blocks
    .map((b) => {
      switch (b.type) {
        case "heading":
          return `\n## ${b.text}`;
        case "bullet":
          return `- ${b.text}`;
        case "callout":
          return `${b.emoji} ${b.text}`;
        default:
          return b.text;
      }
    })
    .join("\n");
}
