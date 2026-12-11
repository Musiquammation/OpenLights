// Light rhythm prediction.
//
// The statistical estimate is computed by the server from the light's whole
// history (skills/light-rhythm, src/server/rhythm.py) and sent as
// `Light.rhythm`: per timeslot, the cycle, the red duration and the anchor
// with their standard errors. From it this module builds the schedule of the
// timeslot running at a given date, and the probability that the light is red.
//
// Fallback, when the server has no estimate (too few events) or when live
// reports contradict it: the BASIC estimator, where the durations are the most
// recent observed ones (red = last SR->SG, green = last SG->SO/SR,
// orange = last SO->SR) and the phase is anchored on the most recent switch.

import { EventType, type LightEvent, type LightRhythm, type RhythmTimeslot } from "@/client/app/model/types";

export type LightColor = "green" | "orange" | "red" | "unknown";
export type Confidence = "fresh" | "stale" | "desync" | "none" | "outage";

export interface Schedule {
	greenMs: number;
	orangeMs: number;
	redMs: number;
	cycleMs: number;
	/** a date (epoch ms) at which a green phase started */
	greenStartMs: number;
	/** date of the switch event used as anchor (rhythm: the start of a red) */
	anchorMs: number;
	/** standard error (ms) of the switch dates; 0 when unknown (basic estimator) */
	uncertaintyMs: number;
	source: "basic" | "rhythm";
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

/**
 * The schedule at date `at`: from the server's rhythm estimate when it has one for
 * that hour, else from the basic estimator.
 */
export function computeSchedule(events: LightEvent[], rhythm: LightRhythm | null = null, at?: number): Schedule | null {
	if (rhythm && at !== undefined) {
		const schedule = rhythmSchedule(rhythm, at);
		if (schedule) return schedule;
	}
	return basicSchedule(events);
}

/** The basic estimator: most recent durations, anchored on the most recent switch. */
export function basicSchedule(events: LightEvent[]): Schedule | null {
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
	return { greenMs, orangeMs, redMs: red, cycleMs, greenStartMs: anchor.dateMs - offset, anchorMs: anchor.dateMs, uncertaintyMs: 0, source: "basic" };
}

// ---------------------------------------------------------------- statistical estimate

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Above this standard error of the switch dates, the prediction is "stale". */
export const STALE_STD_MS = 3000;
/** A desynchronization ending less than this ago makes the prediction "desync". */
export const RECENT_DESYNC_MS = 30 * 60_000;
/** A switch report later than this after the predicted switch contradicts the estimate. */
const TAP_TOLERANCE_MS = 5000;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Offset (ms) of the local time of `timeZone` at the date `t`. */
export function utcOffsetMs(t: number, timeZone: string): number {
	let format = formatters.get(timeZone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		});
		formatters.set(timeZone, format);
	}
	const seconds = Math.floor(t / 1000) * 1000;
	const parts: Record<string, number> = {};
	for (const part of format.formatToParts(new Date(seconds))) parts[part.type] = Number(part.value);
	return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - seconds;
}

/** The timeslot running at date `t` (the last one started), and `t` in local ms. */
export function timeslotAt(rhythm: LightRhythm, t: number): { slot: RhythmTimeslot; local: number } | null {
	if (rhythm.timeslots.length === 0) return null;
	let local: number;
	try {
		local = t + utcOffsetMs(t, rhythm.timeZone);
	} catch {
		local = t; // unknown time zone: UTC
	}
	const hour = Math.floor(mod(local, DAY_MS) / HOUR_MS);
	const sorted = [...rhythm.timeslots].sort((a, b) => a.startHour - b.startHour);
	// before the first start hour, the last timeslot of the day before runs
	const slot = sorted.filter((s) => s.startHour <= hour).pop() ?? sorted[sorted.length - 1];
	return { slot, local };
}

/** ms since the anchor origin of `slot` (the plan's start, the day the run started). */
function elapsedInSlot(slot: RhythmTimeslot, local: number): number {
	return mod(local - slot.anchorOriginHour * HOUR_MS, DAY_MS);
}

/** The schedule of the timeslot running at `t`, from the rhythm estimate. */
export function rhythmSchedule(rhythm: LightRhythm, t: number): Schedule | null {
	const found = timeslotAt(rhythm, t);
	if (!found || !found.slot.estimated || !(found.slot.cycleMs > 0)) return null;
	const { slot, local } = found;
	const elapsed = elapsedInSlot(slot, local);
	const n = Math.floor((elapsed - slot.anchorMs) / slot.cycleMs);
	const redStart = t - elapsed + slot.anchorMs + n * slot.cycleMs;
	const notGreen = slot.redMs;
	const orangeMs = Math.min(rhythm.orangeMs, notGreen / 2);
	return {
		greenMs: slot.cycleMs - notGreen,
		orangeMs,
		redMs: notGreen - orangeMs,
		cycleMs: slot.cycleMs,
		greenStartMs: redStart + notGreen,
		anchorMs: redStart,
		uncertaintyMs: Math.hypot(slot.anchorStdMs, slot.redStdMs),
		source: "rhythm",
	};
}

