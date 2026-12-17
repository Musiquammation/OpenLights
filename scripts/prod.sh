#!/usr/bin/env bash
# make prod [-nodb | -db <file>] : deploys master to the production server (Northflank follows the `prod` branch).
#   1. downloads the production database (kept in dist/data/backups/); stops when it has no
#      light (the container lost its disk): nothing would be worth restoring
#   2. increments VERSION_CODE (src/server/version.py), commits "Release N" on master,
#      pushes master and fast-forwards `prod` to it
#   3. asks GET /api/version every 5 s until the new server answers N
#   4. overwrites the database of the new server with the one of step 1
#   5. publishes the web client on GitHub Pages (scripts/gh-pages.sh, built with .env.prod)
#   Needs .env.prod (SERVER_URL, ADMIN_KEY = the Northflank secret): stops before any commit without it.
#   -nodb : skips steps 1 and 4 (first deployment, the running server has no admin endpoint)
#   -db <file> : skips step 1, step 4 restores <file> (recovery of an emptied production)
# The events sent to the production between steps 1 and 4 are lost.
# PROD_TIMEOUT_S (default 1200) bounds the wait of step 3.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/args.sh

transfer_db=1
restore_file=""
while [[ $# -gt 0 ]]; do
	case "$(normalize_arg "$1")" in
		nodb) transfer_db=0 ;;
		db)
			[[ $# -ge 2 ]] || { echo "prod -db needs a file" >&2; exit 1; }
			restore_file="$2"; shift ;;
		*) echo "unknown prod argument: $1" >&2; exit 1 ;;
	esac
	shift
done

admin() { python3 -I scripts/admin.py "$@"; }
die() { echo "[prod] $*" >&2; exit 1; }
version_file=src/server/version.py
timeout_s=${PROD_TIMEOUT_S:-1200}

# Nothing is committed nor pushed without the production env: .env.prod gives the server
# (SERVER_URL, also the one of the GitHub Pages client) and the admin key (the Northflank secret)
[[ -f .env.prod ]] || die ".env.prod is missing (copy .env.example, set SERVER_URL and ADMIN_KEY): nothing was deployed"
grep -qE '^[[:space:]]*SERVER_URL[[:space:]]*=[[:space:]]*[^[:space:]]' .env.prod \
	|| die "no SERVER_URL in .env.prod: nothing was deployed"
if [[ $transfer_db -eq 1 || -n "$restore_file" ]] && [[ -z "${ADMIN_KEY:-}" ]]; then
	grep -qE '^[[:space:]]*ADMIN_KEY[[:space:]]*=[[:space:]]*[^[:space:]]' .env.prod \
		|| die "no ADMIN_KEY in .env.prod (the Northflank secret; only -nodb goes without it): nothing was deployed"
fi

[[ "$(git branch --show-current)" == master ]] || die "run it from the master branch"
[[ -z "$(git status --porcelain)" ]] || die "commit or stash your changes first"
git fetch -q origin
if git rev-parse -q --verify origin/prod >/dev/null; then
	git merge-base --is-ancestor origin/prod HEAD || die "origin/prod has commits that master does not have"
fi
git merge-base --is-ancestor origin/master HEAD || die "origin/master has commits that master does not have (pull first)"

local_code=$(sed -nE 's/^VERSION_CODE = ([0-9]+)$/\1/p' "$version_file")
[[ -n "$local_code" ]] || die "no VERSION_CODE in $version_file"
prod_code=$(admin version 2>/dev/null || echo 0)
[[ "$prod_code" =~ ^[0-9]+$ ]] || prod_code=0
next=$(( (local_code > prod_code ? local_code : prod_code) + 1 ))
echo "[prod] production runs version $prod_code, deploying version $next"

backup=""
if [[ -n "$restore_file" ]]; then
	[[ -f "$restore_file" ]] || die "no file $restore_file"
	backup="$restore_file"
	echo "[prod] the new server will get $backup"
elif [[ $transfer_db -eq 1 ]]; then
	state=$(admin status)
	echo "[prod] production: $state"
	# "ok <version> <lights> <events>": an empty production would be restored empty
	read -r _ _ prod_lights _ <<<"$state"
	if [[ "${prod_lights:-0}" == 0 ]]; then
		die "the production has no light (its database was lost): deploy with make prod -- -db <file>, for example the latest backup with lights in dist/data/backups/"
	fi
	backup=$(admin download)
	echo "[prod] database saved in $backup"
fi

sed -i -E "s/^VERSION_CODE = [0-9]+$/VERSION_CODE = $next/" "$version_file"
git commit -q -m "Release $next" -- "$version_file"
git push -q origin master
git push -q origin master:prod
echo "[prod] pushed $(git rev-parse --short HEAD) to prod, waiting for version $next (every 5 s, at most ${timeout_s} s)"

start=$SECONDS
while :; do
	code=$(admin version 2>/dev/null || true)
	[[ "$code" == "$next" ]] && break
	(( SECONDS - start < timeout_s )) || die "version $next still not online after ${timeout_s} s (last answer: ${code:-none})${backup:+; restore later with: make admin upload $backup}"
	printf '\r[prod] %4d s, online: %s ' "$(( SECONDS - start ))" "${code:-none}"
	sleep 5
done
echo
echo "[prod] version $next online after $(( SECONDS - start )) s"

if [[ -n "$backup" ]]; then
	state=$(admin upload "$backup")
	echo "[prod] database restored: $state"
fi
state=$(admin status 2>/dev/null || admin version)
echo "[prod] server: $state"

# The web client goes out once its server runs the new version
bash scripts/gh-pages.sh || die "the server runs version $next but GitHub Pages was not published (retry: make gh-pages)"
echo "[prod] done: version $next on the server and on GitHub Pages"
