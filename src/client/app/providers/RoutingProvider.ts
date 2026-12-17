// Base class of the routing providers (street-following paths).

import type { LatLon } from "@/client/app/geo";

/** A lane approaching a maneuver, as listed left to right */
export interface Lane {
	/** "left", "straight", "slight right", "uturn", "none"… */
	indications: string[];
	/** the lane leads where the route goes */
	valid: boolean;
}

/** A maneuver of the route and the stretch that follows it, up to the next one. */
export interface RouteStep {
	/** meters from the start of the route to the maneuver */
	along: number;
	/** meters and seconds of the stretch after the maneuver */
	distance: number;
	duration: number;
	/** OSRM maneuver type: "turn", "roundabout", "fork", "arrive"… */
	type: string;
	/** "left", "slight right", "straight", "uturn"… ("" when none) */
	modifier: string;
	/** roundabout exit number */
	exit: number | null;
	/** name and reference of the road taken */
	name: string;
	ref: string;
	/** lanes before the maneuver, null when unknown */
	lanes: Lane[] | null;
}

export interface Route {
	points: LatLon[];
	/** meters */
	distance: number;
	/** seconds, as estimated by the router */
	duration: number;
	/** maneuvers, in route order (empty when the router gives none) */
	steps: RouteStep[];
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
