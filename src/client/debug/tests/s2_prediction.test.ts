// Section 2: rhythm estimation (basic and statistical) and speed advice.
import { describe, expect, it } from "vitest";
import {
	colorAt,
	computeSchedule,
	confidenceOf,
	DEFAULT_ORANGE_MS,
	greenWindows,
	predict,
	redProbability,
	rhythmSchedule,
	STALE_AFTER_MS,
	switchEvents,
	utcOffsetMs,
} from "@/client/app/model/prediction";
import { formatRange, speedRanges } from "@/client/app/model/speedAdvice";
import { EventType, type LightRhythm, type RhythmTimeslot } from "@/client/app/model/types";
import { cycleEvents, USER } from "./helpers";

const T0 = 1_700_000_000_000;

describe("schedule", () => {
	it("uses the most recent durations", () => {
		const events = cycleEvents(1, T0, 30, 3, 40, 3);
		const s = computeSchedule(events)!;
		expect(s.greenMs).toBe(30_000);
		expect(s.orangeMs).toBe(3_000);
		expect(s.redMs).toBe(40_000);
		expect(s.cycleMs).toBe(73_000);
	});

	it("takes the newest observation when the rhythm changes", () => {
		const old = cycleEvents(1, T0, 30, 3, 40, 2);
		const recent = cycleEvents(1, T0 + 2 * 73_000, 20, 3, 25, 2);
		const s = computeSchedule([...old, ...recent])!;
		expect(s.greenMs).toBe(20_000);
		expect(s.redMs).toBe(25_000);
	});

	it("needs both a red and a green duration", () => {
		expect(computeSchedule([])).toBeNull();
		expect(computeSchedule([{ lightId: 1, dateMs: T0, type: EventType.SG, userId: USER }])).toBeNull();
	});

	it("without orange reports, green is SG->SR and orange is 0", () => {
		const events = cycleEvents(1, T0, 30, 0, 40, 2);
		const s = computeSchedule(events)!;
		expect(s.orangeMs).toBe(0);
		expect(s.greenMs).toBe(30_000);
	});

	it("assumes a default orange when only SO->SG pairs are missing", () => {
		const events = [
			{ lightId: 1, dateMs: T0, type: EventType.SR, userId: USER },
			{ lightId: 1, dateMs: T0 + 40_000, type: EventType.SG, userId: USER },
			{ lightId: 1, dateMs: T0 + 70_000, type: EventType.SO, userId: USER },
		];
		expect(computeSchedule(events)!.orangeMs).toBe(DEFAULT_ORANGE_MS);
	});

	it("merges the reports of the same switch by several users", () => {
		const events = [
			{ lightId: 1, dateMs: T0, type: EventType.SG, userId: USER },
			{ lightId: 1, dateMs: T0 + 800, type: EventType.SG, userId: "cd".repeat(32) },
			{ lightId: 1, dateMs: T0 + 30_000, type: EventType.SR, userId: USER },
		];
		expect(switchEvents(events)).toHaveLength(2);
	});
});

describe("colors", () => {
	const s = computeSchedule(cycleEvents(1, T0, 30, 3, 40, 2))!;
	const lastGreen = T0 + 73_000;

	it("gives the color and the remaining time", () => {
		expect(colorAt(s, lastGreen + 10_000)).toEqual({ color: "green", remainingMs: 20_000, nextColor: "orange" });
		expect(colorAt(s, lastGreen + 31_000)).toEqual({ color: "orange", remainingMs: 2_000, nextColor: "red" });
		expect(colorAt(s, lastGreen + 50_000)).toEqual({ color: "red", remainingMs: 23_000, nextColor: "green" });
		// extrapolated ten cycles later
		expect(colorAt(s, lastGreen + 10 * 73_000 + 5_000).color).toBe("green");
	});

	it("lists the green windows", () => {
		const windows = greenWindows(s, lastGreen + 50_000, 100_000);
		expect(windows[0]).toEqual([lastGreen + 73_000, lastGreen + 103_000]);
		expect(windows).toHaveLength(2);
	});
});

