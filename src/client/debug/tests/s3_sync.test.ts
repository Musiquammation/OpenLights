// Section 3: on-device storage, light store, fetch algorithm, outbox.
import { describe, expect, it } from "vitest";
import { destination } from "@/client/app/geo";
import { EventType, type SyncGroup } from "@/client/app/model/types";
import { ApiError, type Api, type LightsResult } from "@/client/app/net/api";
import { openDatabase, clearSyncCache, deleteAllDeviceData } from "@/client/app/storage/db";
import { defaultSettings, loadSettings, sanitize, saveSettings, SETTINGS_KEY } from "@/client/app/storage/settings";
import { Fetcher, MIN_VIEW_ZOOM, planFetches, planViewFetch } from "@/client/app/sync/fetcher";
import { buildPartners, LightStore, mergeEvents } from "@/client/app/sync/lightStore";
import { Outbox } from "@/client/app/sync/outbox";
import { TripRecorder, listTrips } from "@/client/app/trips";
import { cycleEvents, makeLight, USER } from "./helpers";

const P = { lat: 48.85, lon: 2.35 };
const T0 = 1_700_000_000_000;

function result(lights = [makeLight(1, P.lat, P.lon, 90)]): LightsResult {
	return { lights, intersections: [{ id: 1, lat: P.lat, lon: P.lon, phaseOrder: null }], groups: [], serverTimeMs: T0 };
}

describe("settings", () => {
	it("are bounded by the .env maxima", () => {
		const s = sanitize({ ...defaultSettings(), intersectionRadius: 99_999, axisLookahead: -5, maxSpeedKmh: 2, minSpeedKmh: 10 });
		expect(s.intersectionRadius).toBe(400);
		expect(s.axisLookahead).toBe(100);
		expect(s.maxSpeedKmh).toBe(11);
	});

	it("frame the next light on a route by default, never, or always", () => {
		expect(defaultSettings().frameNextLight).toBe("route");
		expect(sanitize({ ...defaultSettings(), frameNextLight: "always" }).frameNextLight).toBe("always");
		expect(sanitize({ ...defaultSettings(), frameNextLight: "sometimes" as never }).frameNextLight).toBe("route");
	});

	it("persist in localStorage", () => {
		localStorage.removeItem(SETTINGS_KEY);
		expect(loadSettings().cacheServerData).toBe(true);
		saveSettings({ ...defaultSettings(), cacheServerData: false });
		expect(loadSettings().cacheServerData).toBe(false);
		localStorage.setItem(SETTINGS_KEY, "{broken");
		expect(loadSettings()).toEqual(defaultSettings());
	});
});

