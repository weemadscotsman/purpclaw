#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== PurpClaw native-control certification =="
npm run ci:control
echo
echo "PURPCLAW_CONTROL_PLANE: CERTIFIED"
