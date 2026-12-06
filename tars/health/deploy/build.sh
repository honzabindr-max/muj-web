#!/usr/bin/env bash
# Build the TARS Health deploy bundle on the Mac: one self-contained CommonJS file (pg included) + deploy files.
#   bash tars/health/deploy/build.sh <out-dir>
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
out="${1:?usage: build.sh <out-dir>}"
mkdir -p "$out"
cd "$root"
npx esbuild tars/health/service/cli.ts --bundle --platform=node --target=node24 --format=cjs \
  --external:pg-native --legal-comments=none --log-level=warning --outfile="$out/tars-health.cjs"
cp tars/health/db/migrations/0001_health_tables.sql "$out/"
cp tars/health/deploy/{install.sh,set-secret.sh,decommission.sh,verify-pg-log.sh,setup-db.sql,grants.sql,verify-db.sql} "$out/"
cp tars/health/deploy/{tars-health-ingest.service,tars-health-sync.service,tars-health-sync.timer,tars-health.caddy} "$out/"
(cd "$out" && rm -f SHA256SUMS && shasum -a 256 -- $(ls | grep -vx SHA256SUMS) > SHA256SUMS.tmp && mv SHA256SUMS.tmp SHA256SUMS)
echo "bundle: $out ($(du -sh "$out" | cut -f1))"
