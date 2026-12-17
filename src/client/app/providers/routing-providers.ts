// Routing providers: "osrm" (street routing, OSRM HTTP API) and "straight" (no network).

import { haversine, polylineLength, type LatLon } from "@/client/app/geo";
import { MODE_SPEED_KMH, RoutingProvider, type Route, type RouteOptions } from "@/client/app/providers/RoutingProvider";

/** Straight lines between waypoints, at the average speed of the mode. */
export class StraightRoutingProvider extends RoutingProvider {
	readonly name = "straight";

	async route(waypoints: LatLon[], options: RouteOptions = {}): Promise<Route> {
		const distance = polylineLength(waypoints);
		const speed = MODE_SPEED_KMH[options.mode ?? "car"];
		return { points: waypoints.map((p) => ({ ...p })), distance, duration: distance / (speed / 3.6) };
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
		const url = `${base}/route/v1/driving/${coords}?overview=full&geometries=geojson`;
		try {
			const response = await this.fetcher(url);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const data = await response.json();
			const route = data.routes?.[0];
			if (!route) throw new Error(data.code ?? "no route");
			const points: LatLon[] = route.geometry.coordinates.map(([lon, lat]: [number, number]) => ({ lat, lon }));
			// OSRM snaps to the road: keep the exact start so the path is continuous
			if (haversine(points[0], waypoints[0]) > 1) points.unshift({ ...waypoints[0] });
			// The foot profile gives walking times: ride them at bike speed
			const duration = contraflow ? route.distance / (MODE_SPEED_KMH.bike / 3.6) : route.duration;
			return { points, distance: route.distance, duration };
		} catch (error) {
			console.warn("[routing] OSRM failed, using straight lines:", error);
			return this.fallback.route(waypoints, options);
		}
	}
}
