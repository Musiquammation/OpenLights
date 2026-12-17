// Registers the providers selected by the options (GPS_PROVIDER, ROUTING_PROVIDER).
// The "code" GPS provider needs a trajectory: debug() registers it.

import { options, parseLatLon } from "@/client/app/options";
import { DotsGpsProvider, RealGpsProvider } from "@/client/app/providers/gps-providers";
import { providers } from "@/client/app/providers/registry";
import { OsrmRoutingProvider, StraightRoutingProvider } from "@/client/app/providers/routing-providers";

export async function loadProviders(): Promise<void> {
	const routing = options.ROUTING_PROVIDER === "straight" ? new StraightRoutingProvider() : new OsrmRoutingProvider({ car: options.ROUTING_URL, bike: options.ROUTING_BIKE_URL, bikeContraflow: options.ROUTING_BIKE_CONTRAFLOW_URL });
	providers.set("routing", routing);

	switch (options.GPS_PROVIDER) {
		case "real":
			providers.set("gps", new RealGpsProvider());
			break;
		case "dots":
			providers.set("gps", new DotsGpsProvider(parseLatLon(options.GPS_DOTS_STARTPOS), routing));
			break;
		case "code":
			// provided by debug()
			break;
		default:
			throw new Error(`unknown GPS_PROVIDER "${options.GPS_PROVIDER as string}"`);
	}
	console.info(`[providers] gps=${options.GPS_PROVIDER} routing=${routing.name}`);
}
