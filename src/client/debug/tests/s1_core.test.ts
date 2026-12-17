// Section 1: options, relative clock, user id, geodesy, .env parsing, light placement (admin), map.
import { describe, expect, it } from "vitest";
import { Clock, clock } from "@/client/app/clock";
import { angleDiff, bearing, destination, haversine, pointAlong, polylineLength, projectOnPolyline, slicePolyline } from "@/client/app/geo";
import { rotationUnlocked } from "@/client/app/map/gestures";
import { tileKey, tilesAround, VECTOR_MAX_ZOOM } from "@/client/app/map/offlineTiles";
import { formatSpan, scaleFraction } from "@/client/app/map/zoomScale";
import { crossingKeys, crossingsAlong, nearestRoad, nudge, placedLight, placeOnRoad, slideTo, SNAP_M, toNextCrossing } from "@/client/app/model/placement";
import { LIMIT_CONFIRM_MS, LIMIT_LOST_MS, matchRoad, SpeedLimitTracker, type SpeedRoad } from "@/client/app/model/speedLimit";
import { cellBox, cellKey, cellsAround, cellsWithin, SpeedRoadStore } from "@/client/app/sync/speedRoads";
import type { Road } from "@/client/app/net/api";
import { options, parseLatLon } from "@/client/app/options";
import { generateUserId, getUserId, USER_ID_KEY } from "@/client/app/userId";
// @ts-ignore -- plain JS module
import { parseEnv } from "../../../../scripts/env.mjs";

describe("options", () => {
	it("reads window.OPTIONS over the defaults", () => {
		expect(options.TIME_SPEED).toBe(10);
		expect(options.TILE_URL).toContain("{z}");
		expect(options.MAP_STYLE_URL).toMatch(/^https:/);
		expect(parseLatLon(" 48.1 , 2.5")).toEqual({ lat: 48.1, lon: 2.5 });
		expect(() => parseLatLon("nope")).toThrow();
	});
});

describe("clock", () => {
	it("runs TIME_SPEED times faster than real time", () => {
		let real = 1_000_000;
		const c = new Clock(10, () => real);
		expect(c.now()).toBe(1_000_000);
		real += 1000; // one real second
		expect(c.now()).toBe(1_000_000 + 10_000); // ten app seconds
		expect(c.toReal(10_000)).toBe(1000);
		expect(c.toSim(1000)).toBe(10_000);
	});

	it("global clock uses the options", () => {
		expect(clock.speed).toBe(options.TIME_SPEED);
	});

	it("rejects invalid speeds", () => {
		expect(() => new Clock(0)).toThrow();
	});
});

