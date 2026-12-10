#!/usr/bin/env bash
# make check [-last] [-section N]... : runs the tests.
# Tests live in src/client/debug/tests (vitest, sN_*.test.ts) and
# src/server/debug/tests (unittest, sN_*.py). N is the section number.
#   no argument : every section
#   -last       : the highest section number
#   -section N  : section N (can be repeated, can be combined with -last)
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
source scripts/args.sh

client_dir=src/client/debug/tests
server_dir=src/server/debug/tests

all_sections() {
	{ ls "$client_dir" "$server_dir" 2>/dev/null || true; } | sed -nE 's/^s([0-9]+)_.*/\1/p' | sort -n | uniq
}

selected=()
while [[ $# -gt 0 ]]; do
	case "$(normalize_arg "$1")" in
		last) selected+=("$(all_sections | tail -1)") ;;
		section)
			shift
			[[ $# -gt 0 ]] || { echo "-section needs a number" >&2; exit 1; }
			selected+=("$1") ;;
		[0-9]*) selected+=("$1") ;;
		*) echo "unknown check argument: $1" >&2; exit 1 ;;
	esac
	shift
done
if [[ ${#selected[@]} -eq 0 ]]; then
	mapfile -t selected < <(all_sections)
fi
mapfile -t selected < <(printf '%s\n' "${selected[@]}" | sort -n | uniq)

bash scripts/venv.sh >/dev/null
bash scripts/link-protocols.sh >/dev/null

failed=()
for section in "${selected[@]}"; do
	echo
	echo "==================== section $section ===================="
	client_tests=$(ls "$client_dir"/s"${section}"_*.test.ts 2>/dev/null || true)
	server_tests=$(cd "$server_dir" 2>/dev/null && ls s"${section}"_*.py 2>/dev/null || true)
	if [[ -z "$client_tests" && -z "$server_tests" ]]; then
		echo "no test in section $section"
		failed+=("$section(empty)")
		continue
	fi
	if [[ -n "$client_tests" ]]; then
		echo "--- client"
		# shellcheck disable=SC2086
		npx vitest run $client_tests || failed+=("$section(client)")
	fi
	if [[ -n "$server_tests" ]]; then
		echo "--- server"
		modules=$(echo "$server_tests" | sed -E 's/\.py$//; s/^/server.debug.tests./' | tr '\n' ' ')
		# shellcheck disable=SC2086
		(cd src && "$root/.venv/bin/python" -B -m unittest $modules) || failed+=("$section(server)")
	fi
done

echo
if [[ ${#failed[@]} -eq 0 ]]; then
	echo "[check] all selected sections passed: ${selected[*]}"
else
	echo "[check] FAILED: ${failed[*]}"
	exit 1
fi
