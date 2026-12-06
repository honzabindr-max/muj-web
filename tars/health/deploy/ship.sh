#!/usr/bin/env bash
# Mac -> hz: build, copy, install. Requires GO (production change). Prints no secrets.
#   bash tars/health/deploy/ship.sh            build + copy + install
#   bash tars/health/deploy/ship.sh --check    build + copy + preflight only (changes nothing on hz)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
build="$(mktemp -d)/tars-health-bundle"
bash "$here/build.sh" "$build"
remote="/tmp/tars-health-bundle-$(date +%s)"
ssh hz "mkdir -m 700 $remote"
scp -q "$build"/* "hz:$remote/"
ssh hz "cd $remote && sha256sum -c --quiet SHA256SUMS && sudo bash install.sh ${1:-}; rc=\$?; rm -rf $remote; exit \$rc"
