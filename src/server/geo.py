"""Small geodesy helpers (meters, degrees). Accurate enough at city scale."""

from __future__ import annotations

import math

EARTH_RADIUS = 6_371_000.0


def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
	"""Distance in meters between two points."""
	p1, p2 = math.radians(lat1), math.radians(lat2)
	dp = p2 - p1
	dl = math.radians(lon2 - lon1)
	a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
	return 2 * EARTH_RADIUS * math.asin(min(1.0, math.sqrt(a)))


def bearing(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
	"""Initial bearing in degrees [0, 360) from point 1 to point 2."""
	p1, p2 = math.radians(lat1), math.radians(lat2)
	dl = math.radians(lon2 - lon1)
	y = math.sin(dl) * math.cos(p2)
	x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
	return (math.degrees(math.atan2(y, x)) + 360) % 360


def angle_diff(a: float, b: float) -> float:
	"""Smallest absolute difference between two bearings, in [0, 180]."""
	d = abs(a - b) % 360
	return 360 - d if d > 180 else d


def to_local(lat0: float, lon0: float, lat: float, lon: float) -> tuple[float, float]:
	"""Equirectangular projection around (lat0, lon0): returns (x east, y north) in meters."""
	x = math.radians(lon - lon0) * EARTH_RADIUS * math.cos(math.radians(lat0))
	y = math.radians(lat - lat0) * EARTH_RADIUS
	return x, y


def distance_to_segment(lat: float, lon: float, a: tuple[float, float], b: tuple[float, float]) -> float:
	"""Distance in meters from a point to the segment [a, b] (lat, lon tuples)."""
	ax, ay = to_local(lat, lon, *a)
	bx, by = to_local(lat, lon, *b)
	dx, dy = bx - ax, by - ay
	length2 = dx * dx + dy * dy
	t = 0.0 if length2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length2))
	return math.hypot(ax + t * dx, ay + t * dy)


def polyline_length(points: list[tuple[float, float]]) -> float:
	return sum(haversine(*points[i], *points[i + 1]) for i in range(len(points) - 1))


def truncate_polyline(points: list[tuple[float, float]], max_length: float) -> list[tuple[float, float]]:
	"""Keeps the beginning of a polyline up to max_length meters."""
	if not points:
		return []
	result = [points[0]]
	remaining = max_length
	for a, b in zip(points, points[1:]):
		d = haversine(*a, *b)
		if d >= remaining:
			t = remaining / d if d else 0
			result.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
			return result
		result.append(b)
		remaining -= d
	return result


def bbox_around(points: list[tuple[float, float]], margin_m: float) -> tuple[float, float, float, float]:
	"""(south, west, north, east) of the points, expanded by margin_m meters."""
	lats = [p[0] for p in points]
	lons = [p[1] for p in points]
	dlat = math.degrees(margin_m / EARTH_RADIUS)
	mid = math.radians(sum(lats) / len(lats))
	dlon = math.degrees(margin_m / (EARTH_RADIUS * max(0.01, math.cos(mid))))
	return min(lats) - dlat, min(lons) - dlon, max(lats) + dlat, max(lons) + dlon


def clamp_box(south: float, west: float, north: float, east: float, max_side_m: float) -> tuple[float, float, float, float]:
	"""Orders the box corners and shrinks each side to max_side_m meters around its center."""
	south, north = min(south, north), max(south, north)
	west, east = min(west, east), max(west, east)
	lat, lon = (south + north) / 2, (west + east) / 2
	half_lat = min((north - south) / 2, math.degrees(max_side_m / 2 / EARTH_RADIUS))
	half_lon = min((east - west) / 2, math.degrees(max_side_m / 2 / (EARTH_RADIUS * max(0.01, math.cos(math.radians(lat))))))
	return lat - half_lat, lon - half_lon, lat + half_lat, lon + half_lon
