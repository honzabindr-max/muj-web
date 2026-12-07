#!/usr/bin/env bash
# Mac only. Creates the ingest token without it ever being printed (DEC-012 D5):
#   - token: 32 random bytes, base64url (43 characters), stored in the macOS Keychain (service tars-health-ingest)
#   - hz gets only its SHA-256 (via set-secret.sh over ssh stdin)
#   - the clipboard gets "Bearer <token>" for the Health Auto Export header (Universal Clipboard to the iPhone),
#     and is cleared again after 120 s
#   bash tars/health/deploy/new-token.sh            first token
#   bash tars/health/deploy/new-token.sh --rotate   pending token; hz accepts pending + current until --finish
#   bash tars/health/deploy/new-token.sh --finish   after the HAE header was changed: hz accepts only the pending
#                                                   token, which then becomes the current one in the Keychain
#   bash tars/health/deploy/new-token.sh --copy     copy the header again (the pending token during a rotation)
# The current token (account hae, the one the iPhone sends) is never overwritten before hz accepts its successor,
# and every step can simply be re-run after a failure (e.g. ssh down).
set -euo pipefail
SERVICE=tars-health-ingest
CURRENT=hae
PENDING=hae-pending
mode="${1:-new}"
read_token() { security find-generic-password -s "$SERVICE" -a "$1" -w 2>/dev/null || true; }
store_token() { # account token — via `security -i` on stdin, so the token never appears in a process argument list
  printf 'add-generic-password -U -s %s -a %s -l TARS-Health-ingest-token -w %s\n' "$SERVICE" "$1" "$2" | security -i >/dev/null 2>&1
  [ "$(read_token "$1")" = "$2" ] || { echo "uložení do Klíčenky selhalo — nic neodesláno" >&2; exit 1; }
}
new_token() {
  local t; t="$(openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n')"
  [ "${#t}" -ge 43 ] || { echo "generování selhalo" >&2; exit 1; }
  printf '%s' "$t"
}
drop_pending() {
  security delete-generic-password -s "$SERVICE" -a "$PENDING" >/dev/null 2>&1 \
    && [ -z "$(read_token "$PENDING")" ] \
    || { echo "smazání dočasného tokenu (hae-pending) z Klíčenky selhalo — spusť --finish znovu" >&2; exit 1; }
}
hash_of() { printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; }
copy_header() {
  printf 'Bearer %s' "$1" | pbcopy
  ( sleep 120; [ "$(pbpaste)" = "Bearer $1" ] && printf '' | pbcopy ) >/dev/null 2>&1 &
  echo "Hlavička Authorization je ve schránce (smaže se za 120 s). V HAE: Headers → Key: Authorization, Value: vložit."
}
send_hashes() {
  printf '%s' "$1" | ssh hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_INGEST_TOKEN_SHA256 \
    || { echo "odeslání na hz selhalo — Klíčenka je beze změny stavu, spusť stejný příkaz znovu" >&2; exit 1; }
}

case "$mode" in
  new)
    current="$(read_token "$CURRENT")"
    if [ -z "$current" ]; then current="$(new_token)"; store_token "$CURRENT" "$current"; fi
    send_hashes "$(hash_of "$current")" # re-run after a failed ssh resends the same token
    copy_header "$current"
    ;;
  --rotate)
    current="$(read_token "$CURRENT")"; [ -n "$current" ] || { echo "v Klíčence není token, použij bez parametru" >&2; exit 1; }
    pending="$(read_token "$PENDING")"
    if [ -n "$pending" ] && [ "$pending" = "$current" ]; then drop_pending; pending=""; fi # leftover of a finished rotation
    if [ -z "$pending" ]; then pending="$(new_token)"; store_token "$PENDING" "$pending"; fi # re-run reuses it
    send_hashes "$(hash_of "$pending"),$(hash_of "$current")"
    copy_header "$pending"
    echo "Až bude nová hlavička v HAE a import projde, spusť: bash tars/health/deploy/new-token.sh --finish"
    ;;
  --finish)
    pending="$(read_token "$PENDING")"
    if [ -n "$pending" ]; then
      send_hashes "$(hash_of "$pending")"
      store_token "$CURRENT" "$pending"
      drop_pending
    else
      current="$(read_token "$CURRENT")"; [ -n "$current" ] || { echo "v Klíčence není token" >&2; exit 1; }
      send_hashes "$(hash_of "$current")"
    fi
    echo "hz teď přijímá jen aktuální token."
    ;;
  --copy)
    token="$(read_token "$PENDING")"; [ -n "$token" ] && echo "(probíhá rotace: kopíruju nový token)"
    [ -n "$token" ] || token="$(read_token "$CURRENT")"
    [ -n "$token" ] || { echo "v Klíčence není token" >&2; exit 1; }
    copy_header "$token"
    ;;
  *) echo "usage: new-token.sh [--rotate|--finish|--copy]" >&2; exit 2 ;;
esac
