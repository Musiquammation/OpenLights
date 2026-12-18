// Section 5: GPS providers with TIME_SPEED, light targeting, and the client
// talking to a real Python server (src/server/debug/testserver.py).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clock } from "@/client/app/clock";
import { Geocoder } from "@/client/app/geocoding";
import { destination, haversine } from "@/client/app/geo";
import { SpeedLimitTracker } from "@/client/app/model/speedLimit";
import { distanceAlongApproach, findRouteTargetLight, findTargetLight, PassDetector } from "@/client/app/model/targeting";
import { EventType } from "@/client/app/model/types";
import { Api } from "@/client/app/net/api";
import { ProtoCodec } from "@/client/app/net/proto";
import { CodeGpsProvider, DotsGpsProvider, polylineTrajectory } from "@/client/app/providers/gps-providers";
import { ProviderRegistry } from "@/client/app/providers/registry";
import { OsrmRoutingProvider, parseSteps, StraightRoutingProvider } from "@/client/app/providers/routing-providers";
import { formatDistance, formatDuration, guidance, laneHint, remaining } from "@/client/app/model/guidance";
import type { GpsFix } from "@/client/app/providers/GpsProvider";
import { LightStore } from "@/client/app/sync/lightStore";
import { SpeedRoadStore } from "@/client/app/sync/speedRoads";
import { makeLight, USER } from "./helpers";

const P = { lat: 48.85, lon: 2.35 };

describe("providers", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it("registry reports missing providers", () => {
		const registry = new ProviderRegistry();
		expect(registry.missing()).toEqual(["gps", "routing"]);
		expect(() => registry.check()).toThrow(/gps, routing/);
		registry.set("routing", new StraightRoutingProvider());
		expect(registry.missing()).toEqual(["gps"]);
	});

	it("code provider follows its trajectory at TIME_SPEED", async () => {
		expect(clock.speed).toBe(10);
		const east = destination(P, 90, 1000);
		const gps = new CodeGpsProvider(polylineTrajectory([P, east], 36, false), 1000);
		const fixes: GpsFix[] = [];
		gps.onFix((fix) => fixes.push(fix));
		await gps.start();
		vi.advanceTimersByTime(1000); // 1 real second = 10 app seconds at 36 km/h = 100 m
		const last = fixes[fixes.length - 1];
		expect(haversine(P, last)).toBeCloseTo(100, -1);
		expect(last.heading).toBeCloseTo(90, 0);
		expect(last.speed).toBeCloseTo(10, 5);
		await gps.stop();
	});

	it("dots provider follows the routed path", async () => {
		const gps = new DotsGpsProvider(P, new StraightRoutingProvider(), "about:blank");
		vi.stubGlobal("open", () => null);
		const starting = gps.start();
		await vi.advanceTimersByTimeAsync(500); // no simulator tab answers the ping
		await starting;
		expect(gps.popupBlocked).toBe(true);
		gps.handle({ type: "speed", kmh: 36 });
		await gps.addTarget(destination(P, 0, 500));
		const before = haversine(P, gps.last!);
		vi.advanceTimersByTime(2000); // 20 app seconds at 10 m/s
		expect(haversine(P, gps.last!) - before).toBeCloseTo(200, -1);
		expect(gps.last!.heading).toBeCloseTo(0, 0);
		vi.advanceTimersByTime(5000); // the end of the path is reached
		expect(haversine(P, gps.last!)).toBeCloseTo(500, -1);
		expect(gps.last!.speed).toBe(0);
		await gps.stop();
		vi.unstubAllGlobals();
	});

	it("dots provider drives the navigation route on request", async () => {
		const gps = new DotsGpsProvider(P, new StraightRoutingProvider(), "about:blank");
		vi.stubGlobal("open", () => null);
		const starting = gps.start();
		await vi.advanceTimersByTimeAsync(500);
		await starting;
		gps.handle({ type: "speed", kmh: 36 });
		gps.handle({ type: "followRoute" }); // no route yet: nothing happens
		vi.advanceTimersByTime(1000);
		expect(haversine(P, gps.last!)).toBeLessThan(1);
		// Route: 100 m east, then north
		const corner = destination(P, 90, 100);
		gps.setNavRoute([P, corner, destination(corner, 0, 300)]);
		gps.handle({ type: "followRoute" });
		vi.advanceTimersByTime(2000); // 200 m: past the corner, 100 m north
		expect(haversine(destination(corner, 0, 100), gps.last!)).toBeLessThan(15);
		expect(gps.last!.heading).toBeCloseTo(0, 0);
		await gps.stop();
		vi.unstubAllGlobals();
	});

	it("OSRM provider parses routes and falls back to straight lines", async () => {
		const ok = new OsrmRoutingProvider("http://osrm", async () =>
			new Response(JSON.stringify({ routes: [{ distance: 120, duration: 15, geometry: { coordinates: [[2.35, 48.85], [2.351, 48.851]] } }] })),
		);
		const route = await ok.route([P, { lat: 48.851, lon: 2.351 }]);
		expect(route.distance).toBe(120);
		expect(route.points).toHaveLength(2);
		const broken = new OsrmRoutingProvider("http://osrm", async () => new Response("", { status: 500 }));
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		expect((await broken.route([P, { lat: 48.851, lon: 2.351 }])).points).toHaveLength(2);
	});

	it("OSRM provider asks the server of the travel mode", async () => {
		const asked: string[] = [];
		const router = new OsrmRoutingProvider({ car: "http://car", bike: "http://bike", bikeContraflow: "http://foot" }, async (url) => {
			asked.push(String(url).split("/route/")[0]);
			return new Response(JSON.stringify({ routes: [{ distance: 1600, duration: 1200, geometry: { coordinates: [[2.35, 48.85], [2.36, 48.86]] } }] }));
		});
		const to = { lat: 48.86, lon: 2.36 };
		expect((await router.route([P, to])).duration).toBe(1200);
		expect((await router.route([P, to], { mode: "bike" })).duration).toBe(1200);
		// against one-way streets: the foot server, at bike speed (16 km/h)
		expect((await router.route([P, to], { mode: "bike", contraflow: true })).duration).toBeCloseTo(360);
		// contraflow means nothing by car
		await router.route([P, to], { mode: "car", contraflow: true });
		expect(asked).toEqual(["http://car", "http://bike", "http://foot", "http://car"]);
		const straight = new StraightRoutingProvider();
		const car = await straight.route([P, to]);
		expect((await straight.route([P, to], { mode: "bike" })).duration).toBeGreaterThan(car.duration);
	});
});

