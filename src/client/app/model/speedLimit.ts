// Speed limit of the road the driver is on. The server downloads every drivable road by
// cells (~1 km) with its limit in each direction (OSM maxspeed, maxspeed:forward/backward,
// zone tags); the GPS fix is matched on the nearest road that goes the driver's way,
// and SpeedLimitTracker only changes the shown limit once the new one is steady.

import { angleDiff, bearing, toLocal, type LatLon } from "@/client/app/geo";

export interface SpeedRoad {
	osmWayId: number;
	points: LatLon[];
	/** 1: the traffic follows the points, -1: against them, 0: both ways */
	oneway: number;
	/** km/h of the traffic following the points, 0 when unknown */
	forwardKmh: number;
	/** km/h of the traffic going against the points, 0 when unknown */
	backwardKmh: number;
	/** OSM class: primary, residential, service... */
	highway: string;
	/** name, or ref (N 406) when it has none */
	name: string;
}

export interface RoadMatch {
	road: SpeedRoad;
	/** the driver follows the points (true), goes against them (false), unknown (null) */
	forward: boolean | null;
	/** meters from the fix to the road */
	distance: number;
	/** km/h, 0 when unknown */
	limitKmh: number;
}

export interface MatchFix extends LatLon {
	/** degrees, null when unknown */
	heading: number | null;
	/** m/s */
	speed: number;
	/** meters */
	accuracy: number;
}

/** Below this speed (m/s) the GPS heading means nothing */
const MOVING_MS = 1.5;
/** A road farther than this (meters, grows with the GPS accuracy) is not the driver's */
const MIN_MATCH_M = 15;
const MAX_MATCH_M = 35;
/** A road turning more than this (degrees) from the heading is a crossing street */
const MAX_TURN_DEG = 50;
/** Score (meters) of one degree between the heading and the road */
const TURN_COST_M = 0.25;
/** Service roads (parkings, drives) only win when clearly nearer */
const SERVICE_COST_M = 6;
/** The road matched last wins over a road this much nearer (meters): no flicker at crossings */
const STAY_BONUS_M = 4;

export function matchDistance(accuracy: number): number {
	return Math.min(MAX_MATCH_M, Math.max(MIN_MATCH_M, MIN_MATCH_M + accuracy / 2));
}

/** Limit of a road for a driving direction (null: unknown, only when both directions agree). */
export function limitOf(road: SpeedRoad, forward: boolean | null): number {
	if (forward === true) return road.forwardKmh;
	if (forward === false) return road.backwardKmh;
	return road.forwardKmh === road.backwardKmh ? road.forwardKmh : 0;
}

/** The road the driver is on, or null when none is near enough (or none goes their way). */
export function matchRoad(fix: MatchFix, roads: Iterable<SpeedRoad>, previous: RoadMatch | null = null): RoadMatch | null {
	const maxDistance = matchDistance(fix.accuracy);
	const moving = fix.heading !== null && fix.speed >= MOVING_MS;
	let best: { score: number; match: RoadMatch } | null = null;
	for (const road of roads) {
		const same = previous?.road.osmWayId === road.osmWayId;
		for (let i = 0; i + 1 < road.points.length; i++) {
			const a = road.points[i];
			const b = road.points[i + 1];
			const distance = distanceToSegment(fix, a, b);
			if (distance > maxDistance) continue;
			let forward: boolean | null = same ? previous!.forward : null;
			let turn = 0;
			if (moving) {
				const along = bearing(a, b);
				const forwardTurn = road.oneway !== -1 ? angleDiff(fix.heading!, along) : Infinity;
				const backwardTurn = road.oneway !== 1 ? angleDiff(fix.heading!, along + 180) : Infinity;
				forward = forwardTurn <= backwardTurn;
				turn = Math.min(forwardTurn, backwardTurn);
				if (turn > MAX_TURN_DEG) continue;
			}
			const score = distance + turn * TURN_COST_M + (road.highway === "service" ? SERVICE_COST_M : 0) - (same ? STAY_BONUS_M : 0);
			if (!best || score < best.score) best = { score, match: { road, forward, distance, limitKmh: limitOf(road, forward) } };
		}
	}
	return best?.match ?? null;
}

function distanceToSegment(p: LatLon, a: LatLon, b: LatLon): number {
	const pa = toLocal(p, a);
	const pb = toLocal(p, b);
	const dx = pb.x - pa.x;
	const dy = pb.y - pa.y;
	const length2 = dx * dx + dy * dy;
	const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(pa.x * dx + pa.y * dy) / length2));
	return Math.hypot(pa.x + t * dx, pa.y + t * dy);
}

/** A new limit is shown once matched this long (ms of app time): a crossing street does not flash */
export const LIMIT_CONFIRM_MS = 1500;
/** Without a road (or with an unknown limit) this long, the limit hides */
export const LIMIT_LOST_MS = 6000;

/** The limit shown while driving: changes only when the new one holds for a while. */
export class SpeedLimitTracker {
	/** km/h shown, null when none */
	shown: number | null = null;
	match: RoadMatch | null = null;
	private candidate: number | null = null;
	private candidateSince = 0;

	/** Matches a new fix; returns the limit to show (km/h, null when none). */
	update(fix: MatchFix & { time: number }, roads: Iterable<SpeedRoad>): number | null {
		this.match = matchRoad(fix, roads, this.match);
		const limit = this.match && this.match.limitKmh > 0 ? this.match.limitKmh : null;
		if (limit === this.shown) {
			this.candidate = null;
			return this.shown;
		}
		if (limit !== this.candidate || this.candidateSince === 0) {
			this.candidate = limit;
			this.candidateSince = fix.time;
		}
		const wait = limit === null ? LIMIT_LOST_MS : this.shown === null ? 0 : LIMIT_CONFIRM_MS;
		if (fix.time - this.candidateSince >= wait) {
			this.shown = limit;
			this.candidate = null;
			this.candidateSince = 0;
		}
		return this.shown;
	}

	reset(): void {
		this.shown = null;
		this.match = null;
		this.candidate = null;
		this.candidateSince = 0;
	}
}