describe("confidence", () => {
	const events = cycleEvents(1, T0, 30, 3, 40, 2);
	const s = computeSchedule(events)!;
	const lastGreen = T0 + 73_000;

	it("is fresh, then stale", () => {
		expect(confidenceOf(s, events, lastGreen + 60_000)).toBe("fresh");
		expect(confidenceOf(s, events, lastGreen + STALE_AFTER_MS + 120_000)).toBe("stale");
	});

	it("detects a desynchronization when someone passes at predicted red", () => {
		const ag = { lightId: 1, dateMs: lastGreen + 73_000 + 50_000, type: EventType.AG, userId: USER };
		expect(confidenceOf(s, [...events, ag], ag.dateMs + 1000)).toBe("desync");
	});

	it("passing at green is consistent", () => {
		const ag = { lightId: 1, dateMs: lastGreen + 73_000 + 10_000, type: EventType.AG, userId: USER };
		expect(confidenceOf(s, [...events, ag], ag.dateMs + 1000)).toBe("fresh");
	});

	it("an outage overrides the prediction", () => {
		expect(predict(events, lastGreen, true).confidence).toBe("outage");
	});
});

describe("speed advice", () => {
	// Light red for 20 more seconds, 100 m away: drive at most 18 km/h.
	const events = cycleEvents(1, T0, 30, 0, 40, 2);
	const s = computeSchedule(events)!;
	const redStart = T0 + 70_000 + 30_000;
	const now = redStart + 20_000; // 20 s of red left
	const limits = { minKmh: 5, maxKmh: 50, marginMs: 0 };

	it("example of the specification", () => {
		const ranges = speedRanges(s, now, 100, limits);
		// arrive between 20 s (end of red) and 50 s (end of the next green)
		expect(ranges[0].maxKmh).toBeCloseTo(18, 5);
		expect(ranges[0].minKmh).toBeCloseTo((100 / 50) * 3.6, 5);
		expect(formatRange(ranges[0], limits)).toBe("8–18 km/h");
		const cityLimits = { ...limits, minKmh: 10 };
		expect(formatRange(speedRanges(s, now, 100, cityLimits)[0], cityLimits)).toBe("≤ 18 km/h");
	});

	it("green now and close: any speed above the slowest", () => {
		const greenNow = T0 + 70_000 + 5_000; // 25 s of green left
		const ranges = speedRanges(s, greenNow, 100, limits);
		expect(ranges[0].maxKmh).toBe(50);
		expect(formatRange(ranges[0], limits)).toBe("≥ 15 km/h");
	});

	it("no window when the light is too far for the speed limits", () => {
		const ranges = speedRanges(s, now, 100_000, { ...limits, horizonMs: 60_000 });
		expect(ranges).toHaveLength(0);
	});
});