describe("turn-by-turn guidance", () => {
	const legs = [
		{
			steps: [
				{ distance: 300, duration: 30, name: "Rue A", maneuver: { type: "depart" } },
				{
					distance: 100, duration: 20, name: "Rue B", maneuver: { type: "turn", modifier: "left" },
					intersections: [{ lanes: [{ indications: ["left"], valid: true }, { indications: ["straight"], valid: false }, { indications: ["straight", "right"], valid: false }] }],
				},
				{ distance: 200, duration: 20, name: "", maneuver: { type: "roundabout", modifier: "right", exit: 2 } },
				{ distance: 0, duration: 0, name: "", maneuver: { type: "arrive" } },
			],
		},
	];
	const steps = parseSteps(legs, 10);
	const route = { points: [], distance: 610, duration: 70, steps };

	it("places the maneuvers along the route", () => {
		expect(steps.map((s) => s.along)).toEqual([10, 310, 410, 610]);
		expect(steps[1].lanes).toHaveLength(3);
		expect(steps[0].lanes).toBeNull();
	});

	it("tells the next maneuver, its distance, street and lanes", () => {
		const g = guidance(route, 60)!;
		expect(g.instruction).toBe("Turn left");
		expect(g.street).toBe("onto Rue B");
		expect(g.distance).toBe("250 m");
		expect(g.lanes.map((l) => l.valid)).toEqual([true, false, false]);
		expect(g.laneHint).toBe("Use the left lane");
		expect(g.then?.instruction).toBe("At the roundabout, take the 2nd exit");
		const later = guidance(route, 500)!;
		expect(later.arrive).toBe(true);
		expect(later.distance).toBe("100 m");
		expect(guidance(route, 700)).toBeNull();
	});

	it("counts the time and distance left", () => {
		expect(remaining(route, 10, 0).seconds).toBeCloseTo(70);
		const r = remaining(route, 160, 0); // halfway through the first stretch
		expect(r.seconds).toBeCloseTo(55);
		expect(r.meters).toBe(450);
		expect(r.time).toBe("1 min");
		// a route timed again (bike on the foot profile) scales its steps
		expect(remaining({ ...route, duration: 35 }, 160, 0).seconds).toBeCloseTo(27.5);
	});

	it("formats distances, durations and lane hints", () => {
		expect(formatDistance(8)).toBe("Now");
		expect(formatDistance(43)).toBe("40 m");
		expect(formatDistance(1234)).toBe("1.2 km");
		expect(formatDuration(3900)).toBe("1 h 05");
		expect(laneHint([{ indications: [], valid: false }, { indications: [], valid: true }, { indications: [], valid: true }])).toBe("Use the 2 right lanes");
		expect(laneHint([{ indications: [], valid: true }, { indications: [], valid: true }])).toBe("");
	});
});

