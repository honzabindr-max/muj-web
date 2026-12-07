#!/usr/bin/env bash
# TARS Health — install / upgrade on hz (DEC-012 D1 = B). Run as root from the unpacked bundle directory:
#   sudo bash install.sh            preflight + install everything except the public Caddy site and the sync timer
#   sudo bash install.sh --site     the same + install the Caddy site (GO 8, only after the DNS record exists:
#                                   before that Caddy's ACME attempts fail and back off for hours)
#   sudo bash install.sh --check    preflight only, changes nothing
# Idempotent. Never prints secrets. Changes: OS users, /opt/tars-health, /etc/tars-health, Postgres DB tars_health
# + roles, systemd units, one Caddy site file. Does NOT touch other databases, other Caddy sites, Watcher, Vercel.
set -euo pipefail
cd "$(dirname "$0")"

NODE_VERSION="24.16.0"
APP=/opt/tars-health
ETC=/etc/tars-health
CADDY_SITE=/etc/caddy/sites/tars-health.caddy

say() { printf '%s\n' "$*"; }
die() { printf 'STOP: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
MIGRATIONS=(0*.sql)
[ -f "${MIGRATIONS[0]}" ] || die "missing migrations (0*.sql) in bundle"
for f in tars-health.cjs setup-db.sql grants.sql verify-db.sql tars-health-ingest.service \
         tars-health-sync.service tars-health-sync.timer tars-health.caddy set-secret.sh decommission.sh verify-pg-log.sh; do
  [ -f "$f" ] || die "missing $f in bundle"
done

# ---------- preflight (read-only) ----------
say "== preflight"
case "$(uname -m)" in
  x86_64) NODE_ARCH=x64 ;;
  aarch64) NODE_ARCH=arm64 ;;
  *) die "unsupported arch $(uname -m)" ;;
esac
command -v psql >/dev/null || die "psql missing"
command -v caddy >/dev/null || die "caddy missing"
systemctl is-active --quiet postgresql || die "postgresql not active"
systemctl is-active --quiet caddy || die "caddy not active"
PG_MAJOR="$(sudo -u postgres psql -Atc 'show server_version_num' | cut -c1-2)"
[ "$PG_MAJOR" -ge 15 ] || die "Postgres >= 15 required (log_parameter_max_length_on_error)"
# Peer auth on the local socket is how the service roles log in (no passwords anywhere).
# For each service role the first local pg_hba rule that matches it must be peer, e.g. (before 'local all all scram'):
#   local   tars_health     tars_health_ingest                      peer
#   local   tars_health     tars_health_sync                        peer
for role in tars_health_ingest tars_health_sync; do
  first="$(sudo -u postgres psql -Atc "select auth_method from pg_hba_file_rules where type='local' and ('all' = any(database) or 'tars_health' = any(database)) and ('all' = any(user_name) or '$role' = any(user_name)) order by line_number limit 1")"
  [ "$first" = peer ] || die "pg_hba: first local rule for $role is '${first:-none}', not peer; add 'local tars_health $role peer' above 'local all all'"
done
grep -q '^import /etc/caddy/sites/\*.caddy' /etc/caddy/Caddyfile || die "Caddyfile does not import /etc/caddy/sites/*.caddy"
ss -ltn '( sport = :8787 )' | grep -q 8787 && ! systemctl is-active --quiet tars-health-ingest && die "port 8787 already used by something else"
say "preflight ok (arch=$NODE_ARCH, pg=$PG_MAJOR, peer auth ok, caddy import ok)"
[ "${1:-}" = "--check" ] && exit 0

# ---------- OS users ----------
say "== OS users"
for u in tars_health_ingest tars_health_sync; do
  id -u "$u" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$u"
done

