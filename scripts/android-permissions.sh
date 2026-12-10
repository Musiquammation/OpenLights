#!/usr/bin/env bash
# Adds the location and network permissions to the generated Android manifest (idempotent).
set -euo pipefail
cd "$(dirname "$0")/.."
manifest=android/app/src/main/AndroidManifest.xml
[[ -f "$manifest" ]] || exit 0
for permission in ACCESS_COARSE_LOCATION ACCESS_FINE_LOCATION INTERNET; do
	if ! grep -q "android.permission.$permission" "$manifest"; then
		sed -i "s#</manifest>#    <uses-permission android:name=\"android.permission.$permission\" />\n</manifest>#" "$manifest"
	fi
done
if ! grep -q "android.hardware.location.gps" "$manifest"; then
	sed -i 's#</manifest>#    <uses-feature android:name="android.hardware.location.gps" />\n</manifest>#' "$manifest"
fi
