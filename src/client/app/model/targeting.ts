// Which light is the car heading to, and when did it pass a light.

import { angleDiff, bearing, haversine, pointAlong, projectOnPolyline, slicePolyline, toLocal, type LatLon } from "@/client/app/geo";
import type { Light } from "@/client/app/model/types";

export interface TargetOptions {
	maxDistance: number;
	/** the light must be within this angle of the heading */
	coneDeg?: number;
	/** the light approach must match the heading within this angle */
	approachToleranceDeg?: number;
	/** current target: kept with a wider margin around its approach road (GPS error) */
	currentId?: number | null;
	/** only lights whose approach road is known (on a motorway: a light by the heading alone is in the town beside it) */
	knownApproachOnly?: boolean;
}

/** A light whose approach road is known. */
export const hasApproachPath = (light: Light): boolean => !!light.approachPath && light.approachPath.length >= 2;

export interface Target {
	light: Light;
	distance: number;
}

/** Lights whose approach is unknown are only chosen when no matching light is closer than this extra distance. */
const UNKNOWN_APPROACH_PENALTY_M = 60;
/** A light becomes the target when the car is this close to its approach road (road width, GPS error)... */
const ON_ROAD_M = 15;
/** ... and stays the target while the car is this close (GPS error in streets). */
const KEEP_ON_ROAD_M = 30;
/** The heading must follow the approach road within this angle. */
const ROAD_HEADING_TOLERANCE_DEG = 50;

/**
 * Distance to the light along its approach road (`path`: from the light upstream),
 * or null when the car is not driving on that road towards the light.
 */
export function distanceAlongApproach(position: LatLon, heading: number, path: LatLon[], onRoadM = ON_ROAD_M): number | null {
	const projection = projectOnPolyline(position, path);
	// Past the light: the projection sits on the light, the car is downstream
	if (projection.segment === 0 && projection.along === 0) {
		const car = toLocal(path[0], position);
		const upstream = toLocal(path[0], path[1]);
		if (car.x * upstream.x + car.y * upstream.y < 0 && haversine(position, path[0]) > 3) return null;
	}
	if (projection.offset <= onRoadM) {
		const i = projection.segment;
		// Traffic drives from path[i + 1] to path[i]
		if (angleDiff(bearing(path[i + 1], path[i]), heading) > ROAD_HEADING_TOLERANCE_DEG) return null;
		return projection.along;
	}
	// Farther upstream than the known road: unknown, a parallel road could look the same
	return null;
}

export function findTargetLight(position: LatLon, heading: number | null, lights: Iterable<Light>, opts: TargetOptions): Target | null {
	if (heading === null) return null;
	const cone = opts.coneDeg ?? 40;
	const approachTolerance = opts.approachToleranceDeg ?? 45;
	let best: Target | null = null;
	let bestScore = Infinity;
	for (const light of lights) {
		const distance = haversine(position, light);
		if (distance > opts.maxDistance) continue;
		// Known approach road: the car must be on it (a light of a parallel road is not ours)
		if (light.approachPath && light.approachPath.length >= 2) {
			const along = distanceAlongApproach(position, heading, light.approachPath, light.id === opts.currentId ? KEEP_ON_ROAD_M : ON_ROAD_M);
			if (along === null || along > opts.maxDistance) continue;
			if (along < bestScore) {
				best = { light, distance: along };
				bestScore = along;
			}
			continue;
		}
		if (opts.knownApproachOnly) continue;
		// Very close lights have unstable bearings: widen the cone
		const allowed = distance < 20 ? 75 : cone;
		if (distance > 3 && angleDiff(bearing(position, light), heading) > allowed) continue;
		if (light.approachBearing >= 0 && angleDiff(light.approachBearing, heading) > approachTolerance) continue;
		const score = distance + (light.approachBearing < 0 ? UNKNOWN_APPROACH_PENALTY_M : 0);
		if (score < bestScore) {
			best = { light, distance };
			bestScore = score;
		}
	}
	return best;
}

/** A light is on the route when it sits this close to it (stop line beside the road center, route geometry). */
const ON_ROUTE_M = 20;
/** The route must reach the light in its traffic direction within this angle (a cross street's light is not ours). */
const ROUTE_HEADING_TOLERANCE_DEG = 50;
/** Lights just behind the car are still looked at (GPS error near the stop line). */
const ROUTE_BEHIND_M = 30;

/** Heading of the traffic facing a light, or null when unknown. */
function lightTrafficHeading(light: Light): number | null {
	if (light.approachPath && light.approachPath.length >= 2) return bearing(light.approachPath[1], light.approachPath[0]);
	return light.approachBearing >= 0 ? light.approachBearing : null;
}

/**
 * Next light along a GPS route: the first light ahead of the car (`along`: its distance along the
 * route) that sits on the route and faces the traffic of the route. Distance measured along the route.
 */
export function findRouteTargetLight(route: LatLon[], along: number, lights: Iterable<Light>, maxDistance: number): Target | null {
	const start = Math.max(0, along - ROUTE_BEHIND_M);
	const ahead = slicePolyline(route, start, maxDistance + (along - start));
	if (ahead.length < 2) return null;
	const carAlong = along - start;
	const position = pointAlong(ahead, carAlong).point;
	let best: Target | null = null;
	let bestScore = Infinity;
	for (const light of lights) {
		if (haversine(position, light) > maxDistance + ON_ROUTE_M) continue;
		const projection = projectOnPolyline(light, ahead);
		if (projection.offset > ON_ROUTE_M) continue;
		const distance = projection.along - carAlong;
		if (distance < -3 || distance > maxDistance) continue;
		const heading = lightTrafficHeading(light);
		if (heading !== null) {
			// Route direction just before the light (the turn after it does not count)
			const routeHeading = pointAlong(ahead, Math.max(0, projection.along - 5)).bearing;
			if (angleDiff(routeHeading, heading) > ROUTE_HEADING_TOLERANCE_DEG) continue;
		}
		const score = Math.max(0, distance) + (heading === null ? UNKNOWN_APPROACH_PENALTY_M : 0);
		if (score < bestScore) {
			best = { light, distance: Math.max(0, distance) };
			bestScore = score;
		}
	}
	return best;
}

/** Detects that the car went past its target light. */
export class PassDetector {
	private tracked: { light: Light; minDistance: number } | null = null;

	constructor(private readonly passRadius = 30, private readonly forgetDistance = 250) {}

	/** Returns the light that was just passed, if any. */
	update(position: LatLon, heading: number | null, target: Target | null): Light | null {
		let passed: Light | null = null;
		if (this.tracked) {
			const light = this.tracked.light;
			const distance = haversine(position, light);
			this.tracked.minDistance = Math.min(this.tracked.minDistance, distance);
			const behind = heading !== null && distance > 3 && angleDiff(bearing(position, light), heading) > 100;
			if (this.tracked.minDistance <= this.passRadius && (behind || distance > this.tracked.minDistance + 15)) {
				passed = light;
				this.tracked = null;
			} else if (distance > this.forgetDistance) {
				this.tracked = null;
			}
		}
		if (target && (!this.tracked || this.tracked.light.id !== target.light.id)) {
			if (!this.tracked || target.distance < haversine(position, this.tracked.light)) {
				this.tracked = { light: target.light, minDistance: target.distance };
			}
		}
		return passed;
	}

	reset(): void {
		this.tracked = null;
	}
}