describe("light store", () => {
	it("merges server data and keeps local events", async () => {
		const store = new LightStore();
		await store.merge(result(), T0);
		store.addLocalEvent({ lightId: 1, dateMs: T0 + 5, type: EventType.SG, userId: USER });
		const fromServer = makeLight(1, P.lat, P.lon, 90);
		fromServer.events = [{ lightId: 1, dateMs: T0 + 1, type: EventType.SR, userId: USER }];
		await store.merge(result([fromServer]), T0 + 10);
		expect(store.lights.get(1)!.events.map((e) => e.type)).toEqual([EventType.SR, EventType.SG]);
	});

	it("uses the events of synchronized partners", async () => {
		const store = new LightStore();
		const a = makeLight(1, P.lat, P.lon, 90);
		const b = makeLight(2, P.lat, P.lon, 270);
		b.events = cycleEvents(2, T0, 30, 3, 40, 2);
		await store.merge({ ...result([a, b]), groups: [{ id: 7, lightIds: [1, 2], userId: USER, dateMs: T0 }] }, T0);
		expect(store.partners(1)).toEqual([2]);
		expect(store.predict(1, T0 + 2 * 73_000 + 1000).state?.color).toBe("green");
	});

	it("groups are transitive", () => {
		const groups: SyncGroup[] = [
			{ id: 1, lightIds: [1, 2], userId: USER, dateMs: 0 },
			{ id: 2, lightIds: [2, 3], userId: USER, dateMs: 0 },
		];
		expect([...buildPartners(groups).get(1)!].sort()).toEqual([1, 2, 3]);
	});

	it("deduplicates events", () => {
		const e = { lightId: 1, dateMs: 1, type: EventType.SG, userId: USER };
		expect(mergeEvents([e], [{ ...e }])).toHaveLength(1);
	});

	it("caches on the device and reloads offline", async () => {
		const db = await openDatabase("test-cache");
		await clearSyncCache(db);
		const online = new LightStore(db, true);
		await online.merge(result(), T0);
		const offline = new LightStore(db, true);
		expect(await offline.loadCache()).toBe(1);
		const disabled = new LightStore(await openDatabase("test-nocache"), false);
		await disabled.merge(result(), T0);
		expect(await new LightStore(await openDatabase("test-nocache")).loadCache()).toBe(0);
	});

	it("clear forgets the events kept on the device, so they do not come back", async () => {
		const db = await openDatabase("test-clear");
		const store = new LightStore(db, true);
		const stale = makeLight(1, P.lat, P.lon, 90);
		stale.events = [{ lightId: 1, dateMs: T0, type: EventType.SR, userId: USER }];
		await store.merge(result([stale]), T0);
		await store.clear();
		expect(store.lights.size).toBe(0);
		// The server no longer has the event: it must not reappear from memory or from the device
		await store.merge(result([makeLight(1, P.lat, P.lon, 90)]), T0 + 10);
		expect(store.lights.get(1)!.events).toEqual([]);
		expect(await new LightStore(db, true).loadCache()).toBe(1);
		expect((await db.get("lights", 1))!.events).toEqual([]);
	});
});

describe("fetch algorithm", () => {
	const settings = { intersectionRadius: 150, routeLookahead: 1500, axisLookahead: 800 };

	it("asks around the position when standing still", () => {
		const plans = planFetches({ position: P, heading: null, speed: 0, route: null, intersections: [], settings });
		expect(plans.map((p) => p.kind)).toEqual(["around"]);
		const wide = planFetches({ position: P, heading: null, speed: 0, route: null, intersections: [], settings, aroundRadius: 400 });
		expect((wide[0].query as { circle: { radiusM: number } }).circle.radiusM).toBe(400);
	});

	it("asks the visible map, snapped to a grid, unless zoomed out", () => {
		const bounds = { south: 48.8012, west: 2.4321, north: 48.8123, east: 2.4456 };
		const plan = planViewFetch(bounds, 15)!;
		expect(plan.kind).toBe("view");
		const box = (plan.query as { box: { southWest: { lat: number; lon: number }; northEast: { lat: number; lon: number } } }).box;
		expect(box.southWest.lat).toBeLessThanOrEqual(bounds.south);
		expect(box.northEast.lon).toBeGreaterThanOrEqual(bounds.east);
		// a small pan keeps the same key: no new request
		expect(planViewFetch({ ...bounds, south: bounds.south + 0.0005, north: bounds.north + 0.0005 }, 15)!.key).toBe(plan.key);
		expect(planViewFetch(bounds, MIN_VIEW_ZOOM - 1)).toBeNull();
	});

	it("asks straight ahead on the axis", () => {
		const plans = planFetches({ position: P, heading: 90, speed: 10, route: null, intersections: [], settings });
		expect(plans[0].kind).toBe("axis");
		const corridor = (plans[0].query as { corridor: { points: { lat: number; lon: number }[] } }).corridor;
		expect(corridor.points[1].lon).toBeGreaterThan(P.lon);
	});

	it("asks along the route when following one", () => {
		const route = [P, destination(P, 0, 3000)];
		const plans = planFetches({ position: P, heading: 0, speed: 10, route, intersections: [], settings });
		expect(plans[0].kind).toBe("route");
	});

	it("asks around an intersection in sight", () => {
		const near = { id: 4, ...destination(P, 90, 100), phaseOrder: null };
		const far = { id: 5, ...destination(P, 90, 900), phaseOrder: null };
		const plans = planFetches({ position: P, heading: 90, speed: 10, route: null, intersections: [near, far], settings });
		expect(plans.filter((p) => p.kind === "intersection").map((p) => p.key)).toEqual(["intersection:4"]);
	});

	it("does not fetch the same key twice within the TTL", async () => {
		const done: string[] = [];
		const fetcher = new Fetcher(async (plan) => void done.push(plan.key), 1000);
		const plans = planFetches({ position: P, heading: null, speed: 0, route: null, intersections: [], settings });
		await fetcher.run(plans, 0);
		await fetcher.run(plans, 500);
		await fetcher.run(plans, 1500);
		expect(done).toHaveLength(2);
	});
});

