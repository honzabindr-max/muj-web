#!/usr/bin/env bash
# Proof that Postgres does not log health values for the TARS Health roles (GO step 5 evidence).
# Provokes a constraint error with a random marker as tars_health_ingest, then a control error as postgres
# in a temp table, and counts the marker in the current Postgres log. Expected: ingest 0, control >= 1.
# Usage on hz: sudo /opt/tars-health/deploy/verify-pg-log.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
m1="TARSPROBE-ingest-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
m2="TARSPROBE-control-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
# The client always gets the ERROR (even when the server does not log it): require it, so a probe that never ran
# (peer auth failed, role or table missing) cannot pass as "nothing logged".
# Debian's pg_wrapper fails for service users ("Invalid data directory"): use the version's psql on the socket.
pg_major="$(sudo -u postgres psql -Atc 'show server_version_num' | cut -c1-2)"
out1="$(sudo -u tars_health_ingest "/usr/lib/postgresql/$pg_major/bin/psql" -h /var/run/postgresql -d tars_health -qc \
  "insert into health_workouts (id, workout_type, start_at, end_at, prague_date, duration_s) values ('$m1', 'probe', now(), now() - interval '1 hour', current_date, 1)" \
  2>&1 >/dev/null || true)"
grep -q 'health_workouts_time_order' <<<"$out1" || { echo "ingest probe did not reach the check constraint" >&2; exit 1; }
out2="$(sudo -u postgres psql -d postgres -qc "create temp table probe (a text check (a <> '$m2')); insert into probe values ('$m2')" 2>&1 >/dev/null || true)"
grep -q 'probe_a_check' <<<"$out2" || { echo "control probe did not reach the check constraint" >&2; exit 1; }
sleep 1
logfile="$(sudo -u postgres psql -Atc "select pg_current_logfile()")"
datadir="$(sudo -u postgres psql -Atc "show data_directory")"
[ -n "$logfile" ] || { echo "no logging collector file; check journalctl -u postgresql instead" >&2; exit 1; }
case "$logfile" in /*) ;; *) logfile="$datadir/$logfile" ;; esac
ingest="$(grep -c "$m1" "$logfile" || true)"
control="$(grep -c "$m2" "$logfile" || true)"
echo "marker in PG log: ingest=$ingest control=$control (expected ingest=0, control>=1)"
[ "$ingest" = 0 ] && [ "$control" -ge 1 ] && echo "PG LOG CHECK OK" || { echo "PG LOG CHECK FAILED" >&2; exit 1; }
