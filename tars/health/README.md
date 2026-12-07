# TARS Health — Apple Health → TARS (DEC-012)

Status and decisions: [docs/h2/DECISIONS.md#dec-012](../../docs/h2/DECISIONS.md#dec-012). Production is **not approved** yet
(GPT gate 2026-12-05: ADJUST). Every step marked **GO** below needs the owner's explicit GO first.

## What it does

```
iPhone: Health Auto Export (REST API automation, JSON v2)
   │  HTTPS POST, Authorization: Bearer <token>
   ▼
hz: Caddy  tars-health.good-inventions.work/ingest   (TLS, 4 MB cap, no access log)
   ▼
hz: tars-health-ingest.service  127.0.0.1:8787  (node, user tars_health_ingest)
   │  allowlist only, idempotent upsert, counts-only logs, rate limits
   ▼
hz: Postgres DB tars_health  (peer auth over the local socket, no passwords; parameter logging off)
   ▲
hz: tars-health-sync.timer  daily 07:05 + Sun 18:30 Europe/Prague  (user tars_health_sync)
   │  one-way, aggregate only
   ▼
Notion page "🩺 Zdraví — Apple Health" (integration shared with this page only)
   ▼
🛰 TARS modules read the page (Ranní brief, Nedělní debrief, modul Život). Mapa života is still written only by Plánovač.
```

Stored (allowlist, DEC-012 D4, widened by the owner's decision D6 on 2026-12-07): the Health Metrics an Apple Watch
measures (`ALLOWED_METRICS` in `parse.ts`: activity, heart, breathing and oxygen, mobility, environment; daily value,
device source name as dedupe key; `heart_rate` as daily min / average / max), sleep as one row per night in
`health_sleep` (hours per stage + start / end, summarised export only); workouts id, type, start, end, Prague day, duration, distance and — owner's decision 2026-12-05, GPT re-gate D4a
GO option A 2026-12-06 — active energy (kcal), average and max heart rate (one number each per workout). **Not stored:** raw
JSON, GPS route, any sample series (heart rate, beat-to-beat HRV, sleep segments), nutrition, glucose, insulin, alcohol,
sexual activity, body measurements, AFib burden, ECG, symptoms, cycle tracking, medications, state of mind (counted as
`ignoredMetrics` and dropped; the ingest log names ignored metrics without values, sensitive names never). The database
enforces the metric allowlist, heart rate 20–250 bpm with min <= avg <= max, sleep stages 0–24 h, workout
`avg_hr <= max_hr` and kcal 0–20 000 with check constraints;
missing values are NULL, never 0. kcal and heart rate are **not**
shown on the Notion page per workout (= not in the LLM context); the page shows only weekly means of the watch metrics
compared with last week (D6c), described, never judged (D6d). `install.sh` writes `TARS_HEALTH_PAGE_WORKOUT_DETAILS=0`;
setting it to 1 (variant B) needs a separate re-gate after the 7-day pilot.

Code: `parse.ts` (allowlist parser), `store.ts` (upsert, ingest run log, purge), `summary.ts` (Prague week, dedupe of
overlapping workouts, freshness), `render.ts` (page text), `notion.ts` (page replace), `service/` (HTTP server, sync,
purge, CLI), `deploy/` (everything for hz). Tests: `npx vitest run tars/health` (real local Postgres).

## Runbook (each step = one GO)

All commands run on the owner's Mac from the repo root. None prints a secret.

**GO 5 — DB, roles, OS users, service on hz (no public endpoint yet: the Caddy site comes in GO 8).**
pg_hba on hz needs a peer rule per service role above `local all all scram-sha-256` (added 2026-12-07, backup
`pg_hba.conf.bak-tars-health-*`):

```
local   tars_health     tars_health_ingest                      peer
local   tars_health     tars_health_sync                        peer
```

Preflight only (changes nothing):

```bash
bash tars/health/deploy/ship.sh --check
```

Install:

```bash
bash tars/health/deploy/ship.sh
```

Evidence (settings, grants, peer rule, row counts — no data):

```bash
ssh hz 'sudo -u postgres psql -v ON_ERROR_STOP=1 -d tars_health -f /opt/tars-health/deploy/verify-db.sql'
```

Proof that Postgres does not log health values for the service roles:

```bash
ssh hz 'sudo /opt/tars-health/deploy/verify-pg-log.sh'
```

Backups: check whether hz dumps all databases (then tars_health lands in those backups; retention = their retention):

```bash
ssh hz 'sudo grep -rlE "pg_dump|pg_basebackup|pgbackrest|restic|borg" /etc/cron* /etc/systemd/system 2>/dev/null; sudo systemctl list-timers --all --no-pager | grep -iE "backup|dump" || true'
```

**GO 6 — Notion page + integration.** Owner creates an internal integration "TARS Health" (capabilities: read + update +
insert content; no user info), creates the page "🩺 Zdraví — Apple Health" under 🛰 TARS and shares only that page with
the integration. Copy the token in Notion on the Mac (desktop app or Chrome), never in an agent-driven browser pane:
there the Copy button cannot reach the clipboard and Notion shows the token as plain text instead (2026-12-07: token
landed in an agent transcript and had to be rotated). From the clipboard, nothing echoed:

```bash
pbpaste | ssh hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_NOTION_TOKEN; printf '' | pbcopy
```

Or interactive (nothing is echoed):

```bash
ssh -t hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_NOTION_TOKEN
```

```bash
ssh -t hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_NOTION_PAGE_ID
```

The second call enables the sync timer. First sync now:

```bash
ssh hz 'sudo systemctl start tars-health-sync.service; sudo journalctl -u tars-health-sync -n 5 --no-pager -o cat'
```

**GO 7 — token.** Generates the token on the Mac, stores it in the Keychain, sends only its SHA-256 to hz, puts the
`Bearer …` header on the clipboard for 120 s:

```bash
bash tars/health/deploy/new-token.sh
```

Rotation: `--rotate` (pending token in the Keychain, hz accepts pending + current), set the new header in HAE, then
`--finish` (hz accepts only the new token, which becomes current). Any step can be re-run after a failure. Copy again: `--copy`.

**GO 8 — public endpoint.** Cloudflare DNS: `A tars-health` → public IPv4 of hz, **DNS only** (grey cloud), so Caddy
gets its own certificate and Cloudflare never sees the payload. After the DNS record exists, install the site:

```bash
bash tars/health/deploy/ship.sh --site
```

Check:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://tars-health.good-inventions.work/ingest -d '{}'
```

Expected `401`.

**GO 9 — production E2E with synthetic data** (the repo fixture, no personal data):

```bash
security find-generic-password -s tars-health-ingest -a hae -w | sed 's/^/Authorization: Bearer /' | curl -s -H @- -H 'content-type: application/json' --data-binary @tars/health/__tests__/fixtures/sample-v2.json https://tars-health.good-inventions.work/ingest
```

Then delete the synthetic rows before the pilot (decommission step 4 only):

```bash
ssh hz 'sudo -u postgres psql -q -d tars_health -c "set role tars_health_owner" -c "truncate health_metrics, health_sleep, health_workouts, health_ingest_runs, health_sync_runs"'
```

**GO 10** — rules v0.34 ([RULES-v0.34-PATCH.md](./RULES-v0.34-PATCH.md), Opus writes Notion).
**GO 11** — Health Auto Export on the iPhone (settings below). **GO 12** — 7-day pilot: compare kcal, average and max heart rate
with the Apple Health app (numbers stay out of chat logs where possible), then re-gate for variant B.

## Health Auto Export settings

- Automation type: REST API. URL `https://tars-health.good-inventions.work/ingest`. Method POST.
- Headers: `Authorization` = clipboard value from `new-token.sh`.
- Export format: JSON, **Export Version 2**.
- Data: one automation **Health Metrics** with every metric the watch measures (anything outside the allowlist is
  dropped on the server and only counted), one automation **Workouts**; route data off.
  Workout metrics (heart-rate series) only if the workout export lacks average/max heart rate without them; the service
  reduces a series to average + max and never stores it.
- Date range: **Default** (previous day + today) only. Not **Today**: the last export before midnight would leave the
  rest of that day (and a late workout) missing for good. **Never "Since Last Sync"** (a partial batch would
  overwrite a day's total).
- Summarize Data: on, Time Grouping: **Day**.
- Batch Requests: on.
- Sync Cadence: every 1 hour. Metrics and workouts are two separate automations in HAE; the page tracks freshness for
  each (stale after 30 h without a successful import of that type) and states its own expiry (26 h after the sync).

## Retention and decommission

- Normalised rows stay until deleted by hand (D4). Ingest and sync run logs hold counts only.
- One command switches everything off, in this order: stop services, remove the public site, invalidate the ingest
  token, clear the Notion page and remove the Notion secret, TRUNCATE all rows. Every step runs even if one fails;
  failures are listed and the exit code is non-zero. `--drop-db` also drops the database and roles:

```bash
ssh hz 'sudo /opt/tars-health/deploy/decommission.sh --yes'
```

- Not covered by that command, documented here: server backups (retention of the hz backup job, see GO 5 check),
  Notion page history (Notion keeps page versions; delete the page itself to remove them), Claude conversation
  history (TARS chats that quoted the page), Keychain entry `tars-health-ingest`, the HAE automation on the iPhone.