describe("outbox", () => {
	it("keeps events while offline, sends them later", async () => {
		const sent: number[] = [];
		let online = false;
		const api = {
			postEvents: async (events: unknown[]) => {
				if (!online) throw new ApiError("network error", 0, false);
				sent.push(events.length);
				return events.length;
			},
		} as unknown as Api;
		const outbox = new Outbox(api, null, () => T0);
		await outbox.addEvent({ lightId: 1, dateMs: T0, type: EventType.SG, userId: USER });
		await outbox.flush();
		expect(await outbox.count()).toBe(1);
		online = true;
		await outbox.flush();
		expect(sent).toEqual([1]);
		expect(await outbox.count()).toBe(0);
	});

	it("drops what the server rejects", async () => {
		const api = { postOutage: async () => Promise.reject(new ApiError("unknown light", 400, true)) } as unknown as Api;
		const outbox = new Outbox(api, null, () => T0);
		await outbox.addOutage({ lightId: 9, kind: 0, userId: USER, dateMs: T0, resolved: false });
		await outbox.flush();
		expect(await outbox.count()).toBe(0);
	});

	it("persists in IndexedDB and records my history", async () => {
		const db = await openDatabase("test-outbox");
		const outbox = new Outbox(null, db, () => T0);
		await outbox.addEvent({ lightId: 3, dateMs: T0, type: EventType.SR, userId: USER });
		expect(await db.count("outbox")).toBe(1);
		const history = await db.getAll("myEvents");
		expect(history[0]).toMatchObject({ lightId: 3, synced: false });
	});
});

describe("trips", () => {
	it("records positions and speeds", async () => {
		const db = await openDatabase("test-trips");
		const recorder = new TripRecorder(db);
		recorder.start(T0);
		for (let i = 0; i < 10; i++) {
			const p = destination(P, 0, i * 10);
			recorder.add({ ...p, speed: 10, heading: 0, accuracy: 3, time: T0 + i * 1000 });
		}
		const trip = await recorder.stop();
		expect(trip!.distanceM).toBeCloseTo(90, 0);
		expect(trip!.points).toHaveLength(10);
		expect((await listTrips(db))[0].id).toBe(trip!.id);
	});
});

describe("delete all device data", () => {
	it("empties the database and localStorage", async () => {
		const db = await openDatabase();
		await db.put("lights", makeLight(1, P.lat, P.lon, 90));
		await db.put("tiles", new Blob(["x"]), "1/0/0");
		await db.put("trips", { id: "t", startMs: T0, endMs: T0 + 1000, distanceM: 10, maxSpeed: 5, points: [] });
		localStorage.setItem("openlights-test", "1");

		await deleteAllDeviceData(db);

		expect(localStorage.length).toBe(0);
		const fresh = await openDatabase();
		expect(fresh).not.toBe(db);
		expect(await fresh.count("lights")).toBe(0);
		expect(await fresh.count("tiles")).toBe(0);
		expect(await fresh.count("trips")).toBe(0);
		fresh.close();
	});
});