describe("user id", () => {
	it("is 256 random bits in hex, stored on first start", () => {
		localStorage.removeItem(USER_ID_KEY);
		const id = getUserId();
		expect(id).toMatch(/^[0-9a-f]{64}$/);
		expect(localStorage.getItem(USER_ID_KEY)).toBe(id);
		expect(getUserId()).toBe(id);
		expect(generateUserId()).not.toBe(id);
	});

	it("replaces a corrupted id", () => {
		localStorage.setItem(USER_ID_KEY, "corrupted");
		expect(getUserId()).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("geo", () => {
	const a = { lat: 48.85, lon: 2.35 };
	it("distances and bearings", () => {
		expect(haversine(a, { lat: 48.851, lon: 2.35 })).toBeCloseTo(111.2, 0);
		expect(bearing(a, { lat: 48.86, lon: 2.35 })).toBeCloseTo(0, 1);
		expect(bearing(a, { lat: 48.85, lon: 2.36 })).toBeCloseTo(90, 0);
		expect(angleDiff(350, 10)).toBe(20);
		const b = destination(a, 90, 500);
		expect(haversine(a, b)).toBeCloseTo(500, 0);
	});

	it("polylines", () => {
		const line = [a, destination(a, 0, 100), destination(destination(a, 0, 100), 90, 100)];
		expect(polylineLength(line)).toBeCloseTo(200, 0);
		const p = projectOnPolyline(destination(destination(a, 0, 50), 90, 10), line);
		expect(p.along).toBeCloseTo(50, 0);
		expect(p.offset).toBeCloseTo(10, 0);
		const slice = slicePolyline(line, 50, 100);
		expect(polylineLength(slice)).toBeCloseTo(100, 0);
		const { point, bearing: heading } = pointAlong(line, 150);
		expect(haversine(point, line[1])).toBeCloseTo(50, 0);
		expect(heading).toBeCloseTo(90, 0);
	});
});

describe(".env parsing", () => {
	it("splits SHARED / SERVER / CLIENT and converts values", () => {
		const env = parseEnv("A=1\n# SERVER\nB=x\n# CLIENT\nC=true\nD=\"q\"\n# a comment\nE=1.5");
		expect(env.SHARED).toEqual({ A: 1 });
		expect(env.SERVER).toEqual({ B: "x" });
		expect(env.CLIENT).toEqual({ C: true, D: "q", E: 1.5 });
	});
});

describe("light placement (admin)", () => {
	const o = { lat: 48.85, lon: 2.35 };
	// west -> east, 200 m, two-way; and a oneway going north
	const street: Road = { osmWayId: 1, points: [o, destination(o, 90, 200)], oneway: 0, name: "Street" };
	const north: Road = { osmWayId: 2, points: [destination(o, 180, 100), destination(o, 0, 100)], oneway: 1, name: "" };

	it("picks the nearest road within the distance", () => {
		expect(nearestRoad([street, north], destination(o, 90, 50), 20)?.osmWayId).toBe(1);
		expect(nearestRoad([street, north], destination(destination(o, 0, 40), 90, 3), 20)?.osmWayId).toBe(2);
		expect(nearestRoad([street, north], destination(destination(o, 90, 100), 0, 60), 20)).toBeNull();
	});

	it("places the light on the road, facing the traffic closest to the bearing", () => {
		const me = destination(destination(o, 90, 80), 0, 6);
		const east = placedLight(placeOnRoad(street, me, 95));
		expect(haversine(east.position, destination(o, 90, 80))).toBeLessThan(0.5);
		expect(angleDiff(east.bearing, 90)).toBeLessThan(1);
		expect(angleDiff(placedLight(placeOnRoad(street, me, 260)).bearing, 270)).toBeLessThan(1);
		// a oneway keeps its direction
		expect(angleDiff(placedLight(placeOnRoad(north, o, 180)).bearing, 0)).toBeLessThan(1);
	});

	it("slides along the road only, within its ends", () => {
		const placement = placeOnRoad(street, o, 90);
		const moved = placedLight(slideTo(placement, destination(destination(o, 90, 120), 0, 30)));
		expect(haversine(moved.position, destination(o, 90, 120))).toBeLessThan(0.5);
		const end = placedLight(slideTo(placement, destination(o, 90, 500)));
		expect(haversine(end.position, street.points[1])).toBeLessThan(0.5);
	});

	it("knows the crossings: snaps on them, nudges to the meter, tells the distance", () => {
		// a side street leaves the street 120 m east of o (same OSM node: same point)
		const corner = street.points[1];
		const crossing = destination(o, 90, 120);
		const withCorner: Road = { ...street, points: [o, crossing, corner] };
		const side: Road = { osmWayId: 3, points: [crossing, destination(crossing, 0, 80)], oneway: 0, name: "Side" };
		const keys = crossingKeys([withCorner, side, north]);
		const along = crossingsAlong(withCorner, keys);
		expect(along).toHaveLength(1);
		expect(along[0]).toBeCloseTo(120, 0);
		// traffic going east, 30 m before the crossing
		let placement = placeOnRoad(withCorner, destination(o, 90, 90), 90, along);
		expect(toNextCrossing(placement)).toBeCloseTo(30, 0);
		placement = nudge(placement, 1);
		expect(toNextCrossing(placement)).toBeCloseTo(29, 0);
		placement = nudge(placement, -3);
		expect(toNextCrossing(placement)).toBeCloseTo(32, 0);
		// dragged within SNAP_M of the crossing: on it
		placement = slideTo(placement, destination(crossing, 270, SNAP_M - 0.5));
		expect(haversine(placedLight(placement).position, crossing)).toBeLessThan(0.01);
		expect(toNextCrossing(placement)).toBe(0);
		// the traffic going west has no crossing ahead once past it
		const west = placeOnRoad(withCorner, destination(o, 90, 90), 270, along);
		expect(toNextCrossing(west)).toBeNull();
		expect(toNextCrossing(nudge(west, -40))).toBeCloseTo(10, 0);
	});
});

describe("map", () => {
	it("turns the map only past the rotation threshold, higher while zooming", () => {
		expect(rotationUnlocked(10, 1)).toBe(false);
		expect(rotationUnlocked(-16, 1)).toBe(true);
		expect(rotationUnlocked(20, 1.6)).toBe(false);
		expect(rotationUnlocked(26, 1.6)).toBe(true);
	});

	it("downloads vector tiles only up to their deepest zoom", () => {
		const tiles = tilesAround({ lat: 48.8, lon: 2.43 }, 2, 12, 18);
		expect(Math.max(...tiles.map((t) => t.z))).toBe(VECTOR_MAX_ZOOM);
		expect(tileKey(14, 1, 2)).toBe("v/14/1/2");
	});

	it("places the zooms on the zoom scale (closer at the top) and names its span", () => {
		expect(scaleFraction(18.5)).toBe(0);
		expect(scaleFraction(11)).toBe(1);
		expect(scaleFraction(25)).toBe(0);
		expect(scaleFraction(14.75)).toBeCloseTo(0.5);
		expect(formatSpan(347)).toBe("350 m");
		expect(formatSpan(3)).toBe("10 m");
		expect(formatSpan(1240)).toBe("1.2 km");
		expect(formatSpan(23400)).toBe("23 km");
	});
});

describe("speed limits", () => {
	const o = { lat: 48.8, lon: 2.43 };
	const road = (osmWayId: number, from: { lat: number; lon: number }, b: number, length: number, forwardKmh: number, backwardKmh = forwardKmh, oneway = 0, highway = "primary"): SpeedRoad => ({
		osmWayId,
		points: [from, destination(from, b, length)],
		oneway,
		forwardKmh,
		backwardKmh,
		highway,
		name: "",
	});
	// An avenue going east (50, 30 westwards), a street going north from its middle (30),
	// a parking aisle 8 m south of the avenue, a oneway going west 25 m north (70)
	const avenue = road(1, destination(o, 270, 300), 90, 600, 50, 30);
	const street = road(2, o, 0, 300, 30);
	const parking = road(3, destination(destination(o, 180, 8), 270, 100), 90, 200, 0, 0, 0, "service");
	const oneway = road(4, destination(destination(o, 0, 25), 90, 200), 270, 400, 70, 0, 1);
	const roads = [avenue, street, parking, oneway];
	const fix = (p: { lat: number; lon: number }, heading: number | null, speed = 10, accuracy = 5) => ({ ...p, heading, speed, accuracy });

	it("matches the road going the driver's way", () => {
		const west = destination(o, 270, 100);
		expect(matchRoad(fix(west, 90), roads)).toMatchObject({ road: { osmWayId: 1 }, forward: true, limitKmh: 50 });
		expect(matchRoad(fix(west, 270), roads)).toMatchObject({ road: { osmWayId: 1 }, forward: false, limitKmh: 30 });
		// on the side street, not on the avenue it starts from
		expect(matchRoad(fix(destination(o, 0, 40), 0), roads)?.road.osmWayId).toBe(2);
		// the parking aisle only wins when clearly nearer
		expect(matchRoad(fix(destination(west, 180, 4), 90), roads)?.road.osmWayId).toBe(1);
		expect(matchRoad(fix(destination(west, 180, 9), 90), roads)?.road.osmWayId).toBe(3);
		// a oneway is never matched against its traffic, nor is a crossing road
		const onOneway = destination(destination(o, 0, 25), 90, 100);
		expect(matchRoad(fix(onOneway, 270), roads)).toMatchObject({ road: { osmWayId: 4 }, limitKmh: 70 });
		expect(matchRoad(fix(onOneway, 90), roads)?.road.osmWayId).not.toBe(4);
		// far from every road
		expect(matchRoad(fix(destination(o, 180, 200), 90), roads)).toBeNull();
	});

	it("keeps the direction of the last match while standing still", () => {
		const west = destination(o, 270, 100);
		const moving = matchRoad(fix(west, 270), roads);
		expect(matchRoad(fix(west, null, 0), roads, moving)).toMatchObject({ forward: false, limitKmh: 30 });
		// unknown direction, two different limits: unknown
		expect(matchRoad(fix(west, null, 0), roads)?.limitKmh).toBe(0);
	});

	it("changes the shown limit only once the new one holds", () => {
		const tracker = new SpeedLimitTracker();
		const t0 = 1_000_000;
		const at = (p: { lat: number; lon: number }, heading: number, time: number) => tracker.update({ ...fix(p, heading), time }, roads);
		expect(at(destination(o, 270, 100), 90, t0)).toBe(50); // the first limit shows at once
		// on the side street: 30 after LIMIT_CONFIRM_MS
		expect(at(destination(o, 0, 40), 0, t0 + 1000)).toBe(50);
		expect(at(destination(o, 0, 60), 0, t0 + 1000 + LIMIT_CONFIRM_MS)).toBe(30);
		// off every road: the sign stays a while, then hides
		const away = destination(o, 0, 1000);
		expect(at(away, 0, t0 + 5000)).toBe(30);
		expect(at(away, 0, t0 + 5000 + LIMIT_LOST_MS)).toBeNull();
	});

	it("loads the cells around and ahead, once", async () => {
		expect(cellKey({ lat: 48.805, lon: 2.431 })).toBe("4880:162");
		expect(cellBox("4880:162").southWest.lat).toBeCloseTo(48.8, 6);
		const p = { lat: 48.8051, lon: 2.4374 };
		expect(cellsAround(p, null)).toEqual(["4880:162"]);
		expect(cellsAround(p, 0)).toContain("4881:162");

		const asked: string[] = [];
		const store = new SpeedRoadStore(async (box) => {
			const center = { lat: (box.southWest.lat + box.northEast.lat) / 2, lon: (box.southWest.lon + box.northEast.lon) / 2 };
			asked.push(cellKey(center));
			return [road(asked.length, center, 45, 100, 30)];
		});
		await store.ensure(p, 0, 0);
		await store.ensure(p, 0, 1000);
		expect(asked.sort()).toEqual(["4880:162", "4881:162"]);
		expect(store.size).toBe(2);
		const { southWest, northEast } = cellBox("4880:162");
		expect([...store.near({ lat: (southWest.lat + northEast.lat) / 2, lon: (southWest.lon + northEast.lon) / 2 })]).toHaveLength(1);
	});

	it("gives the admin the cells around a light, fetched once, also while a driver fetch runs", async () => {
		const p = { lat: 48.8051, lon: 2.4374 };
		expect(cellsWithin(p, 300).sort()).toEqual(["4880:162"]);
		expect(cellsWithin({ lat: 48.8099, lon: 2.4374 }, 300).sort()).toEqual(["4880:162", "4881:162"]);
		let calls = 0;
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		const store = new SpeedRoadStore(async (box) => {
			calls++;
			await gate;
			const center = { lat: (box.southWest.lat + box.northEast.lat) / 2, lon: (box.southWest.lon + box.northEast.lon) / 2 };
			return [{ ...road(calls, center, 90, 100, 30), name: "Rue " + calls }];
		});
		const driver = store.ensure(p, null, 0);
		let counted = -1;
		const admin = store.ensureArea(p, 300, 0, (n) => (counted = n));
		expect(counted).toBe(1);
		release();
		expect(await admin).toEqual([]);
		await driver;
		expect(calls).toBe(1); // the admin waited for the driver's fetch
		expect(store.hasArea(p, 300)).toBe(true);
		expect([...store.near(p, 400)].map((r) => r.name)).toEqual(["Rue 1"]);
		// already there: nothing to fetch
		expect(await store.ensureArea(p, 300, 1000, (n) => (counted = n))).toEqual([]);
		expect(counted).toBe(0);
		expect(calls).toBe(1);
	});

	it("forgets a road that left a refreshed cell, and tells the admin a failed cell", async () => {
		const p = { lat: 48.8051, lon: 2.4374 };
		let roads = [road(1, p, 90, 100, 30), road(2, p, 0, 100, 30)];
		let fail = false;
		const store = new SpeedRoadStore(async () => {
			if (fail) throw new Error("offline");
			return roads;
		});
		await store.ensure(p, null, 0);
		expect(store.size).toBe(2);
		roads = [road(1, p, 90, 100, 30)];
		await store.ensure(p, null, 8 * 24 * 3600_000);
		expect(store.size).toBe(1);
		fail = true;
		expect(await store.ensureArea({ lat: 48.9051, lon: 2.4374 }, 100, 0)).toEqual(["4890:162"]);
	});

	it("asks an empty cell again soon (roads imported later), a full one after a week", async () => {
		const p = { lat: 48.8051, lon: 2.4374 };
		let roads = 0;
		let calls = 0;
		const store = new SpeedRoadStore(async () => {
			calls++;
			return roads ? [road(1, p, 45, 100, 30)] : [];
		});
		await store.ensure(p, null, 0);
		await store.ensure(p, null, 60_000);
		expect(calls).toBe(1);
		roads = 1;
		await store.ensure(p, null, 11 * 60_000);
		expect(calls).toBe(2);
		expect(store.size).toBe(1);
		await store.ensure(p, null, 3 * 24 * 3600_000);
		expect(calls).toBe(2);
	});
});
