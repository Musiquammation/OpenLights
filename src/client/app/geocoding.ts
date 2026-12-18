// Address search for the destination (Nominatim API by default, GEOCODING_URL).
// Nominatim allows at most one request per second: requests are spaced.

import { haversine, type LatLon } from "@/client/app/geo";

export interface Place {
	/** main line: street, place or POI name */
	label: string;
	/** second line: city, postcode... */
	detail: string;
	lat: number;
	lon: number;
	/** meters from the search position, when known */
	distance: number | null;
}

interface NominatimResult {
	lat: string;
	lon: string;
	name?: string;
	display_name: string;
	address?: Record<string, string>;
	place_id?: number;
	/** OSM key and value: amenity / restaurant, shop / bakery... */
	category?: string;
	type?: string;
}

const MIN_INTERVAL_MS = 1100;
/**
 * Search boxes around the position (half-size), widest last; then anywhere. Nominatim ranks the
 * results of a box by importance, not distance: in a wide box the close places are often left
 * out, so the search starts small.
 */
const SEARCH_RADII_KM = [3, 15, 60];
/**
 * A box that returns BOX_RESULTS places holds more ("restaurant" in a town): those returned are
 * any of them, not the nearest. The search then also asks smaller boxes, down to ~330 m.
 */
const MIN_RADIUS_KM = 0.3;
const SHRINK = 3;
/** Results asked in a box (Nominatim's maximum): the nearest ones are kept. */
const BOX_RESULTS = 40;

export class Geocoder {
	private lastRequest = 0;

	constructor(private readonly baseUrl: string, private readonly fetcher: typeof fetch = (...a) => fetch(...a), private readonly language = typeof navigator !== "undefined" ? navigator.language : "en") {}

	/**
	 * Searches around `near` (the center of the map) first: inside a ~3 km box, then ~15 km,
	 * then ~60 km, then anywhere if nothing was found closer. Nearby results come nearest first.
	 * A full box is narrowed (1 km, then ~330 m) so that the nearest places are not left out.
	 */
	async search(query: string, near: LatLon | null, signal?: AbortSignal, limit = 8): Promise<Place[]> {
		const q = query.trim();
		if (q.length < 3) return [];
		const radiiKm = near ? [...SEARCH_RADII_KM, null] : [null];
		for (const radiusKm of radiiKm) {
			let results = await this.request(q, near, radiusKm, radiusKm === null ? limit : BOX_RESULTS, signal);
			if (signal?.aborted) return [];
			if (results.length === 0) continue;
			if (radiusKm !== null) {
				// Full box: the nearest places may be missing, ask a smaller box
				const found = new Map(results.map((r) => [key(r), r]));
				let r = radiusKm;
				while (results.length >= BOX_RESULTS && r / SHRINK >= MIN_RADIUS_KM) {
					r /= SHRINK;
					results = await this.request(q, near, r, BOX_RESULTS, signal);
					if (signal?.aborted) return [];
					for (const result of results) found.set(key(result), result);
				}
				results = [...found.values()];
			}
			const places = results.map((r) => toPlace(r, near));
			if (radiusKm !== null) places.sort((a, b) => a.distance! - b.distance!);
			return places.slice(0, limit);
		}
		return [];
	}

	private async request(q: string, near: LatLon | null, radiusKm: number | null, limit: number, signal?: AbortSignal): Promise<NominatimResult[]> {
		const wait = this.lastRequest + MIN_INTERVAL_MS - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		if (signal?.aborted) return [];
		this.lastRequest = Date.now();

		const params = new URLSearchParams({ q, format: "jsonv2", addressdetails: "1", limit: String(limit), "accept-language": this.language });
		if (near && radiusKm !== null) {
			// Only results inside a box around the position
			const dLat = radiusKm / 111;
			const dLon = dLat / Math.max(0.1, Math.cos((near.lat * Math.PI) / 180));
			params.set("viewbox", `${near.lon - dLon},${near.lat + dLat},${near.lon + dLon},${near.lat - dLat}`);
			params.set("bounded", "1");
		}
		const response = await this.fetcher(`${this.baseUrl}/search?${params}`, { signal, headers: { Accept: "application/json" } });
		if (!response.ok) throw new Error(`search failed: HTTP ${response.status}`);
		return (await response.json()) as NominatimResult[];
	}
}

/** Nominatim categories of points of interest (not streets, towns or areas) */
const POI_CATEGORIES = new Set(["amenity", "shop", "tourism", "leisure", "healthcare", "craft", "office"]);

function key(r: NominatimResult): string {
	return r.place_id !== undefined ? String(r.place_id) : `${r.lat},${r.lon},${r.display_name}`;
}

export function toPlace(r: NominatimResult, near: LatLon | null): Place {
	const lat = Number(r.lat);
	const lon = Number(r.lon);
	const a = r.address ?? {};
	const street = [a.house_number, a.road].filter(Boolean).join(" ");
	// A shop or amenity without a name: its kind ("Bakery"), not its street
	const kind = r.type && r.category && POI_CATEGORIES.has(r.category) ? r.type.charAt(0).toUpperCase() + r.type.slice(1).replace(/_/g, " ") : "";
	const label = r.name || kind || street || r.display_name.split(",")[0];
	const city = a.city || a.town || a.village || a.municipality || a.suburb || "";
	const detail = [label === street ? "" : street, [a.postcode, city].filter(Boolean).join(" ")].filter(Boolean).join(", ")
		|| r.display_name.split(",").slice(1, 3).join(",").trim();
	return { label, detail, lat, lon, distance: near ? haversine(near, { lat, lon }) : null };
}
