// Typed access to window.OPTIONS (client/options.js, generated from the .env file).

export interface Options {
	PORT: number;
	TIME_SPEED: number;
	MAX_INTERSECTION_RADIUS: number;
	MAX_ROUTE_LOOKAHEAD: number;
	MAX_AXIS_LOOKAHEAD: number;
	SERVER_URL: string;
	CLIENT_PORT: number;
	GPS_PROVIDER: "real" | "dots" | "code";
	ROUTING_PROVIDER: "osrm" | "straight";
	GPS_DOTS_STARTPOS: string;
	/** MapLibre style of the app map (vector tiles) */
	MAP_STYLE_URL: string;
	/** Raster tiles of the GPS simulator page (dots.html) */
	TILE_URL: string;
	TILE_ATTRIBUTION: string;
	MAX_TILE_DOWNLOAD: number;
	/** OSRM server of each travel mode (car, bike, bike riding against one-way streets) */
	ROUTING_URL: string;
	ROUTING_BIKE_URL: string;
	ROUTING_BIKE_CONTRAFLOW_URL: string;
	GEOCODING_URL: string;
	DEFAULT_INTERSECTION_RADIUS: number;
	DEFAULT_ROUTE_LOOKAHEAD: number;
	DEFAULT_AXIS_LOOKAHEAD: number;
	DEBUG: boolean;
}

declare global {
	interface Window {
		OPTIONS?: Partial<Options>;
	}
}

export const DEFAULT_OPTIONS: Options = {
	PORT: 8020,
	TIME_SPEED: 1,
	MAX_INTERSECTION_RADIUS: 400,
	MAX_ROUTE_LOOKAHEAD: 3000,
	MAX_AXIS_LOOKAHEAD: 1500,
	SERVER_URL: "http://localhost:8020",
	CLIENT_PORT: 5173,
	GPS_PROVIDER: "real",
	ROUTING_PROVIDER: "osrm",
	GPS_DOTS_STARTPOS: "48.8073,2.4380",
	MAP_STYLE_URL: "https://tiles.openfreemap.org/styles/liberty",
	TILE_URL: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
	TILE_ATTRIBUTION: "© OpenStreetMap contributors",
	MAX_TILE_DOWNLOAD: 1500,
	ROUTING_URL: "https://router.project-osrm.org",
	ROUTING_BIKE_URL: "https://routing.openstreetmap.de/routed-bike",
	ROUTING_BIKE_CONTRAFLOW_URL: "https://routing.openstreetmap.de/routed-foot",
	GEOCODING_URL: "https://nominatim.openstreetmap.org",
	DEFAULT_INTERSECTION_RADIUS: 150,
	DEFAULT_ROUTE_LOOKAHEAD: 1500,
	DEFAULT_AXIS_LOOKAHEAD: 800,
	DEBUG: false,
};

export const options: Options = {
	...DEFAULT_OPTIONS,
	...(typeof window !== "undefined" ? window.OPTIONS ?? {} : {}),
};

/** Parses "lat,lon". */
export function parseLatLon(value: string): { lat: number; lon: number } {
	const [lat, lon] = value.split(",").map((part) => Number(part.trim()));
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
		throw new Error(`invalid "lat,lon" value: ${value}`);
	}
	return { lat, lon };
}