describe("destination search", () => {
	const answer = [
		{ lat: "48.8125", lon: "2.4220", name: "École Nationale Vétérinaire d'Alfort", display_name: "École..., Maisons-Alfort", address: { road: "Avenue du Général de Gaulle", postcode: "94700", city: "Maisons-Alfort" } },
		{ lat: "48.8070", lon: "2.4380", display_name: "12, Avenue du Général Leclerc, Maisons-Alfort", address: { house_number: "12", road: "Avenue du Général Leclerc", city: "Maisons-Alfort" } },
	];

	it("turns Nominatim results into places, near the position first", async () => {
		const urls: string[] = [];
		const geocoder = new Geocoder("http://geo", async (url) => {
			urls.push(String(url));
			return new Response(JSON.stringify(answer));
		}, "fr");
		const places = await geocoder.search("veterinaire", { lat: 48.8073, lon: 2.438 });
		expect(urls[0]).toContain("/search?q=veterinaire");
		expect(urls[0]).toContain("viewbox=");
		expect(urls[0]).toContain("bounded=1");
		expect(urls).toHaveLength(1);
		expect(places[0].label).toBe("12 Avenue du Général Leclerc");
		expect(places[0].distance).toBeLessThan(50);
		expect(places[1]).toMatchObject({ label: "École Nationale Vétérinaire d'Alfort", detail: "Avenue du Général de Gaulle, 94700 Maisons-Alfort" });
	});

	it("widens the search when nothing is found nearby", async () => {
		vi.useFakeTimers();
		const urls: string[] = [];
		const geocoder = new Geocoder("http://geo", async (url) => {
			urls.push(String(url));
			return new Response(urls.length < 4 ? "[]" : JSON.stringify(answer));
		});
		const search = geocoder.search("veterinaire", { lat: 48.8073, lon: 2.438 });
		await vi.advanceTimersByTimeAsync(4000);
		const places = await search;
		vi.useRealTimers();
		expect(urls).toHaveLength(4);
		for (const url of urls.slice(0, 3)) expect(url).toContain("bounded=1");
		expect(urls[3]).not.toContain("viewbox=");
		expect(places).toHaveLength(2);
	});

	it("keeps the nearest of many results, not the most important ones", async () => {
		// Nominatim ranks a box by importance: the close town hall comes last of 40
		const far = Array.from({ length: 39 }, (_, i) => ({ lat: String(48.79 + 0.02 + i * 0.001), lon: "2.43", display_name: `Mairie ${i}, Ailleurs` }));
		const close = { lat: "48.8013", lon: "2.4318", display_name: "Mairie de Maisons-Alfort, Maisons-Alfort" };
		const urls: string[] = [];
		const geocoder = new Geocoder("http://geo", async (url) => {
			urls.push(String(url));
			return new Response(JSON.stringify(urls.length === 1 ? [...far, close] : [close]));
		});
		vi.useFakeTimers();
		const search = geocoder.search("mairie", { lat: 48.7912, lon: 2.4352 });
		await vi.advanceTimersByTimeAsync(2000);
		const places = await search;
		vi.useRealTimers();
		expect(urls[0]).toContain("limit=40");
		expect(places).toHaveLength(8);
		expect(places[0].label).toBe("Mairie de Maisons-Alfort");
	});

	it("narrows a full box, so the nearest of many restaurants are found", async () => {
		// 40 restaurants in 3 km are any 40 of them: the boxes of 1 km and 330 m hold the closest
		const at = (lat: number, name: string) => ({ lat: String(lat), lon: "2.4352", name, display_name: `${name}, Ville`, category: "amenity", type: "restaurant" });
		const wide = Array.from({ length: 40 }, (_, i) => at(48.7912 + 0.012 + i * 0.0002, `Loin ${i}`));
		const middle = Array.from({ length: 40 }, (_, i) => at(48.7912 + 0.005 + i * 0.0001, `Moyen ${i}`));
		const near = [at(48.7915, "Tout près"), { ...at(48.7920, ""), name: undefined, display_name: "3, Rue X, Ville" }];
		const urls: string[] = [];
		const geocoder = new Geocoder("http://geo", async (url) => {
			urls.push(String(url));
			return new Response(JSON.stringify([wide, middle, near][urls.length - 1]));
		});
		vi.useFakeTimers();
		const search = geocoder.search("restaurant", { lat: 48.7912, lon: 2.4352 });
		await vi.advanceTimersByTimeAsync(3000);
		const places = await search;
		vi.useRealTimers();
		expect(urls).toHaveLength(3);
		expect(places.map((p) => p.label).slice(0, 3)).toEqual(["Tout près", "Restaurant", "Moyen 0"]);
	});

	it("ignores short queries and spaces requests by one second", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const geocoder = new Geocoder("http://geo", async () => {
			calls++;
			return new Response("[]");
		});
		expect(await geocoder.search("ab", null)).toEqual([]);
		await geocoder.search("abc", null);
		const second = geocoder.search("abcd", null);
		await vi.advanceTimersByTimeAsync(500);
		expect(calls).toBe(1);
		await vi.advanceTimersByTimeAsync(700);
		await second;
		expect(calls).toBe(2);
		vi.useRealTimers();
	});
});

