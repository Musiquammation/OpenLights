// Which light is the car heading to, and when did it pass a light.

import { angleDiff, bearing, haversine, type LatLon } from "@/client/app/geo";
import type { Light } from "@/client/app/model/types";

export interface TargetOptions {
	maxDistance: number;
	/** the light must be within this angle of the heading */
	coneDeg?: number;
	/** the light approach must match the heading within this angle */
	approachToleranceDeg?: number;
}

export interface Target {
	light: Light;
	distance: number;
}

/** Lights whose approach is unknown are only chosen when no matching light is closer than this extra distance. */
const UNKNOWN_APPROACH_PENALTY_M = 60;

export function findTargetLight(position: LatLon, heading: number | null, lights: Iterable<Light>, opts: TargetOptions): Target | null {
	if (heading === null) return null;
	const cone = opts.coneDeg ?? 40;
	const approachTolerance = opts.approachToleranceDeg ?? 45;
	let best: Target | null = null;
	let bestScore = Infinity;
	for (const light of lights) {
		const distance = haversine(position, light);
		if (distance > opts.maxDistance) continue;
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
