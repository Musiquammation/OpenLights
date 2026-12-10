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
}

const MIN_INTERVAL_MS = 1100;

export class Geocoder {
	private lastRequest = 0;

	constructor(private readonly baseUrl: string, private readonly fetcher: typeof fetch = (...a) => fetch(...a), private readonly language = typeof navigator !== "undefined" ? navigator.language : "en") {}

	async search(query: string, near: LatLon | null, signal?: AbortSignal, limit = 6): Promise<Place[]> {
		const q = query.trim();
		if (q.length < 3) return [];
		const wait = this.lastRequest + MIN_INTERVAL_MS - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		if (signal?.aborted) return [];
		this.lastRequest = Date.now();

		const params = new URLSearchParams({ q, format: "jsonv2", addressdetails: "1", limit: String(limit), "accept-language": this.language });
		if (near) {
			// Prefer (without restricting to) results around the position: ~20 km box
			const d = 0.2;
			params.set("viewbox", `${near.lon - d},${near.lat + d},${near.lon + d},${near.lat - d}`);
		}
		const response = await this.fetcher(`${this.baseUrl}/search?${params}`, { signal, headers: { Accept: "application/json" } });
		if (!response.ok) throw new Error(`search failed: HTTP ${response.status}`);
		const results = (await response.json()) as NominatimResult[];
		return results.map((r) => toPlace(r, near));
	}
}

export function toPlace(r: NominatimResult, near: LatLon | null): Place {
	const lat = Number(r.lat);
	const lon = Number(r.lon);
	const a = r.address ?? {};
	const street = [a.house_number, a.road].filter(Boolean).join(" ");
	const label = r.name || street || r.display_name.split(",")[0];
	const city = a.city || a.town || a.village || a.municipality || a.suburb || "";
	const detail = [label === street ? "" : street, [a.postcode, city].filter(Boolean).join(" ")].filter(Boolean).join(", ")
		|| r.display_name.split(",").slice(1, 3).join(",").trim();
	return { label, detail, lat, lon, distance: near ? haversine(near, { lat, lon }) : null };
}
