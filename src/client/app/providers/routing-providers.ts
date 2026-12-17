// Routing providers: "osrm" (street routing, OSRM HTTP API) and "straight" (no network).

import { haversine, polylineLength, type LatLon } from "@/client/app/geo";
import { MODE_SPEED_KMH, RoutingProvider, type Lane, type Route, type RouteOptions, type RouteStep } from "@/client/app/providers/RoutingProvider";

/** Straight lines between waypoints, at the average speed of the mode. */
export class StraightRoutingProvider extends RoutingProvider {
	readonly name = "straight";

	async route(waypoints: LatLon[], options: RouteOptions = {}): Promise<Route> {
		const distance = polylineLength(waypoints);
		const speed = MODE_SPEED_KMH[options.mode ?? "car"];
		return { points: waypoints.map((p) => ({ ...p })), distance, duration: distance / (speed / 3.6), steps: [] };
	}
}

/** Base URLs of the OSRM servers, one per profile (an OSRM server serves a single profile). */
export interface OsrmUrls {
	car: string;
	bike: string;
	/** Bike against one-way streets: a foot profile, whose streets are all two-way */
	bikeContraflow: string;
}

/** OSRM (https://project-osrm.org). Falls back to straight lines when unreachable. */
export class OsrmRoutingProvider extends RoutingProvider {
	readonly name = "osrm";
	private fallback = new StraightRoutingProvider();
	private readonly urls: OsrmUrls;

	constructor(urls: OsrmUrls | string, private readonly fetcher: typeof fetch = (...a) => fetch(...a)) {
		super();
		this.urls = typeof urls === "string" ? { car: urls, bike: urls, bikeContraflow: urls } : urls;
	}

	async route(waypoints: LatLon[], options: RouteOptions = {}): Promise<Route> {
		const mode = options.mode ?? "car";
		if (waypoints.length < 2) return this.fallback.route(waypoints, options);
		const contraflow = mode === "bike" && !!options.contraflow;
		const base = mode === "car" ? this.urls.car : contraflow ? this.urls.bikeContraflow : this.urls.bike;
		const coords = waypoints.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
		// The profile name of the URL is ignored by OSRM: the server decides
		const url = `${base}/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=true`;
		try {
			const response = await this.fetcher(url);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const data = await response.json();
			const route = data.routes?.[0];
			if (!route) throw new Error(data.code ?? "no route");
			const points: LatLon[] = route.geometry.coordinates.map(([lon, lat]: [number, number]) => ({ lat, lon }));
			// OSRM snaps to the road: keep the exact start so the path is continuous
			let offset = 0;
			if (haversine(points[0], waypoints[0]) > 1) {
				offset = haversine(points[0], waypoints[0]);
				points.unshift({ ...waypoints[0] });
			}
			// The foot profile gives walking times: ride them at bike speed
			const duration = contraflow ? route.distance / (MODE_SPEED_KMH.bike / 3.6) : route.duration;
			const steps = parseSteps(route.legs ?? [], offset);
			return { points, distance: route.distance + offset, duration, steps };
		} catch (error) {
			console.warn("[routing] OSRM failed, using straight lines:", error);
			return this.fallback.route(waypoints, options);
		}
	}
}

interface OsrmStep {
	distance: number;
	duration: number;
	name?: string;
	ref?: string;
	maneuver: { type: string; modifier?: string; exit?: number };
	intersections?: Array<{ lanes?: Array<{ indications: string[]; valid: boolean }> }>;
}

/** OSRM legs → maneuvers placed along the route (`offset`: meters added before its start). */
export function parseSteps(legs: Array<{ steps?: OsrmStep[] }>, offset = 0): RouteStep[] {
	const steps: RouteStep[] = [];
	let along = offset;
	legs.forEach((leg, legIndex) => {
		for (const s of leg.steps ?? []) {
			const type = s.maneuver.type;
			// the arrival of an intermediate leg is a waypoint, not the destination
			if (legIndex < legs.length - 1 && type === "arrive") continue;
			if (legIndex > 0 && type === "depart") continue;
			const lanes: Lane[] | undefined = s.intersections?.[0]?.lanes?.map((l) => ({ indications: [...l.indications], valid: l.valid }));
			steps.push({
				along,
				distance: s.distance,
				duration: s.duration,
				type,
				modifier: s.maneuver.modifier ?? "",
				exit: s.maneuver.exit ?? null,
				name: s.name ?? "",
				ref: s.ref ?? "",
				lanes: lanes ?? null,
			});
			along += s.distance;
		}
	});
	return steps;
}
