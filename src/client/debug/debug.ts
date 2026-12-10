// Runs before the app when started with `make client -debug`.
// Register debug providers here. With GPS_PROVIDER=code, the trajectory below
// is used: an elapsed time (ms) gives a position.

import { destination } from "@/client/app/geo";
import { options, parseLatLon } from "@/client/app/options";
import { CodeGpsProvider, polylineTrajectory } from "@/client/app/providers/gps-providers";
import { providers } from "@/client/app/providers/registry";

export async function debug(): Promise<void> {
	console.info("[debug] debug mode, TIME_SPEED =", options.TIME_SPEED);

	if (options.GPS_PROVIDER === "code") {
		// A 600 m east-west line from the start position, back and forth at 30 km/h.
		const start = parseLatLon(options.GPS_DOTS_STARTPOS);
		const east = destination(start, 90, 600);
		providers.set("gps", new CodeGpsProvider(polylineTrajectory([start, east, start], 30)));
	}
}
