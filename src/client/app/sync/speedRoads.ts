// Roads with their speed limits, fetched from the server by grid cells (~1 km) around
// the driver and ahead of them, kept on the device so the limit shows offline. The admin
// places the lights on these same roads (the cells around the light).

import { destination, type LatLon } from "@/client/app/geo";
import type { SpeedRoad } from "@/client/app/model/speedLimit";
import type { Box } from "@/client/app/net/api";
import type { Database } from "@/client/app/storage/db";

/** Size of a cell (degrees): ~1.1 km × ~1.1 km in Île-de-France */
export const CELL_LAT = 0.01;
export const CELL_LON = 0.015;
/** Cells within this distance (meters) of the driver are loaded... */
const AROUND_M = 300;
/** ... and those this far ahead of them */
const AHEAD_M = 600;
/** A cell is fetched again after this long (ms) */
const REFRESH_MS = 7 * 24 * 3600_000;
/** An empty cell is fetched again after this long (ms): the server may have had no road yet (import) */
const EMPTY_REFRESH_MS = 10 * 60_000;
/** A failed cell is retried after this long (ms) */
const RETRY_MS = 30_000;
/** Each cell is asked with this margin (degrees, ~20 m): a road on its border is never missed */
const CELL_PAD = 0.0002;

export interface SpeedCell {
	key: string;
	fetchedAt: number;
	roads: SpeedRoad[];
}

interface IndexedRoad {
	road: SpeedRoad;
	south: number;
	west: number;
	north: number;
	east: number;
}

export function cellKey(p: LatLon): string {
	return `${Math.floor(p.lat / CELL_LAT)}:${Math.floor(p.lon / CELL_LON)}`;
}

export function cellBox(key: string): Box {
	const [i, j] = key.split(":").map(Number);
	return { southWest: { lat: i * CELL_LAT, lon: j * CELL_LON }, northEast: { lat: (i + 1) * CELL_LAT, lon: (j + 1) * CELL_LON } };
}

/** The cells within `radiusM` meters of p (a square around it). */
export function cellsWithin(p: LatLon, radiusM: number): string[] {
	const sw = destination(destination(p, 180, radiusM), 270, radiusM);
	const ne = destination(destination(p, 0, radiusM), 90, radiusM);
	const [i0, j0] = cellKey(sw).split(":").map(Number);
	const [i1, j1] = cellKey(ne).split(":").map(Number);
	const keys: string[] = [];
	for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) keys.push(`${i}:${j}`);
	return keys;
}

/** The cells the driver needs: around them, and ahead when the heading is known. */
export function cellsAround(p: LatLon, heading: number | null): string[] {
	const keys = new Set<string>([cellKey(p)]);
	for (const b of [0, 90, 180, 270]) keys.add(cellKey(destination(p, b, AROUND_M)));
	if (heading !== null) for (const d of [AHEAD_M / 2, AHEAD_M]) keys.add(cellKey(destination(p, heading, d)));
	return [...keys];
}

export class SpeedRoadStore {
	private roads = new Map<number, IndexedRoad>();
	/** the roads each cell brought: a road no cell has any more is forgotten */
	private cellRoads = new Map<string, Set<number>>();
	/** fetch date of each cell, and whether it had no road */
	private cells = new Map<string, { fetchedAt: number; empty: boolean }>();
	private failed = new Map<string, number>();
	/** cells being fetched: a second caller waits for the same answer */
	private pending = new Map<string, Promise<boolean>>();

	constructor(
		private readonly fetchCell: ((box: Box) => Promise<SpeedRoad[]>) | null,
		private readonly db: Database | null = null,
		public cacheEnabled = true,
	) {}

	get size(): number {
		return this.roads.size;
	}

	/** Loads the cells kept on the device. */
	async loadCache(): Promise<number> {
		if (!this.db) return 0;
		const cells = await this.db.getAll("speedCells");
		for (const cell of cells) {
			// Kept by a version without the road names: fetched again (the admin shows them)
			const old = cell.roads.some((road) => road.name === undefined);
			this.add(old ? { ...cell, fetchedAt: 0, roads: cell.roads.map((road) => ({ ...road, name: road.name ?? "" })) } : cell);
		}
		return cells.length;
	}

