// Routing providers: "osrm" (street routing, OSRM HTTP API) and "straight" (no network).

import { haversine, polylineLength, type LatLon } from "@/client/app/geo";
import { RoutingProvider, type Route } from "@/client/app/providers/RoutingProvider";

/** Straight lines between waypoints, assuming 30 km/h. */
export class StraightRoutingProvider extends RoutingProvider {
	readonly name = "straight";

	async route(waypoints: LatLon[]): Promise<Route> {
		const distance = polylineLength(waypoints);
		return { points: waypoints.map((p) => ({ ...p })), distance, duration: distance / (30 / 3.6) };
	}
}

/** OSRM (https://project-osrm.org). Falls back to straight lines when unreachable. */
export class OsrmRoutingProvider extends RoutingProvider {
	readonly name = "osrm";
	private fallback = new StraightRoutingProvider();

	constructor(private readonly baseUrl: string, private readonly fetcher: typeof fetch = (...a) => fetch(...a)) {
		super();
	}

	async route(waypoints: LatLon[]): Promise<Route> {
		if (waypoints.length < 2) return this.fallback.route(waypoints);
		const coords = waypoints.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
		const url = `${this.baseUrl}/route/v1/driving/${coords}?overview=full&geometries=geojson`;
		try {
			const response = await this.fetcher(url);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const data = await response.json();
			const route = data.routes?.[0];
			if (!route) throw new Error(data.code ?? "no route");
			const points: LatLon[] = route.geometry.coordinates.map(([lon, lat]: [number, number]) => ({ lat, lon }));
			// OSRM snaps to the road: keep the exact start so the path is continuous
			if (haversine(points[0], waypoints[0]) > 1) points.unshift({ ...waypoints[0] });
			return { points, distance: route.distance, duration: route.duration };
		} catch (error) {
			console.warn("[routing] OSRM failed, using straight lines:", error);
			return this.fallback.route(waypoints);
		}
	}
}
