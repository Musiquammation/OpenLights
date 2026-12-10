#!/usr/bin/env bash
# make checklang : compiles everything without running it.
set -euo pipefail
cd "$(dirname "$0")/.."
status=0
echo "[checklang] protobuf (python codegen)"
bash scripts/venv.sh || status=1
echo "[checklang] typescript"
npx tsc --noEmit -p tsconfig.json || status=1
echo "[checklang] python"
.venv/bin/python -m compileall -q src/server >/dev/null || status=1
echo "[checklang] protobuf (javascript parse)"
node -e "require('protobufjs').loadSync('protocols/openlights.proto'); console.log('proto ok')" || status=1
if [[ $status -eq 0 ]]; then echo "[checklang] OK"; else echo "[checklang] FAILED"; fi
exit $status