	/** Forgets every road (memory and device). */
	async clear(): Promise<void> {
		this.roads.clear();
		this.cellRoads.clear();
		this.cells.clear();
		this.failed.clear();
		if (this.db) await this.db.clear("speedCells");
	}

	private add(cell: SpeedCell): void {
		this.cells.set(cell.key, { fetchedAt: cell.fetchedAt, empty: cell.roads.length === 0 });
		const ids = new Set(cell.roads.map((road) => road.osmWayId));
		const before = this.cellRoads.get(cell.key);
		this.cellRoads.set(cell.key, ids);
		for (const id of before ?? []) {
			if (ids.has(id)) continue;
			if (![...this.cellRoads.values()].some((other) => other.has(id))) this.roads.delete(id); // gone from OpenStreetMap
		}
		// The server sends every road crossing the cell: the newest version of a road wins
		for (const road of cell.roads) {
			const lats = road.points.map((p) => p.lat);
			const lons = road.points.map((p) => p.lon);
			this.roads.set(road.osmWayId, { road, south: Math.min(...lats), west: Math.min(...lons), north: Math.max(...lats), east: Math.max(...lons) });
		}
	}

	/** Fetches the missing (or old) cells the driver needs; resolves when they are in. */
	async ensure(p: LatLon, heading: number | null, now: number): Promise<void> {
		await this.ensureCells(cellsAround(p, heading), now);
	}

	/**
	 * Fetches the missing (or old) cells within `radiusM` of p (the roads an admin places a
	 * light on). Resolves to the cells still missing: never fetched, and the server failed.
	 * `fetching` (optional) is told at once how many cells must be fetched (the "loading" step).
	 */
	async ensureArea(p: LatLon, radiusM: number, now: number, fetching?: (count: number) => void): Promise<string[]> {
		const keys = cellsWithin(p, radiusM);
		fetching?.(keys.filter((key) => !this.cells.has(key)).length);
		// An admin asks again at once: no wait for the retry delay of the driver
		for (const key of keys) this.failed.delete(key);
		await this.ensureCells(keys, now);
		return keys.filter((key) => !this.cells.has(key));
	}

	/** Whether every cell within `radiusM` of p is on the device. */
	hasArea(p: LatLon, radiusM: number): boolean {
		return cellsWithin(p, radiusM).every((key) => this.cells.has(key));
	}

	private async ensureCells(keys: string[], now: number): Promise<void> {
		if (!this.fetchCell) return;
		const waits = keys.map((key) => {
			const pending = this.pending.get(key);
			if (pending) return pending;
			if (now - (this.failed.get(key) ?? -Infinity) < RETRY_MS) return null;
			const cell = this.cells.get(key);
			const due = cell === undefined || now - cell.fetchedAt > (cell.empty ? EMPTY_REFRESH_MS : REFRESH_MS);
			return due ? this.load(key, now) : null;
		});
		await Promise.all(waits);
	}

	private load(key: string, now: number): Promise<boolean> {
		const promise = this.fetchAndStore(key, now).finally(() => this.pending.delete(key));
		this.pending.set(key, promise);
		return promise;
	}

	private async fetchAndStore(key: string, now: number): Promise<boolean> {
		try {
			const { southWest: sw, northEast: ne } = cellBox(key);
			const box = { southWest: { lat: sw.lat - CELL_PAD, lon: sw.lon - CELL_PAD }, northEast: { lat: ne.lat + CELL_PAD, lon: ne.lon + CELL_PAD } };
			const roads = await this.fetchCell!(box);
			const cell = { key, fetchedAt: now, roads };
			this.add(cell);
			this.failed.delete(key);
			if (this.db && this.cacheEnabled) await this.db.put("speedCells", cell).catch(() => undefined);
			return true;
		} catch {
			this.failed.set(key, now); // offline: the cached roads (if any) stay
			return false;
		}
	}

	/** The roads whose bounding box comes within `margin` meters of p. */
	*near(p: LatLon, margin = 50): Iterable<SpeedRoad> {
		const dlat = margin / 111_320;
		const dlon = dlat / Math.max(0.01, Math.cos((p.lat * Math.PI) / 180));
		for (const r of this.roads.values()) {
			if (r.south - dlat <= p.lat && p.lat <= r.north + dlat && r.west - dlon <= p.lon && p.lon <= r.east + dlon) yield r.road;
		}
	}
}