describe("targeting", () => {
	const light = makeLight(1, ...([destination(P, 90, 200)].map((p) => [p.lat, p.lon]).flat() as [number, number]), 90);
	const opposite = makeLight(2, light.lat, light.lon, 270);
	const side = makeLight(3, ...([destination(P, 0, 100)].map((p) => [p.lat, p.lon]).flat() as [number, number]), 0);

	it("finds the light facing the car ahead", () => {
		const target = findTargetLight(P, 90, [light, opposite, side], { maxDistance: 500 });
		expect(target?.light.id).toBe(1);
		expect(findTargetLight(P, 0, [light, opposite, side], { maxDistance: 500 })?.light.id).toBe(3);
		expect(findTargetLight(P, 180, [light, opposite, side], { maxDistance: 500 })).toBeNull();
		expect(findTargetLight(P, null, [light], { maxDistance: 500 })).toBeNull();
	});

	it("on a motorway, takes only lights whose approach road is known", () => {
		// The light of the town ahead faces the heading, but its road is unknown
		expect(findTargetLight(P, 90, [light], { maxDistance: 500, knownApproachOnly: true })).toBeNull();
		const path = [destination(P, 90, 200), destination(P, 90, 100), P];
		const onOurRoad = { ...light, id: 9, approachPath: path };
		expect(findTargetLight(P, 90, [light, onOurRoad], { maxDistance: 500, knownApproachOnly: true })?.light.id).toBe(9);
	});

	it("prefers a light whose approach matches over an unknown one slightly closer", () => {
		const unknown = makeLight(4, ...([destination(P, 90, 180)].map((p) => [p.lat, p.lon]).flat() as [number, number]), -1);
		expect(findTargetLight(P, 90, [light, unknown], { maxDistance: 500 })?.light.id).toBe(1);
		expect(findTargetLight(P, 90, [unknown], { maxDistance: 500 })?.light.id).toBe(4);
	});

	describe("along a GPS route", () => {
		// The route goes north 200 m from P, then turns east
		const at = (north: number, east = 0) => destination(destination(P, 0, north), 90, east);
		const route = [at(0), at(200), at(200, 400)];
		const lightAt = (id: number, p: ReturnType<typeof at>, approach: number) => makeLight(id, p.lat, p.lon, approach);

		it("takes the light of the route, not the one straight ahead after the turn", () => {
			const straight = lightAt(1, at(300), 0); // ahead on the heading, the route turns before it
			const turn = lightAt(2, at(200, 150), 90); // on the route after the turn
			const target = findRouteTargetLight(route, 50, [straight, turn], 500);
			expect(target?.light.id).toBe(2);
			expect(target?.distance).toBeCloseTo(300, -1);
			// The heading alone would choose the straight light
			expect(findTargetLight(at(50), 0, [straight, turn], { maxDistance: 500 })?.light.id).toBe(1);
		});

		it("ignores lights of the cross street and of the opposite direction, and lights passed", () => {
			const cross = lightAt(1, at(100, 5), 270);
			const opposite = lightAt(2, at(100, -5), 180);
			const ours = lightAt(3, at(100, 5), 0);
			expect(findRouteTargetLight(route, 50, [cross, opposite], 500)).toBeNull();
			expect(findRouteTargetLight(route, 50, [cross, opposite, ours], 500)?.light.id).toBe(3);
			expect(findRouteTargetLight(route, 130, [ours], 500)).toBeNull();
			expect(findRouteTargetLight(route, 50, [ours], 30)).toBeNull();
		});
	});

	describe("approach road", () => {
		// A road going north to a light 300 m ahead of P, known over 200 m upstream
		const at = (north: number, east = 0) => destination(destination(P, 0, north), 90, east);
		const roadLight = (id: number, east: number) => ({ ...makeLight(id, at(300, east).lat, at(300, east).lon, 0), approachPath: [at(300, east), at(200, east), at(100, east)] });

		it("ignores a light of a parallel road", () => {
			// The A86 next to a parallel street 60 m away: same direction, never the same road
			const parallel = roadLight(1, 60);
			for (const north of [0, 150, 250, 290]) expect(findTargetLight(at(north), 0, [parallel], { maxDistance: 800 }), `at ${north} m`).toBeNull();
		});

		it("follows the road and measures along it", () => {
			const ours = roadLight(2, 0);
			expect(distanceAlongApproach(at(150, 8), 0, ours.approachPath)).toBeCloseTo(150, 0);
			expect(findTargetLight(at(150, 8), 5, [ours, roadLight(1, 60)], { maxDistance: 800 })?.light.id).toBe(2);
			// Acquired within 15 m of the road, kept within 30 m
			expect(findTargetLight(at(150, 22), 0, [ours], { maxDistance: 800 })).toBeNull();
			expect(findTargetLight(at(150, 22), 0, [ours], { maxDistance: 800, currentId: 2 })?.light.id).toBe(2);
			// Upstream of the known road: unknown
			expect(distanceAlongApproach(at(0), 0, ours.approachPath)).toBeNull();
			// Wrong way, or past the light
			expect(distanceAlongApproach(at(150), 180, ours.approachPath)).toBeNull();
			expect(distanceAlongApproach(at(320), 0, ours.approachPath)).toBeNull();
		});
	});

	it("detects the passage of a light once", () => {
		const detector = new PassDetector();
		const passed: number[] = [];
		for (let d = 0; d <= 320; d += 8) {
			const p = destination(P, 90, d);
			const target = findTargetLight(p, 90, [light], { maxDistance: 500 });
			const result = detector.update(p, 90, target);
			if (result) passed.push(result.id);
		}
		expect(passed).toEqual([1]);
	});
});

