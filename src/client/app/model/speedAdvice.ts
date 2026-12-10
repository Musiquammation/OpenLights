// Speed ranges that guarantee arriving at a green light without stopping.

import { greenWindows, type Schedule } from "@/client/app/model/prediction";

export interface SpeedRange {
	minKmh: number;
	maxKmh: number;
	/** the green window that this range reaches (epoch ms) */
	windowStart: number;
	windowEnd: number;
}

export interface SpeedLimits {
	minKmh: number;
	maxKmh: number;
	/** safety margin kept at both ends of each green window */
	marginMs?: number;
	/** how far ahead green windows are considered */
	horizonMs?: number;
}

/**
 * Example: the light is red for 20 more seconds and is 100 m away: the car must
 * not arrive before 20 s, so it must drive at most 100 m / 20 s = 18 km/h.
 */
export function speedRanges(schedule: Schedule, now: number, distanceM: number, limits: SpeedLimits): SpeedRange[] {
	const margin = limits.marginMs ?? 1000;
	const horizon = limits.horizonMs ?? Math.max(3 * schedule.cycleMs, 120_000);
	const ranges: SpeedRange[] = [];
	for (const [start, end] of greenWindows(schedule, now, horizon)) {
		const a = Math.max(0, start + margin - now) / 1000; // earliest arrival, s
		const b = (end - margin - now) / 1000; // latest arrival, s
		if (b <= 0 || b <= a) continue;
		const fastest = a === 0 ? Infinity : (distanceM / a) * 3.6;
		const slowest = (distanceM / b) * 3.6;
		const minKmh = Math.max(slowest, limits.minKmh);
		const maxKmh = Math.min(fastest, limits.maxKmh);
		if (minKmh <= maxKmh) ranges.push({ minKmh, maxKmh, windowStart: start, windowEnd: end });
	}
	return ranges;
}

/** Human-readable range: "≤ 18 km/h", "≥ 22 km/h", "22–40 km/h", "any speed". */
export function formatRange(range: SpeedRange, limits: SpeedLimits): string {
	const lo = Math.ceil(range.minKmh);
	const hi = Math.floor(range.maxKmh);
	const atMin = range.minKmh <= limits.minKmh + 0.01;
	const atMax = range.maxKmh >= limits.maxKmh - 0.01;
	if (atMin && atMax) return "any speed";
	if (atMax) return `≥ ${lo} km/h`;
	if (atMin) return `≤ ${hi} km/h`;
	return `${lo}–${hi} km/h`;
}