# ---------- Node runtime (official tarball, SHA-256 verified) ----------
say "== node $NODE_VERSION"
if [ "$("$APP/node/bin/node" -v 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  base="https://nodejs.org/dist/v$NODE_VERSION"
  tarball="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/$tarball" "$base/$tarball"
  curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "node tarball checksum mismatch"
  install -d -m 755 "$APP"
  rm -rf "$APP/node.new"
  install -d -m 755 "$APP/node.new"
  tar -xJf "$tmp/$tarball" -C "$APP/node.new" --strip-components=1 --no-same-owner
  rm -rf "$APP/node.old"; [ -d "$APP/node" ] && mv "$APP/node" "$APP/node.old"
  mv "$APP/node.new" "$APP/node"; rm -rf "$APP/node.old"
fi
"$APP/node/bin/node" -v

# ---------- app files ----------
say "== app"
install -d -m 755 "$APP/app" "$APP/deploy"
install -m 644 tars-health.cjs "$APP/app/tars-health.cjs"
for f in "${MIGRATIONS[@]}" setup-db.sql grants.sql verify-db.sql; do install -m 644 "$f" "$APP/deploy/$f"; done
for f in set-secret.sh decommission.sh verify-pg-log.sh; do install -m 750 "$f" "$APP/deploy/$f"; done
install -d -m 700 "$ETC"
for f in ingest.env sync.env; do [ -f "$ETC/$f" ] || install -m 600 /dev/null "$ETC/$f"; done
chown root:root "$ETC" "$ETC"/*.env; chmod 600 "$ETC"/*.env
# DEC-012 D4a: kcal and heart rate stay off the Notion page (and out of the LLM) unless a separate re-gate says otherwise.
grep -q '^TARS_HEALTH_PAGE_WORKOUT_DETAILS=' "$ETC/sync.env" || echo 'TARS_HEALTH_PAGE_WORKOUT_DETAILS=0' >> "$ETC/sync.env"
say "workout details on page: $(grep -m1 '^TARS_HEALTH_PAGE_WORKOUT_DETAILS=' "$ETC/sync.env" | cut -d= -f2) (expect 0)"

# ---------- database ----------
say "== database"
sudo -u postgres psql -q -v ON_ERROR_STOP=1 -d postgres -f "$APP/deploy/setup-db.sql"
# Every migration is idempotent (create/add ... if not exists, drop/add constraint), so all of them run on each install.
{ echo "set client_min_messages = warning; set role tars_health_owner;"; for f in "${MIGRATIONS[@]}"; do cat "$APP/deploy/$f"; done; cat "$APP/deploy/grants.sql"; } \
  | sudo -u postgres psql -q -1 -v ON_ERROR_STOP=1 -d tars_health
# Debian's psql wrapper (pg_wrapper) cannot read the cluster config as a service user ("Invalid data directory"),
# so the service users call the version's psql binary on the unix socket directly.
SVC_PSQL="/usr/lib/postgresql/$PG_MAJOR/bin/psql -h /var/run/postgresql"
for u in tars_health_ingest tars_health_sync; do
  got="$(sudo -u "$u" $SVC_PSQL -Atc 'show log_parameter_max_length' -d tars_health)"
  [ "$got" = 0 ] || die "$u: log_parameter_max_length is $got, expected 0"
done
say "db ok (roles log in over peer, parameter logging off)"

# ---------- systemd ----------
say "== systemd"
install -m 644 tars-health-ingest.service tars-health-sync.service tars-health-sync.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable tars-health-ingest.service >/dev/null
systemctl restart tars-health-ingest.service
sleep 2
systemctl is-active --quiet tars-health-ingest || die "ingest service failed to start (journalctl -u tars-health-ingest -n 30)"
# The sync timer is enabled only after the Notion secret is set (GO step 6): set-secret.sh does it.
# If it is already enabled, restart it so a changed schedule (OnCalendar) takes effect now.
if systemctl is-enabled --quiet tars-health-sync.timer; then
  systemctl reset-failed tars-health-sync.service 2>/dev/null || true
  systemctl restart tars-health-sync.timer
  say "sync timer restarted, next run: $(systemctl show tars-health-sync.timer -p NextElapseUSecRealtime --value)"
fi

# ---------- Caddy (GO 8 only) ----------
if [ "${1:-}" = "--site" ]; then
  say "== caddy"
  had_site=0
  [ -f "$CADDY_SITE" ] && { cp -p "$CADDY_SITE" "$CADDY_SITE.bak"; had_site=1; }
  install -m 644 tars-health.caddy "$CADDY_SITE"
  # The Caddyfile may use {$VARS} from the caddy unit's EnvironmentFile(s); load them (in a subshell, nothing
  # printed) so validate/reload adapt the config exactly like the service does.
  caddy_cmd() (
    for f in $(systemctl show caddy -p EnvironmentFiles --value | grep -oE '/[^ ]+'); do
      [ -r "$f" ] && { set -a; . "$f"; set +a; }
    done
    caddy "$@" --config /etc/caddy/Caddyfile --adapter caddyfile
  )
  if ! caddy_cmd validate >/dev/null 2>&1; then
    if [ "$had_site" = 1 ]; then mv "$CADDY_SITE.bak" "$CADDY_SITE"; else rm -f "$CADDY_SITE"; fi
    die "caddy validate failed, previous site file restored"
  fi
  rm -f "$CADDY_SITE.bak"
  # --force: a config Caddy already loaded would otherwise be skipped, and a backed-off ACME attempt would not retry.
  caddy_cmd reload --force >/dev/null 2>&1 || systemctl reload caddy
else
  say "== caddy: site not installed (run with --site at GO 8)"
fi

say "== local smoke (no token, expect 401 or 503)"
code=""
for _ in 1 2 3 4 5 6 7 8 9 10; do # the service needs a moment after (re)start
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8787/ingest -d '{}' || true)"
  { [ "$code" = 401 ] || [ "$code" = 503 ]; } && break
  sleep 1
done
say "POST /ingest without token -> $code"
[ "$code" = 401 ] || [ "$code" = 503 ] || die "unexpected status $code"

say "INSTALL OK. Keys set in env files (names only):"
for f in ingest.env sync.env; do printf '  %s: ' "$f"; { grep -oE '^[A-Z0-9_]+=' "$ETC/$f" || true; } | tr -d '=' | tr '\n' ' '; echo; done
