// Roads with their speed limits, fetched from the server by grid cells (~1 km) around
// the driver and ahead of them, kept on the device so the limit shows offline.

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

/** The cells the driver needs: around them, and ahead when the heading is known. */
export function cellsAround(p: LatLon, heading: number | null): string[] {
	const keys = new Set<string>([cellKey(p)]);
	for (const b of [0, 90, 180, 270]) keys.add(cellKey(destination(p, b, AROUND_M)));
	if (heading !== null) for (const d of [AHEAD_M / 2, AHEAD_M]) keys.add(cellKey(destination(p, heading, d)));
	return [...keys];
}

export class SpeedRoadStore {
	private roads = new Map<number, IndexedRoad>();
	/** fetch date of each cell, and whether it had no road */
	private cells = new Map<string, { fetchedAt: number; empty: boolean }>();
	private failed = new Map<string, number>();
	private pending = new Set<string>();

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
		for (const cell of cells) this.add(cell);
		return cells.length;
	}

	/** Forgets every road (memory and device). */
	async clear(): Promise<void> {
		this.roads.clear();
		this.cells.clear();
		this.failed.clear();
		if (this.db) await this.db.clear("speedCells");
	}

	private add(cell: SpeedCell): void {
		this.cells.set(cell.key, { fetchedAt: cell.fetchedAt, empty: cell.roads.length === 0 });
		for (const road of cell.roads) {
			const lats = road.points.map((p) => p.lat);
			const lons = road.points.map((p) => p.lon);
			this.roads.set(road.osmWayId, { road, south: Math.min(...lats), west: Math.min(...lons), north: Math.max(...lats), east: Math.max(...lons) });
		}
	}

	/** Fetches the missing (or old) cells the driver needs; resolves when they are in. */
	async ensure(p: LatLon, heading: number | null, now: number): Promise<void> {
		if (!this.fetchCell) return;
		const keys = cellsAround(p, heading).filter((key) => {
			if (this.pending.has(key)) return false;
			if (now - (this.failed.get(key) ?? -Infinity) < RETRY_MS) return false;
			const cell = this.cells.get(key);
			return cell === undefined || now - cell.fetchedAt > (cell.empty ? EMPTY_REFRESH_MS : REFRESH_MS);
		});
		await Promise.all(keys.map((key) => this.load(key, now)));
	}

	private async load(key: string, now: number): Promise<void> {
		this.pending.add(key);
		try {
			const { southWest: sw, northEast: ne } = cellBox(key);
			const box = { southWest: { lat: sw.lat - CELL_PAD, lon: sw.lon - CELL_PAD }, northEast: { lat: ne.lat + CELL_PAD, lon: ne.lon + CELL_PAD } };
			const roads = await this.fetchCell!(box);
			const cell = { key, fetchedAt: now, roads };
			this.add(cell);
			this.failed.delete(key);
			if (this.db && this.cacheEnabled) await this.db.put("speedCells", cell);
		} catch {
			this.failed.set(key, now); // offline: the cached roads (if any) stay
		} finally {
			this.pending.delete(key);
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
