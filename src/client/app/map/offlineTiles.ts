// Offline map tiles: a Leaflet layer that reads downloaded tiles from IndexedDB
// and loads the missing ones on the fly from the network.

import L from "leaflet";
import type { LatLon } from "@/client/app/geo";
import type { Database } from "@/client/app/storage/db";

/** Deepest zoom allowed on the map (tiles are upscaled above their native zoom). */
export const MAX_ZOOM = 21;

export function tileKey(z: number, x: number, y: number): string {
	return `${z}/${x}/${y}`;
}

export function lonToTileX(lon: number, z: number): number {
	return Math.floor(((lon + 180) / 360) * 2 ** z);
}

export function latToTileY(lat: number, z: number): number {
	const r = (lat * Math.PI) / 180;
	return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}

/** Tiles covering a square of `radiusKm` around `center` for every zoom in [minZoom, maxZoom]. */
export function tilesAround(center: LatLon, radiusKm: number, minZoom: number, maxZoom: number): Array<{ z: number; x: number; y: number }> {
	const dLat = radiusKm / 111;
	const dLon = radiusKm / (111 * Math.cos((center.lat * Math.PI) / 180));
	const tiles = [];
	for (let z = minZoom; z <= maxZoom; z++) {
		const x0 = lonToTileX(center.lon - dLon, z);
		const x1 = lonToTileX(center.lon + dLon, z);
		const y0 = latToTileY(center.lat + dLat, z);
		const y1 = latToTileY(center.lat - dLat, z);
		for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) tiles.push({ z, x, y });
	}
	return tiles;
}

export function tileUrl(template: string, z: number, x: number, y: number): string {
	return template.replace("{s}", "a").replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
}

export interface DownloadProgress {
	done: number;
	total: number;
	failed: number;
}

/** Downloads the tiles of an area (already stored tiles are skipped). */
export async function downloadTiles(
	db: Database,
	template: string,
	tiles: Array<{ z: number; x: number; y: number }>,
	onProgress: (progress: DownloadProgress) => void,
	signal?: AbortSignal,
	concurrency = 2,
): Promise<DownloadProgress> {
	const progress: DownloadProgress = { done: 0, total: tiles.length, failed: 0 };
	let index = 0;
	const worker = async () => {
		while (index < tiles.length && !signal?.aborted) {
			const { z, x, y } = tiles[index++];
			const key = tileKey(z, x, y);
			try {
				if (!(await db.getKey("tiles", key))) {
					const response = await fetch(tileUrl(template, z, x, y), { signal });
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					await db.put("tiles", await response.blob(), key);
				}
			} catch {
				progress.failed++;
			}
			progress.done++;
			onProgress({ ...progress });
		}
	};
	await Promise.all(Array.from({ length: concurrency }, worker));
	return progress;
}

export async function countTiles(db: Database): Promise<number> {
	return db.count("tiles");
}

export async function clearTiles(db: Database): Promise<void> {
	await db.clear("tiles");
}

/** Leaflet layer: stored tile when available, network otherwise. */
export function createOfflineTileLayer(db: Database | null, template: string, attribution: string): L.TileLayer {
	const Layer = L.TileLayer.extend({
		createTile(this: L.TileLayer, coords: L.Coords, done: L.DoneCallback) {
			const img = document.createElement("img");
			img.alt = "";
			img.setAttribute("role", "presentation");
			img.onload = () => done(undefined, img);
			img.onerror = () => done(new Error("tile error"), img);
			const network = () => {
				img.src = tileUrl(template, coords.z, coords.x, coords.y);
			};
			if (!db) {
				network();
				return img;
			}
			db.get("tiles", tileKey(coords.z, coords.x, coords.y))
				.then((blob) => {
					if (blob) {
						const url = URL.createObjectURL(blob);
						img.onload = () => {
							URL.revokeObjectURL(url);
							done(undefined, img);
						};
						img.src = url;
					} else {
						network();
					}
				})
				.catch(network);
			return img;
		},
	});
	return new (Layer as unknown as new (url: string, options: L.TileLayerOptions) => L.TileLayer)(template, {
		attribution,
		// OSM tiles exist up to 19; above, Leaflet scales the zoom 19 tiles
		maxNativeZoom: 19,
		maxZoom: MAX_ZOOM,
	});
}