describe("statistical rhythm (server estimate)", () => {
	// 2026-01-05 00:00 in Paris (UTC+1)
	const MIDNIGHT = Date.UTC(2026, 0, 4, 23, 0, 0);
	const slot = (startHour: number, cycleS: number, redS: number, anchorMs: number): RhythmTimeslot => ({
		startHour,
		estimated: true,
		anchorOriginHour: startHour,
		cycleMs: cycleS * 1000,
		redMs: redS * 1000,
		redStdMs: 200,
		anchorMs,
		anchorStdMs: 300,
		anchors: 100,
	});
	const rhythm: LightRhythm = {
		timeslots: [slot(0, 70, 50, 400), slot(7, 75, 40, 0)],
		timeZone: "Europe/Paris",
		orangeMs: 3000,
		desyncStartMs: 0,
		desyncEndMs: 0,
		computedMs: MIDNIGHT,
		eventCount: 500,
	};
	// a red starts at 00:00:00.4 + n * 70 s
	const redStart = MIDNIGHT + 3 * 70_000 + 400;

	it("computes the local time of the light", () => {
		expect(utcOffsetMs(MIDNIGHT, "Europe/Paris")).toBe(3_600_000);
		expect(utcOffsetMs(Date.UTC(2026, 6, 1, 12), "Europe/Paris")).toBe(7_200_000);
	});

	it("builds the schedule of the running timeslot", () => {
		const s = rhythmSchedule(rhythm, redStart + 10_000)!;
		expect(s.source).toBe("rhythm");
		expect(s.cycleMs).toBe(70_000);
		expect(s.anchorMs).toBe(redStart);
		expect(s.greenStartMs).toBe(redStart + 50_000);
		// the orange is the first part of the red of the model
		expect(s.orangeMs).toBe(3000);
		expect(s.redMs).toBe(47_000);
		expect(s.greenMs).toBe(20_000);
		expect(s.uncertaintyMs).toBeCloseTo(Math.hypot(300, 200), 5);
		expect(colorAt(s, redStart + 10_000)).toEqual({ color: "red", remainingMs: 40_000, nextColor: "green" });
		expect(colorAt(s, redStart + 1000).color).toBe("orange");
		// 07:00 local: the second plan restarts red
		const seven = MIDNIGHT + 7 * 3_600_000;
		const later = rhythmSchedule(rhythm, seven + 10_000)!;
		expect(later.cycleMs).toBe(75_000);
		expect(later.anchorMs).toBe(seven);
	});

	it("gives a continuous probability of red", () => {
		expect(redProbability(rhythm, redStart + 20_000)).toBeGreaterThan(0.999);
		expect(redProbability(rhythm, redStart + 60_000)).toBeLessThan(0.001);
		expect(redProbability(rhythm, redStart)).toBeCloseTo(0.5, 2);
		expect(redProbability(rhythm, redStart + 50_000)).toBeCloseTo(0.5, 2);
		expect(redProbability({ ...rhythm, timeslots: [] }, redStart)).toBeNull();
	});

	it("is used by predict, with the basic estimator as fallback", () => {
		const now = redStart + 10_000;
		const p = predict([], now, false, rhythm);
		expect(p.schedule?.source).toBe("rhythm");
		expect(p.confidence).toBe("fresh");
		expect(p.redProbability).toBeGreaterThan(0.99);
		expect(predict([], now).schedule).toBeNull();
		const unestimated = { ...rhythm, timeslots: [{ ...slot(0, 70, 50, 400), estimated: false }] };
		expect(predict(cycleEvents(1, T0, 30, 3, 40, 2), now, false, unestimated).schedule?.source).toBe("basic");
	});

	it("is stale when the phase is uncertain, desync after a recent desynchronization", () => {
		const now = redStart + 10_000;
		const vague = { ...rhythm, timeslots: [{ ...slot(0, 70, 50, 400), anchorStdMs: 5000 }] };
		expect(predict([], now, false, vague).confidence).toBe("stale");
		const jumped = { ...rhythm, desyncStartMs: now - 600_000, desyncEndMs: now - 300_000 };
		expect(predict([], now, false, jumped).confidence).toBe("desync");
	});

	it("live reports contradicting the estimate switch to the latest reports", () => {
		// the light now runs a 73 s cycle, reported after the estimate was computed
		const events = cycleEvents(1, redStart + 15_000, 30, 3, 40, 2);
		const now = events[events.length - 1].dateMs + 5000;
		const p = predict(events, now, false, rhythm);
		expect(p.schedule?.source).toBe("basic");
		expect(p.confidence).toBe("fresh");
		// reports agreeing with it (late by a human delay) keep it
		const agreeing = [
			{ lightId: 1, dateMs: redStart + 1200, type: EventType.SR, userId: USER },
			{ lightId: 1, dateMs: redStart + 51_500, type: EventType.SG, userId: USER },
		];
		expect(predict(agreeing, redStart + 55_000, false, rhythm).schedule?.source).toBe("rhythm");
	});
});
