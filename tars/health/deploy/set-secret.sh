#!/usr/bin/env bash
# Store one TARS Health secret without echoing it, then restart what uses it.
#   piped:        printf '%s' "$value" | ssh hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_INGEST_TOKEN_SHA256
#   interactive:  ssh -t hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_NOTION_TOKEN
set -euo pipefail
key="${1:-}"
case "$key" in
  TARS_HEALTH_INGEST_TOKEN_SHA256) file=/etc/tars-health/ingest.env; unit=tars-health-ingest.service ;;
  TARS_HEALTH_NOTION_TOKEN|TARS_HEALTH_NOTION_PAGE_ID|TARS_HEALTH_STRENGTH_TARGET|TARS_HEALTH_PAGE_WORKOUT_DETAILS) file=/etc/tars-health/sync.env; unit=tars-health-sync.timer ;;
  *) echo "usage: set-secret.sh <TARS_HEALTH_INGEST_TOKEN_SHA256|TARS_HEALTH_NOTION_TOKEN|TARS_HEALTH_NOTION_PAGE_ID|TARS_HEALTH_STRENGTH_TARGET|TARS_HEALTH_PAGE_WORKOUT_DETAILS>" >&2; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
if [ -t 0 ]; then
  read -rsp "$key (vlož a Enter, nic se nezobrazí): " val
  echo
else
  IFS= read -r val || true
fi
val="${val//$'\r'/}"
val="$(printf '%s' "$val" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
[ -n "$val" ] || { echo "prázdná hodnota — nic nezměněno" >&2; exit 1; }
case "$key" in
  TARS_HEALTH_INGEST_TOKEN_SHA256) [[ "$val" =~ ^[0-9a-f]{64}(,[0-9a-f]{64})?$ ]] || { echo "očekávám 1–2 SHA-256 hex oddělené čárkou — nic nezměněno" >&2; exit 1; } ;;
  TARS_HEALTH_NOTION_PAGE_ID) [[ "$val" =~ ^[0-9a-fA-F-]{32,36}$ ]] || { echo "neplatné page id — nic nezměněno" >&2; exit 1; } ;;
  TARS_HEALTH_STRENGTH_TARGET) [[ "$val" =~ ^[1-9]$ ]] || { echo "cíl 1–9 — nic nezměněno" >&2; exit 1; } ;;
  TARS_HEALTH_PAGE_WORKOUT_DETAILS) [[ "$val" =~ ^[01]$ ]] || { echo "0 nebo 1 — nic nezměněno" >&2; exit 1; } ;;
esac
umask 077
tmp="$(mktemp "$file.XXXXXX")"
grep -v "^$key=" "$file" > "$tmp" 2>/dev/null || true
printf '%s=%s\n' "$key" "$val" >> "$tmp"
chmod 600 "$tmp"; chown root:root "$tmp"
mv "$tmp" "$file"
echo "$key uloženo (${#val} znaků)."
if [ "$unit" = tars-health-ingest.service ]; then
  systemctl restart tars-health-ingest.service && echo "ingest restartován"
elif grep -q '^TARS_HEALTH_NOTION_TOKEN=' "$file" && grep -q '^TARS_HEALTH_NOTION_PAGE_ID=' "$file"; then
  systemctl enable --now tars-health-sync.timer >/dev/null && echo "sync timer zapnutý"
fi
echo "Klíče v $(basename "$file"):"; grep -oE '^[A-Z0-9_]+=' "$file" | tr -d '='