/** Standard normal cumulative distribution function. */
export function normalCdf(z: number): number {
	// Abramowitz & Stegun 7.1.26 (|error| < 1.5e-7)
	const x = Math.abs(z) / Math.SQRT2;
	const k = 1 / (1 + 0.3275911 * x);
	const erf = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-x * x);
	return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * Probability that the light is red (orange included) at date `t`, null without an
 * estimate for its hour. Continuous: red of cycle n is [A + nC, A + nC + R), with
 * A ~ N(anchor, anchorStd) and A + R ~ N(anchor + red, hypot(anchorStd, redStd)).
 */
export function redProbability(rhythm: LightRhythm, t: number): number | null {
	const found = timeslotAt(rhythm, t);
	if (!found || !found.slot.estimated || !(found.slot.cycleMs > 0)) return null;
	const { slot, local } = found;
	const x = elapsedInSlot(slot, local);
	const startStd = Math.max(slot.anchorStdMs, 1e-3);
	const endStd = Math.max(Math.hypot(slot.anchorStdMs, slot.redStdMs), 1e-3);
	const n0 = Math.floor((x - slot.anchorMs) / slot.cycleMs);
	let p = 0;
	for (let n = n0 - 1; n <= n0 + 1; n++) {
		const y = x - n * slot.cycleMs;
		p += normalCdf((y - slot.anchorMs) / startStd) - normalCdf((y - slot.anchorMs - slot.redMs) / endStd);
	}
	return Math.min(1, Math.max(0, p));
}

/**
 * Do reports received after the estimate contradict it? An AG while surely red, or a
 * switch reported long after the predicted one (taps are late, never much).
 */
function contradicts(rhythm: LightRhythm, events: LightEvent[]): boolean {
	for (const event of events) {
		if (event.dateMs <= rhythm.computedMs) continue;
		const schedule = rhythmSchedule(rhythm, event.dateMs);
		if (!schedule) continue;
		const tolerance = Math.max(TAP_TOLERANCE_MS, 3 * schedule.uncertaintyMs);
		if (event.type === EventType.AG) {
			const p = redProbability(rhythm, event.dateMs - AG_TOLERANCE_MS);
			if (p !== null && p > 0.99 && (redProbability(rhythm, event.dateMs) ?? 0) > 0.99) return true;
			continue;
		}
		if (!isSwitch(event)) continue;
		// how long after the predicted switch of this kind the report came
		const switchStart = event.type === EventType.SG ? schedule.greenStartMs : schedule.anchorMs;
		const delay = mod(event.dateMs - switchStart, schedule.cycleMs);
		if (delay > tolerance && delay < schedule.cycleMs - tolerance) return true;
	}
	return false;
}

/** Confidence in the rhythm estimate at `now`. */
export function rhythmConfidence(rhythm: LightRhythm, schedule: Schedule, events: LightEvent[], now: number): Confidence {
	if (contradicts(rhythm, events)) return "desync";
	if (rhythm.desyncEndMs > 0 && now - rhythm.desyncEndMs < RECENT_DESYNC_MS) return "desync";
	return schedule.uncertaintyMs > STALE_STD_MS ? "stale" : "fresh";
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
export function confidenceOf(schedule: Schedule | null, events: LightEvent[], now: number, rhythm: LightRhythm | null = null): Confidence {
	if (!schedule) return "none";
	if (schedule.source === "rhythm" && rhythm) return rhythmConfidence(rhythm, schedule, events, now);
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
	/** probability that the light is red now (statistical estimate only) */
	redProbability: number | null;
}

export function predict(events: LightEvent[], now: number, hasOutage = false, rhythm: LightRhythm | null = null): Prediction {
	const lastEvent = events.reduce<LightEvent | null>((last, e) => (!last || e.dateMs > last.dateMs ? e : last), null);
	if (hasOutage) return { schedule: null, state: null, confidence: "outage", lastEvent, redProbability: null };
	let schedule = computeSchedule(events, rhythm, now);
	let confidence = confidenceOf(schedule, events, now, rhythm);
	if (schedule?.source === "rhythm" && confidence === "desync") {
		// Live reports disagree with the estimate: the most recent switches know better
		const basic = basicSchedule(events);
		if (basic && confidenceOf(basic, events, now) === "fresh") {
			schedule = basic;
			confidence = "fresh";
		}
	}
	return {
		schedule,
		state: schedule ? colorAt(schedule, now) : null,
		confidence,
		lastEvent,
		redProbability: schedule?.source === "rhythm" && rhythm ? redProbability(rhythm, now) : null,
	};
}
