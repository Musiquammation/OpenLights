// BASIC light rhythm estimation.
//
// Placeholder until the statistical method is ready: the durations are the
// most recent observed ones (red = last SR->SG, green = last SG->SO/SR,
// orange = last SO->SR), the phase is anchored on the most recent switch.
// Keep the public functions (computeSchedule, colorAt, greenWindows) stable so
// the statistical method can replace the internals.

import { EventType, type LightEvent } from "@/client/app/model/types";

export type LightColor = "green" | "orange" | "red" | "unknown";
export type Confidence = "fresh" | "stale" | "desync" | "none" | "outage";

export interface Schedule {
	greenMs: number;
	orangeMs: number;
	redMs: number;
	cycleMs: number;
	/** a date (epoch ms) at which a green phase started */
	greenStartMs: number;
	/** date of the switch event used as anchor */
	anchorMs: number;
}

export interface PhaseState {
	color: LightColor;
	/** ms until the next change */
	remainingMs: number;
	nextColor: LightColor;
}

/** Orange duration assumed when users report SO but no SO->SR pair is known yet. */
export const DEFAULT_ORANGE_MS = 3000;
/** Durations outside of this range are ignored (human mistakes). */
const MIN_PHASE_MS = 1500;
const MAX_PHASE_MS = 5 * 60_000;
/** Reports of the same switch by several users closer than this are merged. */
const SAME_SWITCH_MS = 6000;
/** Older anchors make the prediction "stale". */
export const STALE_AFTER_MS = 30 * 60_000;
/** Tolerance when comparing an AG event with the prediction. */
const AG_TOLERANCE_MS = 2500;

const isSwitch = (e: LightEvent) => e.type === EventType.SR || e.type === EventType.SG || e.type === EventType.SO;
const valid = (d: number) => d >= MIN_PHASE_MS && d <= MAX_PHASE_MS;

/** Sorted switch events, with duplicate reports of the same switch merged (most recent kept). */
export function switchEvents(events: LightEvent[]): LightEvent[] {
	const sorted = events.filter(isSwitch).sort((a, b) => a.dateMs - b.dateMs);
	const result: LightEvent[] = [];
	for (const event of sorted) {
		const last = result[result.length - 1];
		if (last && last.type === event.type && event.dateMs - last.dateMs < SAME_SWITCH_MS) {
			result[result.length - 1] = event;
		} else {
			result.push(event);
		}
	}
	return result;
}

export function computeSchedule(events: LightEvent[]): Schedule | null {
	const switches = switchEvents(events);
	if (switches.length === 0) return null;
	let green: number | null = null;
	let greenEndsWithOrange = false;
	let orange: number | null = null;
	let red: number | null = null;
	const usesOrange = switches.some((e) => e.type === EventType.SO);

	// Most recent observation wins: walk forward and overwrite.
	for (let i = 1; i < switches.length; i++) {
		const a = switches[i - 1];
		const b = switches[i];
		const d = b.dateMs - a.dateMs;
		if (!valid(d) && !(a.type === EventType.SO && d > 0 && d <= MAX_PHASE_MS)) continue;
		if (a.type === EventType.SG && (b.type === EventType.SO || b.type === EventType.SR)) {
			green = d;
			greenEndsWithOrange = b.type === EventType.SO;
		} else if (a.type === EventType.SO && b.type === EventType.SR) {
			orange = d;
		} else if (a.type === EventType.SR && b.type === EventType.SG) {
			red = d;
		}
	}
	if (green === null || red === null) return null;
	const orangeMs = orange ?? (usesOrange ? DEFAULT_ORANGE_MS : 0);
	// A green measured up to SR includes the orange phase
	const greenMs = greenEndsWithOrange ? green : Math.max(MIN_PHASE_MS, green - orangeMs);
	const cycleMs = greenMs + orangeMs + red;

	const anchor = switches[switches.length - 1];
	const offset = anchor.type === EventType.SG ? 0 : anchor.type === EventType.SO ? greenMs : greenMs + orangeMs;
	return { greenMs, orangeMs, redMs: red, cycleMs, greenStartMs: anchor.dateMs - offset, anchorMs: anchor.dateMs };
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

export function colorAt(schedule: Schedule, t: number): PhaseState {
	const { greenMs, orangeMs, cycleMs } = schedule;
	const offset = mod(t - schedule.greenStartMs, cycleMs);
	if (offset < greenMs) return { color: "green", remainingMs: greenMs - offset, nextColor: orangeMs > 0 ? "orange" : "red" };
	if (offset < greenMs + orangeMs) return { color: "orange", remainingMs: greenMs + orangeMs - offset, nextColor: "red" };
	return { color: "red", remainingMs: cycleMs - offset, nextColor: "green" };
}

/** Green intervals [start, end] (epoch ms) overlapping [from, from + horizonMs]. */
export function greenWindows(schedule: Schedule, from: number, horizonMs: number): Array<[number, number]> {
	const windows: Array<[number, number]> = [];
	const { greenMs, cycleMs } = schedule;
	let start = schedule.greenStartMs + Math.floor((from - schedule.greenStartMs) / cycleMs) * cycleMs;
	while (start <= from + horizonMs) {
		const end = start + greenMs;
		if (end > from) windows.push([start, end]);
		start += cycleMs;
	}
	return windows;
}

/** Confidence in a schedule at time `now`, using AG events to detect desynchronizations. */
export function confidenceOf(schedule: Schedule | null, events: LightEvent[], now: number): Confidence {
	if (!schedule) return "none";
	for (const event of events) {
		if (event.type !== EventType.AG || event.dateMs <= schedule.anchorMs) continue;
		const before = colorAt(schedule, event.dateMs - AG_TOLERANCE_MS).color;
		const at = colorAt(schedule, event.dateMs).color;
		const after = colorAt(schedule, event.dateMs + AG_TOLERANCE_MS).color;
		if (at === "red" && before === "red" && after === "red") return "desync";
	}
	return now - schedule.anchorMs > STALE_AFTER_MS ? "stale" : "fresh";
}

export interface Prediction {
	schedule: Schedule | null;
	state: PhaseState | null;
	confidence: Confidence;
	lastEvent: LightEvent | null;
}

export function predict(events: LightEvent[], now: number, hasOutage = false): Prediction {
	const lastEvent = events.reduce<LightEvent | null>((last, e) => (!last || e.dateMs > last.dateMs ? e : last), null);
	if (hasOutage) return { schedule: null, state: null, confidence: "outage", lastEvent };
	const schedule = computeSchedule(events);
	return {
		schedule,
		state: schedule ? colorAt(schedule, now) : null,
		confidence: confidenceOf(schedule, events, now),
		lastEvent,
	};
}
