// Section 1: options, relative clock, user id, geodesy, .env parsing, light placement (admin), map.
import { describe, expect, it } from "vitest";
import { Clock, clock } from "@/client/app/clock";
import { angleDiff, bearing, destination, haversine, pointAlong, polylineLength, projectOnPolyline, slicePolyline } from "@/client/app/geo";
import { rotationUnlocked } from "@/client/app/map/gestures";
import { tileKey, tilesAround, VECTOR_MAX_ZOOM } from "@/client/app/map/offlineTiles";
import { formatSpan, scaleFraction } from "@/client/app/map/zoomScale";
import { nearestRoad, placedLight, placeOnRoad, slideTo } from "@/client/app/model/placement";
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
