#!/usr/bin/env bash
# Mac only. Creates the ingest token without it ever being printed (DEC-012 D5):
#   - token: 32 random bytes, base64url (43 characters), stored in the macOS Keychain (service tars-health-ingest)
#   - hz gets only its SHA-256 (via set-secret.sh over ssh stdin)
#   - the clipboard gets "Bearer <token>" for the Health Auto Export header (Universal Clipboard to the iPhone),
#     and is cleared again after 120 s
#   bash tars/health/deploy/new-token.sh            first token
#   bash tars/health/deploy/new-token.sh --rotate   new token; hz accepts new + old until --finish
#   bash tars/health/deploy/new-token.sh --finish   hz accepts only the current Keychain token
#   bash tars/health/deploy/new-token.sh --copy     copy the existing header to the clipboard again
set -euo pipefail
SERVICE=tars-health-ingest
ACCOUNT=hae
mode="${1:-new}"
read_token() { security find-generic-password -s "$SERVICE" -a "$ACCOUNT" -w 2>/dev/null || true; }
hash_of() { printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; }
copy_header() {
  printf 'Bearer %s' "$1" | pbcopy
  ( sleep 120; [ "$(pbpaste)" = "Bearer $1" ] && printf '' | pbcopy ) >/dev/null 2>&1 &
  echo "Hlavička Authorization je ve schránce (smaže se za 120 s). V HAE: Headers → Key: Authorization, Value: vložit."
}
send_hashes() { printf '%s' "$1" | ssh hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_INGEST_TOKEN_SHA256; }

case "$mode" in
  new|--rotate)
    old="$(read_token)"
    [ "$mode" = new ] && [ -n "$old" ] && { echo "Token už v Klíčence je. Použij --rotate nebo --copy." >&2; exit 1; }
    token="$(openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n')"
    [ "${#token}" -ge 43 ] || { echo "generování selhalo" >&2; exit 1; }
    # Via `security -i` on stdin, so the token never appears in a process argument list (ps, exec audit logs).
    printf 'add-generic-password -U -s %s -a %s -l TARS-Health-ingest-token -w %s\n' "$SERVICE" "$ACCOUNT" "$token" | security -i >/dev/null 2>&1
    [ "$(read_token)" = "$token" ] || { echo "uložení do Klíčenky selhalo — nic neodesláno" >&2; exit 1; }
    hashes="$(hash_of "$token")"
    [ "$mode" = --rotate ] && [ -n "$old" ] && hashes="$hashes,$(hash_of "$old")"
    send_hashes "$hashes"
    copy_header "$token"
    ;;
  --finish)
    token="$(read_token)"; [ -n "$token" ] || { echo "v Klíčence není token" >&2; exit 1; }
    send_hashes "$(hash_of "$token")"
    echo "hz teď přijímá jen aktuální token."
    ;;
  --copy)
    token="$(read_token)"; [ -n "$token" ] || { echo "v Klíčence není token" >&2; exit 1; }
    copy_header "$token"
    ;;
  *) echo "usage: new-token.sh [--rotate|--finish|--copy]" >&2; exit 2 ;;
esac
