// Base class of the routing providers (street-following paths).

import type { LatLon } from "@/client/app/geo";

export interface Route {
	points: LatLon[];
	/** meters */
	distance: number;
	/** seconds, as estimated by the router */
	duration: number;
}

export abstract class RoutingProvider {
	abstract readonly name: string;
	/** Route through the given waypoints (at least two). */
	abstract route(waypoints: LatLon[]): Promise<Route>;
}
