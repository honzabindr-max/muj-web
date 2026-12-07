#!/usr/bin/env bash
# TARS Health — one admin command to switch everything off (GPT gate, povinná změna 7).
# Order = close the public surface first, then remove secrets, then data:
#   1. stop + disable ingest and sync (no new data, no new Notion writes)
#   2. remove the Caddy site (public endpoint gone)
#   3. invalidate the ingest token (remove all token hashes; ingest would answer 503 even if started)
#   4. clear the Notion page (one line "vypnuto, nečíst jako nulu"), then remove the Notion token and page id
#   5. delete all rows in tars_health (TRUNCATE: table files are replaced, no dead tuples left on disk)
# Every step runs even if an earlier one fails; the script exits non-zero and lists failed steps. Re-runnable.
# Usage on hz:  sudo /opt/tars-health/deploy/decommission.sh --yes
# Optional:     --drop-db   also drops database tars_health and its roles (irreversible)
# Keeps: /opt/tars-health binaries (harmless), backups (see README "Retence"), Notion page history, chat history.
set -uo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ "${1:-}" = "--yes" ] || { echo "usage: decommission.sh --yes [--drop-db]" >&2; exit 2; }
APP=/opt/tars-health
ETC=/etc/tars-health
NODE="$APP/node/bin/node"
failed=()

strip_keys() { # file regex
  [ -f "$1" ] || return 0
  local tmp; tmp="$(mktemp "$1.XXXXXX")" || return 1
  grep -vE "$2" "$1" > "$tmp" || true
  chmod 600 "$tmp" && chown root:root "$tmp" && mv "$tmp" "$1" || return 1
  ! grep -qE "$2" "$1"
}

echo "== 1. stop services"
systemctl disable --now tars-health-sync.timer tars-health-ingest.service >/dev/null 2>&1 || true
systemctl stop tars-health-sync.service >/dev/null 2>&1 || true
# A sync still running could write a summary read before TRUNCATE back to Notion: check every unit, not only ingest.
for unit in tars-health-ingest.service tars-health-sync.service tars-health-sync.timer; do
  systemctl is-active --quiet "$unit" && failed+=("1 $unit still active")
done
systemctl is-enabled --quiet tars-health-sync.timer 2>/dev/null && failed+=("1 tars-health-sync.timer still enabled")

echo "== 2. remove public endpoint"
if [ -f /etc/caddy/sites/tars-health.caddy ]; then
  rm -f /etc/caddy/sites/tars-health.caddy || failed+=("2 site file not removed")
else
  echo "site file already removed"
fi
# Validate and reload every run, so a re-run finishes a reload that failed after the file was removed.
{ caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy; } \
  || failed+=("2 caddy validate/reload (public route may still be loaded)")

echo "== 3. invalidate ingest token"
strip_keys "$ETC/ingest.env" '^TARS_HEALTH_INGEST_TOKEN_SHA256=' && echo "token hashes removed" || failed+=("3 token hash")

echo "== 4. clear Notion page, remove Notion secret"
# The Notion secret is removed only after the page was cleared, so a failed clear can be retried by re-running.
if grep -q '^TARS_HEALTH_NOTION_TOKEN=' "$ETC/sync.env" 2>/dev/null; then
  if systemd-run --quiet --wait --pipe --collect -p User=tars_health_sync -p EnvironmentFile="$ETC/sync.env" \
    "$NODE" "$APP/app/tars-health.cjs" clear-notion; then
    strip_keys "$ETC/sync.env" '^TARS_HEALTH_NOTION_(TOKEN|PAGE_ID)=' && echo "Notion secret removed" || failed+=("4 notion secret")
  else
    failed+=("4 notion page not cleared; Notion secret kept, re-run decommission (or clear the page by hand)")
  fi
else
  echo "no Notion token configured (page already cleared or never set up)"
  strip_keys "$ETC/sync.env" '^TARS_HEALTH_NOTION_PAGE_ID=' || failed+=("4 notion page id")
fi

echo "== 5. delete data"
db_exists="$(sudo -u postgres psql -Atc "select count(*) from pg_database where datname = 'tars_health'" -d postgres)"
db_rc=$?
if [ "$db_rc" -ne 0 ] || ! [[ "$db_exists" =~ ^[01]$ ]]; then
  failed+=("5 postgres query failed (rc $db_rc), data NOT deleted")
elif [ "$db_exists" = 1 ]; then
  sudo -u postgres psql -q -v ON_ERROR_STOP=1 -d tars_health \
    -c "set role tars_health_owner" \
    -c "truncate health_metrics, health_sleep, health_workouts, health_ingest_runs, health_sync_runs" || failed+=("5 truncate")
  left="$(sudo -u postgres psql -Atd tars_health -c "select (select count(*) from health_metrics)+(select count(*) from health_sleep)+(select count(*) from health_workouts)+(select count(*) from health_ingest_runs)+(select count(*) from health_sync_runs)")"
  bio="$(sudo -u postgres psql -Atd tars_health -c "select count(*) from health_workouts where active_kcal is not null or avg_hr is not null or max_hr is not null")"
  echo "rows left: ${left:-?}; workouts with kcal/heart rate left: ${bio:-?}"
  [ "$left" = 0 ] && [ "$bio" = 0 ] || failed+=("5 data still present or not verifiable (rows ${left:-?}, kcal/heart rate ${bio:-?})")
  if [ "${2:-}" = "--drop-db" ]; then
    echo "== drop database and roles"
    sudo -u postgres psql -q -v ON_ERROR_STOP=1 -d postgres \
      -c "drop database if exists tars_health with (force)" \
      -c "drop role if exists tars_health_ingest" -c "drop role if exists tars_health_sync" -c "drop role if exists tars_health_owner" \
      || failed+=("5 drop db")
  fi
else
  echo "database tars_health does not exist, nothing to delete"
fi

if [ "${#failed[@]}" -gt 0 ]; then
  printf 'DECOMMISSION NEÚPLNÝ, selhalo: %s\n' "${failed[@]}" >&2
  exit 1
fi
echo "DECOMMISSION OK. Zbývá mimo hz: zrušit Notion integraci TARS Health (revoke), smazat token z Klíčenky"
echo "(security delete-generic-password -s tars-health-ingest -a hae; totéž s -a hae-pending), smazat automatizaci v Health Auto Export."
