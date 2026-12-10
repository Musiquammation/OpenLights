#!/usr/bin/env bash
# Exposes protocols/ to the web client as client/public/protocols.
# A symlink is used when possible; otherwise (or with --copy) the folder is copied.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p client/public
target=client/public/protocols
if [[ "${1:-}" == "--copy" ]]; then
	rm -rf "$target"
	cp -r protocols "$target"
	echo "[protocols] copied to $target"
	exit 0
fi
if [[ -L "$target" && -e "$target/openlights.proto" ]]; then
	exit 0
fi
rm -rf "$target"
if ln -s ../../protocols "$target" 2>/dev/null && [[ -e "$target/openlights.proto" ]]; then
	echo "[protocols] linked $target -> protocols/"
else
	rm -rf "$target"
	cp -r protocols "$target"
	echo "[protocols] symlink not supported, copied to $target"
fi
