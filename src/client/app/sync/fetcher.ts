// Decides which lights to request from the server:
//   - when an intersection comes in sight: every light within a radius of it
//   - when following a route: the lights along the next part of the route
//   - otherwise: the lights straight ahead on the current axis
// Distances come from the settings (bounded by the .env maxima).

import { destination, haversine, projectOnPolyline, slicePolyline, type LatLon } from "@/client/app/geo";
import type { LightsQuery } from "@/client/app/net/api";
import type { Intersection } from "@/client/app/model/types";
import type { Settings } from "@/client/app/storage/settings";

export interface FetchPlan {
	kind: "intersection" | "route" | "axis" | "around";
	query: LightsQuery;
	/** identical keys are not fetched again before the TTL */
	key: string;
}

export interface PlanInput {
	position: LatLon;
	heading: number | null;
	/** m/s */
	speed: number;
	route: LatLon[] | null;
	intersections: Iterable<Intersection>;
	settings: Pick<Settings, "intersectionRadius" | "routeLookahead" | "axisLookahead">;
	/** radius used when standing still (no heading): defaults to the intersection radius */
	aroundRadius?: number;
}

const CORRIDOR_WIDTH = 30;
const MIN_HEADING_SPEED = 1;

export function planFetches(input: PlanInput): FetchPlan[] {
	const { position, heading, settings } = input;
	const plans: FetchPlan[] = [];

	if (input.route && input.route.length >= 2) {
		const { along } = projectOnPolyline(position, input.route);
		const points = slicePolyline(input.route, along, settings.routeLookahead);
		// One key per third of the look-ahead: re-fetch as we progress
		const step = Math.max(50, settings.routeLookahead / 3);
		if (points.length >= 2) plans.push({ kind: "route", key: `route:${Math.floor(along / step)}:${settings.routeLookahead}`, query: { corridor: { points, widthM: CORRIDOR_WIDTH } } });
	} else if (heading !== null && input.speed >= MIN_HEADING_SPEED) {
		const end = destination(position, heading, settings.axisLookahead);
		const cell = gridKey(position, settings.axisLookahead / 4);
		plans.push({ kind: "axis", key: `axis:${cell}:${Math.round(heading / 30) % 12}`, query: { corridor: { points: [position, end], widthM: CORRIDOR_WIDTH } } });
	} else {
		const radius = Math.max(settings.intersectionRadius, input.aroundRadius ?? 0);
		plans.push({ kind: "around", key: `around:${gridKey(position, radius)}`, query: { circle: { center: position, radiusM: radius } } });
	}

	for (const intersection of input.intersections) {
		if (haversine(position, intersection) <= settings.intersectionRadius) {
			plans.push({
				kind: "intersection",
				key: `intersection:${intersection.id}`,
				query: { circle: { center: { lat: intersection.lat, lon: intersection.lon }, radiusM: settings.intersectionRadius } },
			});
		}
	}
	return plans;
}

function gridKey(p: LatLon, sizeM: number): string {
	const size = Math.max(sizeM, 20) / 111_000;
	return `${Math.floor(p.lat / size)}:${Math.floor(p.lon / size)}`;
}

/** Runs the plans, skipping recently fetched keys. */
export class Fetcher {
	private fetched = new Map<string, number>();
	private running = false;

	constructor(private readonly execute: (plan: FetchPlan) => Promise<void>, private readonly ttlMs = 90_000) {}

	async run(plans: FetchPlan[], now: number): Promise<FetchPlan[]> {
		if (this.running) return [];
		this.running = true;
		const done: FetchPlan[] = [];
		try {
			for (const plan of plans) {
				const last = this.fetched.get(plan.key);
				if (last !== undefined && now - last < this.ttlMs) continue;
				await this.execute(plan);
				this.fetched.set(plan.key, now);
				done.push(plan);
			}
		} finally {
			this.running = false;
		}
		return done;
	}

	/** Forgets the fetched keys (e.g. after a settings change or a new route). */
	reset(prefix = ""): void {
		for (const key of [...this.fetched.keys()]) if (key.startsWith(prefix)) this.fetched.delete(key);
	}
}
