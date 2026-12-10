#!/usr/bin/env bash
# make android build : builds the debug APK with the production env (.env.prod).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/args.sh
action="$(normalize_arg "${1:-build}")"
if [[ "$action" != "build" ]]; then
	echo "unknown android action: $action (expected: build)" >&2
	exit 1
fi
env_file=.env.prod
[[ -f "$env_file" ]] || { echo "$env_file is missing (copy .env.example)" >&2; exit 1; }

[[ -d node_modules ]] || npm install
# Vite copies public/ into dist/client/; a copy is safer than a symlink for the APK.
bash scripts/link-protocols.sh --copy
npx vite build
bash scripts/link-protocols.sh # restore the dev symlink
# options.js is a plain (non-module) script: vite leaves it alone, write it into dist/client/
# directly so the development client/options.js is not touched.
node scripts/gen-options.mjs "$env_file" --out dist/client/options.js

if [[ ! -d android ]]; then
	npx cap add android
fi
npx cap sync android
bash scripts/android-permissions.sh

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
# Gradle 8 cannot run on Java > 24: use ANDROID_JAVA_HOME, or a JDK 21/17 when one is installed.
if [[ -n "${ANDROID_JAVA_HOME:-}" ]]; then
	export JAVA_HOME="$ANDROID_JAVA_HOME"
else
	for jdk in /usr/lib/jvm/java-21-openjdk* /usr/lib/jvm/java-17-openjdk* /usr/lib/jvm/temurin-21* /usr/lib/jvm/temurin-17*; do
		if [[ -x "$jdk/bin/java" ]]; then
			export JAVA_HOME="$jdk"
			break
		fi
	done
fi
echo "[android] JAVA_HOME=${JAVA_HOME:-system default}"
(cd android && ./gradlew assembleDebug)
apk=$(ls android/app/build/outputs/apk/debug/*.apk | head -1)
echo "[android] APK: $apk"
