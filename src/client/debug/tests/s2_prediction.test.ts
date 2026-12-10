// Section 2: basic rhythm estimation and speed advice.
import { describe, expect, it } from "vitest";
import { colorAt, computeSchedule, confidenceOf, DEFAULT_ORANGE_MS, greenWindows, predict, STALE_AFTER_MS, switchEvents } from "@/client/app/model/prediction";
import { formatRange, speedRanges } from "@/client/app/model/speedAdvice";
import { EventType } from "@/client/app/model/types";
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