describe("client <-> python server", () => {
	let server: ChildProcess;
	let directory: string;
	let api: Api;

	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), "openlights-"));
		const root = resolve(".");
		server = spawn(join(root, ".venv/bin/python"), ["-B", "-m", "server.debug.testserver", "--db", join(directory, "db.sqlite")], {
			cwd: join(root, "src"),
			env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
		});
		const port = await new Promise<number>((ok, fail) => {
			let output = "";
			server.stdout!.on("data", (chunk) => {
				output += chunk;
				const match = /PORT (\d+)/.exec(output);
				if (match) ok(Number(match[1]));
			});
			server.stderr!.on("data", (chunk) => (output += chunk));
			server.on("exit", (code) => fail(new Error(`test server exited (${code}): ${output}`)));
			setTimeout(() => fail(new Error(`test server timeout: ${output}`)), 10_000);
		});
		api = new Api(`http://127.0.0.1:${port}`, ProtoCodec.fromSource(readFileSync("protocols/openlights.proto", "utf8")));
	}, 15_000);

	afterAll(() => {
		server?.kill();
		rmSync(directory, { recursive: true, force: true });
	});

	it("health", async () => {
		const health = await api.health();
		expect(health.lights).toBe(7);
		expect(api.online).toBe(true);
	});

	it("queries lights, sends a cycle, gets a prediction back", async () => {
		const result = await api.queryLights({ circle: { center: P, radiusM: 30 } });
		expect(result.lights).toHaveLength(4);
		expect(result.intersections).toHaveLength(1);
		for (const light of result.lights) expect(light.approachPath?.[0]).toEqual({ lat: light.lat, lon: light.lon });
		const id = result.lights[0].id;
		const t0 = Date.now() - 120_000;
		const events = [
			{ type: EventType.SG, at: 0 },
			{ type: EventType.SO, at: 25 },
			{ type: EventType.SR, at: 28 },
			{ type: EventType.SG, at: 60 },
		].map((e) => ({ lightId: id, dateMs: t0 + e.at * 1000, type: e.type, userId: USER }));
		expect(await api.postEvents(events)).toBe(4);

		const store = new LightStore();
		await store.merge(await api.queryLights({ circle: { center: P, radiusM: 30 } }), Date.now());
		const prediction = store.predict(id, t0 + 60_000 + 10_000);
		expect(prediction.state).toEqual({ color: "green", remainingMs: 15_000, nextColor: "orange" });
		expect((await api.userEvents(USER)).total).toBe(4);
	});

	it("reports refused requests as rejected", async () => {
		await expect(api.postEvents([{ lightId: 99_999, dateMs: 1, type: EventType.SG, userId: USER }])).rejects.toMatchObject({ rejected: true, status: 400 });
	});

	it("groups, phases and outages", async () => {
		const result = await api.queryLights({ circle: { center: P, radiusM: 30 } });
		const [a, b, c, d] = result.lights.map((l) => l.id);
		expect(await api.postGroup({ id: 0, lightIds: [a, b], userId: USER, dateMs: Date.now() })).toBeGreaterThan(0);
		expect(await api.postPhases({ intersectionId: result.intersections[0].id, phases: [[a, b], [c, d]], userId: USER, dateMs: Date.now() })).toBeGreaterThan(0);
		expect(await api.postOutage({ lightId: c, kind: 1, userId: USER, dateMs: Date.now(), resolved: false })).toBeGreaterThan(0);
		const after = await api.queryLights({ circle: { center: P, radiusM: 30 } });
		expect(after.groups).toHaveLength(1);
		expect(after.intersections[0].phaseOrder?.phases).toEqual([[a, b], [c, d]]);
		expect(after.lights.find((l) => l.id === c)!.outages).toHaveLength(1);
	});

	it("shows the speed limit of the road the driver is on", async () => {
		// Fixture: way 100 runs west-east through P (maxspeed 50), way 101 south-north (zone FR:30)
		const store = new SpeedRoadStore((box) => api.speedRoads(box));
		await store.ensure(P, 90, Date.now());
		expect(store.size).toBeGreaterThanOrEqual(2);
		const tracker = new SpeedLimitTracker();
		const at = (bearing: number) => ({ ...destination(P, bearing, 30), heading: bearing, speed: 10, accuracy: 5, time: Date.now() });
		expect(tracker.update(at(90), store.near(P))).toBe(50);
		tracker.reset();
		expect(tracker.update(at(0), store.near(P))).toBe(30);
	});

	it("fails cleanly when the server is unreachable", async () => {
		const offline = new Api("http://127.0.0.1:1", api.codec, 1000);
		await expect(offline.health()).rejects.toMatchObject({ rejected: false });
		expect(offline.online).toBe(false);
	});
});
