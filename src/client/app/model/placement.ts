// Placement of a light on a road by an admin: the light slides along the road,
// facing the traffic of one of its directions.

import { angleDiff, pointAlong, polylineLength, projectOnPolyline, type LatLon } from "@/client/app/geo";
import type { Road } from "@/client/app/net/api";

export interface Placement {
	road: Road;
	/** meters along the road's points */
	along: number;
	/** true: the traffic facing the light follows the road's points */
	forward: boolean;
}

/** The road closest to `p`, when it is at most `maxM` meters away. */
export function nearestRoad(roads: Road[], p: LatLon, maxM: number): Road | null {
	let best: Road | null = null;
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

/**
 * Puts the light on `road` at the projection of `p`, facing the traffic whose direction is
 * closest to `bearing` (degrees, null: any) among the directions the road allows.
 */
export function placeOnRoad(road: Road, p: LatLon, bearing: number | null): Placement {
	const along = projectOnPolyline(p, road.points).along;
	const segment = pointAlong(road.points, along).bearing;
	let forward = bearing === null || angleDiff(segment, bearing) <= 90;
	if (!canDrive(road, forward)) forward = !forward;
	return { road, along, forward };
}

/** Moves the light along its road, to the point of the road closest to `p`. */
export function slideTo(placement: Placement, p: LatLon): Placement {
	const along = Math.min(projectOnPolyline(p, placement.road.points).along, polylineLength(placement.road.points));
	return { ...placement, along };
}

/** Position of the light and bearing of the traffic facing it. */
export function placedLight(placement: Placement): { position: LatLon; bearing: number } {
	const { point, bearing } = pointAlong(placement.road.points, placement.along);
	return { position: point, bearing: placement.forward ? bearing : (bearing + 180) % 360 };
}
