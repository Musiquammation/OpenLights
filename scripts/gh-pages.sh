#!/usr/bin/env bash
# make gh-pages : builds the web client for the browser and publishes it on the
# gh-pages branch of the "origin" remote (GitHub Pages).
# Always built with .env.prod, and stops without it (never another env file): its SERVER_URL
# must be the production server, in https since GitHub Pages is served in https.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# -eq 0 ]] || { echo "gh-pages takes no argument (always built with .env.prod)" >&2; exit 1; }
env_file=.env.prod
[[ -f "$env_file" ]] || { echo "$env_file is missing (copy .env.example and set SERVER_URL): nothing was published" >&2; exit 1; }
out="$PWD/dist/gh-pages"
remote="$(git remote get-url origin)"
# Commits of the gh-pages branch: GitHub noreply address, so no personal email is published
name="$(git config user.name)"
email="${GH_PAGES_EMAIL:-$name@users.noreply.github.com}"

[[ -d node_modules ]] || npm install
# Vite copies public/ into the output; a copy is safer than a symlink
bash scripts/link-protocols.sh --copy
# Relative base: the site is served from https://<user>.github.io/<repo>/
npx vite build --base ./ --outDir "$out" --emptyOutDir
bash scripts/link-protocols.sh # restore the dev symlink
node scripts/gen-options.mjs "$env_file" --out "$out/options.js"
touch "$out/.nojekyll"

# Publish: a throwaway repository whose only commit replaces the gh-pages branch
rm -rf "$out/.git"
git -C "$out" init -q -b gh-pages
git -C "$out" add -A
git -C "$out" -c user.name="$name" -c user.email="$email" commit -q -m "Deploy OpenLights web client ($(git rev-parse --short HEAD))"
git -C "$out" push -q -f "$remote" gh-pages
rm -rf "$out/.git"
echo "[gh-pages] published to the gh-pages branch of $remote"
