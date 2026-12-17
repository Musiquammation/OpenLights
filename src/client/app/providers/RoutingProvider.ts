// Base class of the routing providers (street-following paths).

import type { LatLon } from "@/client/app/geo";

export interface Route {
	points: LatLon[];
	/** meters */
	distance: number;
	/** seconds, as estimated by the router */
	duration: number;
}

/** How the route is travelled: by car, or by bike (with or without riding against one-way streets) */
export type TravelMode = "car" | "bike";
export const TRAVEL_MODES: TravelMode[] = ["car", "bike"];

export interface RouteOptions {
	mode?: TravelMode;
	/** bike only: every street may be taken in both directions (contraflow cycling) */
	contraflow?: boolean;
}

/** Average speeds (km/h) when the router gives no usable duration */
export const MODE_SPEED_KMH: Record<TravelMode, number> = { car: 30, bike: 16 };

export abstract class RoutingProvider {
	abstract readonly name: string;
	/** Route through the given waypoints (at least two). Default mode: car. */
	abstract route(waypoints: LatLon[], options?: RouteOptions): Promise<Route>;
}
