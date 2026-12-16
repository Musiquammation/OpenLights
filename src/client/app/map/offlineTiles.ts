// Offline vector map: MapLibre reads the style, the vector tiles, the fonts and the icons
// through the "olmap://" protocol, which serves them from IndexedDB when they are there.
//
//   "v/z/x/y"      : a vector tile, stored only by an offline download
//   "asset:<url>"  : style, tile index, fonts, icons: stored each time they are fetched
//                    (small), so that a downloaded area also shows its labels offline
//
// The style and the tile index are fetched from the network first (the tile URLs of
// OpenFreeMap change with every planet update), the tiles from the database first.

import * as maplibregl from "maplibre-gl";
// The bundler moves MapLibre away from its worker: the worker file is served on its own
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import type { LatLon } from "@/client/app/geo";
import type { Database } from "@/client/app/storage/db";

/** Vector tiles exist up to this zoom; MapLibre draws the deeper zooms from them. */
export const VECTOR_MAX_ZOOM = 14;
/** Deepest zoom allowed on the map (MapLibre zoom, 512 px tiles) */
export const MAX_ZOOM = 20;

const PROTOCOL = "olmap";
const ASSET = "asset:";
const TILE = "v/";

export function tileKey(z: number, x: number, y: number): string {
	return `${TILE}${z}/${x}/${y}`;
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
	for (let z = minZoom; z <= Math.min(maxZoom, VECTOR_MAX_ZOOM); z++) {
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

// ------------------------------------------------------------ protocol

let database: Database | null = null;
/** Tile URL template of the vector source, known once its index (TileJSON) is read */
let tileTemplate: string | null = null;

/**
 * "olmap://host/path": an https resource read through the protocol. MapLibre rewrites
 * sprite URLs (it adds "@2x.json"...), so the wrapped URL must be a plain URL itself.
 */
function wrap(url: string): string {
	return url.replace(/^https?:\/\//, `${PROTOCOL}://`);
}

function unwrap(url: string): string {
	return `https://${url.slice(PROTOCOL.length + 3)}`;
}

async function stored(key: string): Promise<Blob | undefined> {
	try {
		return (await database?.get("tiles", key)) ?? undefined;
	} catch {
		return undefined;
	}
}

/** Network first, stored copy when offline; the answer is stored. */
async function fetchAsset(url: string, signal: AbortSignal): Promise<Blob> {
	try {
		const response = await fetch(url, { signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const blob = await response.blob();
		database?.put("tiles", blob, ASSET + url).catch(() => undefined);
		return blob;
	} catch (error) {
		const blob = await stored(ASSET + url);
		if (blob) return blob;
		throw error;
	}
}

/** Stored tile first, network otherwise (not stored: only a download stores tiles). */
async function fetchTile(z: number, x: number, y: number, signal: AbortSignal): Promise<ArrayBuffer | null> {
	const blob = await stored(tileKey(z, x, y));
	if (blob) return blob.arrayBuffer();
	if (!tileTemplate) throw new Error("tile index not loaded");
	const response = await fetch(tileUrl(tileTemplate, z, x, y), { signal });
	// No tile here (sea, outside the planet extract): an empty tile
	if (response.status === 204 || response.status === 404) return null;
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.arrayBuffer();
}

type Json = Record<string, unknown>;

/** Reads the style and points every resource of it to the protocol. */
async function loadStyle(url: string, signal: AbortSignal): Promise<Json> {
	const style = JSON.parse(await (await fetchAsset(url, signal)).text()) as Json;
	const sources = (style.sources ?? {}) as Record<string, Json>;
	for (const source of Object.values(sources)) {
		if (source.type === "vector" && typeof source.url === "string") {
			const index = JSON.parse(await (await fetchAsset(source.url, signal)).text()) as Json;
			const tiles = index.tiles as string[];
			tileTemplate = tiles[0];
			delete source.url;
			source.tiles = [`${PROTOCOL}://ol-tile/{z}/{x}/{y}`];
			source.minzoom = (index.minzoom as number | undefined) ?? 0;
			source.maxzoom = (index.maxzoom as number | undefined) ?? VECTOR_MAX_ZOOM;
			if (index.attribution) source.attribution = index.attribution;
		} else if (Array.isArray(source.tiles)) {
			source.tiles = (source.tiles as string[]).map(wrap);
		}
	}
	if (typeof style.glyphs === "string") style.glyphs = wrap(style.glyphs);
	if (typeof style.sprite === "string") style.sprite = wrap(style.sprite);
	return style;
}

let registered = false;

/** Registers the protocol (once). `db`: where the offline map lives (null: network only). */
export function registerMapProtocol(db: Database | null): void {
	database = db;
	if (registered) return;
	registered = true;
	maplibregl.setWorkerUrl(workerUrl);
	maplibregl.addProtocol(PROTOCOL, async (params, abort) => {
		const tile = /^olmap:\/\/ol-tile\/(\d+)\/(\d+)\/(\d+)$/.exec(params.url);
		if (tile) return { data: await fetchTile(Number(tile[1]), Number(tile[2]), Number(tile[3]), abort.signal) };
		const style = /^olmap:\/\/ol-style\/(.*)$/.exec(params.url);
		if (style) return { data: await loadStyle(`https://${style[1]}`, abort.signal) };
		const url = unwrap(params.url);
		const blob = await fetchAsset(url, abort.signal);
		if (params.type === "json") return { data: JSON.parse(await blob.text()) };
		return { data: await blob.arrayBuffer() };
	});
}

/** The style URL to give MapLibre: the style is read (and rewritten) through the protocol. */
export function styleUrl(url: string): string {
	return `${PROTOCOL}://ol-style/${url.replace(/^https?:\/\//, "")}`;
}

// ------------------------------------------------------------ offline download

export interface DownloadProgress {
	done: number;
	total: number;
	failed: number;
}

/** Fonts of the labels, stored with a download so that the labels show offline */
const GLYPH_RANGES = ["0-255", "256-511", "8192-8447"];

/**
 * Downloads the vector tiles of an area (already stored tiles are skipped),
 * and the fonts of the style.
 */
export async function downloadTiles(
	db: Database,
	style: maplibregl.StyleSpecification | undefined,
	tiles: Array<{ z: number; x: number; y: number }>,
	onProgress: (progress: DownloadProgress) => void,
	signal?: AbortSignal,
	concurrency = 4,
): Promise<DownloadProgress> {
	const progress: DownloadProgress = { done: 0, total: tiles.length, failed: 0 };
	if (!tileTemplate) {
		progress.failed = progress.done = tiles.length;
		onProgress({ ...progress });
		return progress;
	}
	const template = tileTemplate;
	// Fonts: small, fetched once (fetchAsset stores them)
	if (style && typeof style.glyphs === "string") {
		const fonts = new Set<string>();
		for (const layer of style.layers) {
			const font = (layer.layout as { "text-font"?: unknown } | undefined)?.["text-font"];
			if (Array.isArray(font) && font.every((f) => typeof f === "string")) fonts.add(font.join(","));
		}
		const glyphs = unwrap(style.glyphs);
		await Promise.all(
			[...fonts].flatMap((font) =>
				GLYPH_RANGES.map((range) => fetchAsset(glyphs.replace("{fontstack}", encodeURIComponent(font)).replace("{range}", range), signal ?? new AbortController().signal).catch(() => undefined)),
			),
		);
	}
	let index = 0;
	const worker = async () => {
		while (index < tiles.length && !signal?.aborted) {
			const { z, x, y } = tiles[index++];
			const key = tileKey(z, x, y);
			try {
				if (!(await db.getKey("tiles", key))) {
					const response = await fetch(tileUrl(template, z, x, y), { signal });
					if (response.status !== 204 && response.status !== 404) {
						if (!response.ok) throw new Error(`HTTP ${response.status}`);
						await db.put("tiles", await response.blob(), key);
					}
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

/** Number of stored vector tiles */
export async function countTiles(db: Database): Promise<number> {
	return db.count("tiles", IDBKeyRange.bound(TILE, `${TILE}￿`));
}

export async function clearTiles(db: Database): Promise<void> {
	await db.clear("tiles");
}

/** Removes the raster tiles of the former map (keys "z/x/y"): MapLibre cannot use them. */
export async function purgeRasterTiles(db: Database): Promise<void> {
	const keys = await db.getAllKeys("tiles", IDBKeyRange.bound("0", "9￿"));
	if (!keys.length) return;
	const tx = db.transaction("tiles", "readwrite");
	await Promise.all([...keys.map((key) => tx.store.delete(key)), tx.done]);
}
