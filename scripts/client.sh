#!/usr/bin/env bash
# make client [-debug] : runs the web client locally (vite, reloads on code change).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/args.sh
debug=""
env_file=".env"
while [[ $# -gt 0 ]]; do
	case "$(normalize_arg "$1")" in
		debug) debug="--debug" ;;
		prod) env_file=".env.prod" ;;
		*) echo "unknown client argument: $1" >&2; exit 1 ;;
	esac
	shift
done
[[ -d node_modules ]] || npm install
node scripts/gen-options.mjs "$env_file" $debug
bash scripts/link-protocols.sh
exec npx vite
