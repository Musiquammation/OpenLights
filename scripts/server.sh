#!/usr/bin/env bash
# make server [-debug] [-import] : runs the Python server.
#   -debug  : verbose logs + seeds synthetic events around GPS_DOTS_STARTPOS
#   -import : forces a new import of the traffic lights from OpenStreetMap
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/args.sh
flags=()
env_file=".env"
while [[ $# -gt 0 ]]; do
	case "$(normalize_arg "$1")" in
		debug) flags+=(--debug) ;;
		import) flags+=(--import) ;;
		prod) env_file=".env.prod" ;;
		*) echo "unknown server argument: $1" >&2; exit 1 ;;
	esac
	shift
done
bash scripts/venv.sh
root="$PWD"
cd src
exec "$root/.venv/bin/python" -B -m server.server --env "$root/$env_file" "${flags[@]}"
