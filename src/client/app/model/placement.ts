// Placement of a light on a road by an admin: the light slides along the road,
// facing the traffic of one of its directions. The crossings of the road (the points it
// shares with another road) attract the light, and the distance to the next one shows.

import { angleDiff, haversine, pointAlong, polylineLength, projectOnPolyline, type LatLon } from "@/client/app/geo";
import type { Road } from "@/client/app/net/api";

export interface Placement {
	road: Road;
	/** meters along the road's points */
	along: number;
	/** true: the traffic facing the light follows the road's points */
	forward: boolean;
	/** meters along the road's points of its crossings */
	crossings: number[];
}

/** A light this close (meters) to a crossing goes on it */
export const SNAP_M = 2;

const pointKey = (p: LatLon): string => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;

/** The points shared by two roads or more (the roads come from the same OSM nodes). */
export function crossingKeys(roads: Road[]): Set<string> {
	const count = new Map<string, number>();
	for (const road of roads) {
		for (const key of new Set(road.points.map(pointKey))) count.set(key, (count.get(key) ?? 0) + 1);
	}
	return new Set([...count].filter(([, n]) => n > 1).map(([key]) => key));
}

/** Meters along a road of its points that are crossings. */
export function crossingsAlong(road: Road, crossings: Set<string>): number[] {
	const result: number[] = [];
	let walked = 0;
	road.points.forEach((p, i) => {
		if (i > 0) walked += haversine(road.points[i - 1], p);
		if (crossings.has(pointKey(p))) result.push(walked);
	});
	return result;
}

/** The road closest to `p`, when it is at most `maxM` meters away. */
export function nearestRoad<R extends Road>(roads: R[], p: LatLon, maxM: number): R | null {
	let best: R | null = null;
	let bestOffset = maxM;
	for (const road of roads) {
		const offset = projectOnPolyline(p, road.points).offset;
		if (offset <= bestOffset) {
			best = road;
			bestOffset = offset;
		}
	}
	return best;
}

/** Directions the traffic may drive on a road. */
export function canDrive(road: Road, forward: boolean): boolean {
	return forward ? road.oneway !== -1 : road.oneway !== 1;
}

/** `along` moved on the crossing it is within SNAP_M meters of. */
function snapped(along: number, crossings: number[]): number {
	const near = crossings.find((c) => Math.abs(c - along) <= SNAP_M);
	return near ?? along;
}

/**
 * Puts the light on `road` at the projection of `p`, facing the traffic whose direction is
 * closest to `bearing` (degrees, null: any) among the directions the road allows.
 * `crossings`: meters along the road of its crossings (see crossingsAlong).
 */
export function placeOnRoad(road: Road, p: LatLon, bearing: number | null, crossings: number[] = []): Placement {
	const along = projectOnPolyline(p, road.points).along;
	const segment = pointAlong(road.points, along).bearing;
	let forward = bearing === null || angleDiff(segment, bearing) <= 90;
	if (!canDrive(road, forward)) forward = !forward;
	return { road, along: snapped(along, crossings), forward, crossings };
}

/** Moves the light along its road, to the point of the road closest to `p` (a crossing within SNAP_M). */
export function slideTo(placement: Placement, p: LatLon): Placement {
	const along = Math.min(projectOnPolyline(p, placement.road.points).along, polylineLength(placement.road.points));
	return { ...placement, along: snapped(along, placement.crossings) };
}

/** Moves the light `meters` along its road, in the direction of the traffic facing it (negative: back). */
export function nudge(placement: Placement, meters: number): Placement {
	const along = placement.along + (placement.forward ? meters : -meters);
	return { ...placement, along: Math.max(0, Math.min(polylineLength(placement.road.points), along)) };
}

/** Meters from the light to the next crossing the traffic facing it drives to (null: none). */
export function toNextCrossing(placement: Placement): number | null {
	const ahead = placement.crossings.map((c) => (placement.forward ? c - placement.along : placement.along - c)).filter((d) => d >= -0.01);
	return ahead.length ? Math.max(0, Math.min(...ahead)) : null;
}

/** Position of the light and bearing of the traffic facing it. */
export function placedLight(placement: Placement): { position: LatLon; bearing: number } {
	const { point, bearing } = pointAlong(placement.road.points, placement.along);
	return { position: point, bearing: placement.forward ? bearing : (bearing + 180) % 360 };
}
