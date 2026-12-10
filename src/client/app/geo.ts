// Geodesy helpers (meters, degrees). Accurate enough at city scale.

export interface LatLon {
	lat: number;
	lon: number;
}

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function haversine(a: LatLon, b: LatLon): number {
	const dp = rad(b.lat - a.lat);
	const dl = rad(b.lon - a.lon);
	const h = Math.sin(dp / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dl / 2) ** 2;
	return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a to b, degrees in [0, 360). */
export function bearing(a: LatLon, b: LatLon): number {
	const p1 = rad(a.lat);
	const p2 = rad(b.lat);
	const dl = rad(b.lon - a.lon);
	const y = Math.sin(dl) * Math.cos(p2);
	const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
	return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** Smallest absolute difference between two bearings, in [0, 180]. */
export function angleDiff(a: number, b: number): number {
	const d = Math.abs(a - b) % 360;
	return d > 180 ? 360 - d : d;
}

/** Point reached from `from` after `distance` meters on `bearingDeg`. */
export function destination(from: LatLon, bearingDeg: number, distance: number): LatLon {
	const d = distance / R;
	const b = rad(bearingDeg);
	const p1 = rad(from.lat);
	const l1 = rad(from.lon);
	const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
	const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
	return { lat: deg(p2), lon: ((deg(l2) + 540) % 360) - 180 };
}

/** Linear interpolation between two points (fine for short segments). */
export function lerp(a: LatLon, b: LatLon, t: number): LatLon {
	return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
}

/** Local planar coordinates (x east, y north) in meters around `origin`. */
export function toLocal(origin: LatLon, p: LatLon): { x: number; y: number } {
	return {
		x: rad(p.lon - origin.lon) * R * Math.cos(rad(origin.lat)),
		y: rad(p.lat - origin.lat) * R,
	};
}

export function polylineLength(points: LatLon[]): number {
	let total = 0;
	for (let i = 1; i < points.length; i++) total += haversine(points[i - 1], points[i]);
	return total;
}

export interface Projection {
	/** distance along the polyline, meters */
	along: number;
	/** distance from the point to the polyline, meters */
	offset: number;
	/** index of the segment */
	segment: number;
}

/** Projects a point on a polyline. */
export function projectOnPolyline(p: LatLon, points: LatLon[]): Projection {
	let best: Projection = { along: 0, offset: Infinity, segment: 0 };
	let walked = 0;
	for (let i = 1; i < points.length; i++) {
		const a = toLocal(p, points[i - 1]);
		const b = toLocal(p, points[i]);
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const len2 = dx * dx + dy * dy;
		const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / len2));
		const offset = Math.hypot(a.x + t * dx, a.y + t * dy);
		const segLength = Math.sqrt(len2);
		if (offset < best.offset) best = { along: walked + t * segLength, offset, segment: i - 1 };
		walked += segLength;
	}
	if (points.length === 1) best = { along: 0, offset: haversine(p, points[0]), segment: 0 };
	return best;
}

/** Part of a polyline between `from` and `from + length` meters along it. */
export function slicePolyline(points: LatLon[], from: number, length: number): LatLon[] {
	const result: LatLon[] = [];
	const to = from + length;
	let walked = 0;
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1];
		const b = points[i];
		const d = haversine(a, b);
		const start = walked;
		const end = walked + d;
		walked = end;
		if (end < from || d === 0) continue;
		if (result.length === 0) result.push(lerp(a, b, Math.max(0, (from - start) / d)));
		if (end >= to) {
			result.push(lerp(a, b, (to - start) / d));
			return result;
		}
		result.push(b);
	}
	return result;
}

/** Point at `distance` meters along a polyline (clamped), with the bearing of its segment. */
export function pointAlong(points: LatLon[], distance: number): { point: LatLon; bearing: number } {
	let walked = 0;
	for (let i = 1; i < points.length; i++) {
		const d = haversine(points[i - 1], points[i]);
		if (walked + d >= distance && d > 0) {
			return { point: lerp(points[i - 1], points[i], (distance - walked) / d), bearing: bearing(points[i - 1], points[i]) };
		}
		walked += d;
	}
	const last = points[points.length - 1];
	const prev = points[points.length - 2] ?? last;
	return { point: last, bearing: bearing(prev, last) };
}

export const kmhToMs = (kmh: number) => kmh / 3.6;
export const msToKmh = (ms: number) => ms * 3.6;
