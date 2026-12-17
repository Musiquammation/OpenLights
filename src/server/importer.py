"""Imports the traffic lights of an area from OpenStreetMap (Overpass API).

Only the lights are kept: the OSM data is downloaded in memory, the signal
nodes and their approach directions are extracted, then everything else is
dropped.

One OSM node tagged highway=traffic_signals produces one Light per approach
direction (the direction of the traffic that faces it).
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
from collections.abc import Callable, Sequence
import urllib.parse
import urllib.request

from . import geo
from .config import Config
from .db import Database

log = logging.getLogger("openlights.import")

# Ways that cars drive on
DRIVABLE = {
	"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
	"motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link",
	"living_street", "service", "road",
}

# Two approaches of the same node closer than this (degrees) are the same light
SAME_APPROACH_DEG = 25

# Version of what an import stores: a database imported by an older version is
# re-imported at the next start (2: approach paths, 3: road of each light, 4: speed limits)
IMPORT_VERSION = 4

# Approach paths: the road is followed upstream from the light up to this length (meters)
APPROACH_PATH_M = 600
# Into another way, the road goes on only if it turns less than this (degrees)...
CONTINUE_TURN_DEG = 35
# ... or less than this when the way has the same name or ref
SAME_ROAD_TURN_DEG = 70


def _area_filter(bbox: tuple[float, float, float, float], area: str) -> tuple[str, str]:
	"""(statement defining the area, filter selecting in it): the administrative area
	(by name) when given, the bbox otherwise."""
	if area:
		name = area.replace("\\", "").replace('"', "")
		return f'area["boundary"="administrative"]["name"="{name}"]->.zone;', "(area.zone)"
	s, w, n, e = bbox
	return "", f"({s},{w},{n},{e})"


def overpass_query(bbox: tuple[float, float, float, float], area: str = "") -> str:
	"""Signals of an administrative area (by name) when given, of the bbox otherwise."""
	zone, where = _area_filter(bbox, area)
	selection = f'{zone}\nnode["highway"="traffic_signals"]{where}->.signals;'.lstrip()
	return f"""
[out:json][timeout:180];
{selection}
way(bn.signals)["highway"]->.ways;
node(w.ways)->.waynodes;
way(bn.waynodes)["highway"]->.near;
(.signals; .ways; .near; node(w.near););
out body;
"""


def download(cfg: Config, attempts: int = 2, query: str = "", what: str = "traffic lights") -> dict:
	"""Downloads the Overpass answer (of the lights query unless `query` is given).
	OVERPASS_URL may list several comma-separated mirrors."""
	body = urllib.parse.urlencode({"data": query or overpass_query(cfg.osm_import_bbox, cfg.osm_import_area)}).encode()
	where = f"area {cfg.osm_import_area!r}" if cfg.osm_import_area else f"bbox {cfg.osm_import_bbox}"
	errors = []
	for url in [u.strip() for u in cfg.overpass_url.split(",") if u.strip()]:
		for attempt in range(attempts):
			request = urllib.request.Request(url, data=body, headers={"User-Agent": "OpenLights-importer/0.1"})
			log.info("downloading %s in %s from %s (attempt %d)", what, where, url, attempt + 1)
			try:
				with urllib.request.urlopen(request, timeout=200) as response:
					return json.load(response)
			except Exception as error:  # network errors, 429/502/504 from busy mirrors
				log.warning("overpass %s failed: %s", url, error)
				errors.append(f"{url}: {error}")
				time.sleep(2 + 3 * attempt)
	raise RuntimeError("every Overpass mirror failed: " + "; ".join(errors))


def oneway_of(tags: dict) -> int:
	"""1 = forward only, -1 = backward only, 0 = both directions."""
	value = tags.get("oneway")
	if value in ("yes", "true", "1"):
		return 1
	if value == "-1" or value == "reverse":
		return -1
	if value == "no":
		return 0
	if tags.get("junction") in ("roundabout", "circular") or tags.get("highway") in ("motorway", "motorway_link"):
		return 1
	return 0


Point = tuple[float, float]
# (bearing of the facing traffic, approach path from the light upstream, road: see road_of)
Approach = tuple[float, list[Point], dict]

# maxspeed values that are no number (km/h)
MAXSPEED_ZONES = {"urban": 50, "rural": 80, "zone30": 30, "zone20": 20, "living_street": 20, "motorway": 130, "trunk": 110, "walk": 6}


def parse_maxspeed(value: str) -> int:
	"""km/h of an OSM maxspeed tag ("50", "30 mph", "FR:urban", "FR:zone30", "FR:30"), 0 when unknown."""
	value = value.strip().lower()
	if not value:
		return 0
	number = value.split(";")[0].split()[0] if value[0].isdigit() else ""
	if number:
		try:
			speed = float(number)
		except ValueError:
			return 0
		return round(speed * 1.609344) if "mph" in value else round(speed)
	zone = value.split(":", 1)[-1]
	if zone.isdigit():  # zone:maxspeed=FR:30
		return int(zone)
	return MAXSPEED_ZONES.get(zone, 0)


# Tags that tell the limit of a way without maxspeed (the kind of zone it belongs to)
IMPLICIT_MAXSPEED_TAGS = ("maxspeed:type", "source:maxspeed", "zone:maxspeed", "zone:traffic")
# Limit (km/h) set by the class of the way itself, whatever the country
CLASS_MAXSPEED = {"living_street": 20}


def speed_limits(tags: dict) -> tuple[int, int]:
	"""(forward, backward) speed limits in km/h of a way, 0 when unknown: maxspeed:forward
	and maxspeed:backward first, then maxspeed, then the zone tags (FR:urban, FR:zone30)."""
	implicit = next((s for s in (parse_maxspeed(tags.get(k, "")) for k in IMPLICIT_MAXSPEED_TAGS) if s), 0)
	both = parse_maxspeed(tags.get("maxspeed", "")) or implicit or CLASS_MAXSPEED.get(tags.get("highway", ""), 0)
	return parse_maxspeed(tags.get("maxspeed:forward", "")) or both, parse_maxspeed(tags.get("maxspeed:backward", "")) or both


def road_of(way: dict) -> dict:
	"""What a client needs to know of the road (OSM way) a light stands on."""
	tags = way.get("tags", {})
	try:
		lanes = int(tags.get("lanes", "0").split(";")[0])
	except ValueError:
		lanes = 0
	return {
		"way_id": way["id"],
		"name": tags.get("name", ""),
		"ref": tags.get("ref", ""),
		"highway": tags.get("highway", ""),
		"maxspeed": parse_maxspeed(tags.get("maxspeed", "")),
		"oneway": oneway_of(tags) != 0,
		"lanes": max(lanes, 0),
	}


class RoadGraph:
	"""Drivable ways as directed edges, to follow a road against the traffic."""

	def __init__(self, nodes: dict[int, Point], ways: list[dict]):
		self.nodes = nodes
		# node -> [(upstream node, way id)]: the traffic may drive upstream -> node
		self.incoming: dict[int, list[tuple[int, int]]] = {}
		self.road: dict[int, tuple[str, str]] = {}
		for way in ways:
			tags = way.get("tags", {})
			if tags.get("highway") not in DRIVABLE:
				continue
			self.road[way["id"]] = (tags.get("name", ""), tags.get("ref", ""))
			oneway = oneway_of(tags)
			refs = [ref for ref in way.get("nodes", []) if ref in nodes]
			for a, b in zip(refs, refs[1:]):
				if oneway != -1:
					self.incoming.setdefault(b, []).append((a, way["id"]))
				if oneway != 1:
					self.incoming.setdefault(a, []).append((b, way["id"]))

	def same_road(self, way_a: int, way_b: int) -> bool:
		name_a, ref_a = self.road.get(way_a, ("", ""))
		name_b, ref_b = self.road.get(way_b, ("", ""))
		return bool((name_a and name_a == name_b) or (ref_a and ref_a == ref_b))

	def upstream_path(
		self, light: int, upstream: int, way_id: int, max_length: float = APPROACH_PATH_M, exclude: int | None = None
	) -> list[Point]:
		"""The road the traffic facing `light` comes along, starting with the light itself.

		It starts on the edge upstream -> light and goes on while the road continues:
		same way first, then the straightest way (more tolerance for the same name or ref).
		`exclude`: a node the path must not go back to (a light placed between two nodes).
		"""
		path = [light, upstream]
		visited = {light, upstream} | ({exclude} if exclude is not None else set())
		length = geo.haversine(*self.nodes[light], *self.nodes[upstream])
		current, downstream, way = upstream, light, way_id
		while length < max_length:
			# Direction the traffic drives at `current`
			heading = geo.bearing(*self.nodes[current], *self.nodes[downstream])
			best: tuple[float, int, int] | None = None
			for previous, previous_way in self.incoming.get(current, []):
				if previous in visited:
					continue
				turn = geo.angle_diff(geo.bearing(*self.nodes[previous], *self.nodes[current]), heading)
				if previous_way == way:
					allowed, rank = 180.0, 0.0  # the same way always goes on
				elif self.same_road(previous_way, way):
					allowed, rank = SAME_ROAD_TURN_DEG, 1000.0
				else:
					allowed, rank = CONTINUE_TURN_DEG, 2000.0
				if turn <= allowed and (best is None or rank + turn < best[0]):
					best = (rank + turn, previous, previous_way)
			if best is None:
				break
			_, previous, way = best
			length += geo.haversine(*self.nodes[previous], *self.nodes[current])
			path.append(previous)
			visited.add(previous)
			current, downstream = previous, current
		return [self.nodes[ref] for ref in path]


def extract_lights(data: dict) -> list[tuple[int, float, float, list[Approach]]]:
	"""Returns [(osm_node_id, lat, lon, [(approach bearing, approach path, road)])] for every signal node.

	A light without way has one approach: bearing -1, empty path, no road.
	"""
	nodes: dict[int, Point] = {}
	signals: dict[int, dict] = {}
	ways: list[dict] = []
	for element in data.get("elements", []):
		if element["type"] == "node":
			nodes[element["id"]] = (element["lat"], element["lon"])
			if element.get("tags", {}).get("highway") == "traffic_signals":
				signals[element["id"]] = element.get("tags", {})
		elif element["type"] == "way":
			ways.append(element)

	graph = RoadGraph(nodes, ways)
	approaches: dict[int, list[Approach]] = {node_id: [] for node_id in signals}
	for way in ways:
		tags = way.get("tags", {})
		if tags.get("highway") not in DRIVABLE:
			continue
		oneway = oneway_of(tags)
		refs = way.get("nodes", [])
		for index, ref in enumerate(refs):
			if ref not in signals or ref not in nodes:
				continue
			direction = signals[ref].get("traffic_signals:direction")
			# forward = traffic going along the way's node order
			allow_forward = oneway != -1 and direction != "backward"
			allow_backward = oneway != 1 and direction != "forward"
			here = nodes[ref]
			for allowed, neighbor in ((allow_forward, index - 1), (allow_backward, index + 1)):
				if allowed and 0 <= neighbor < len(refs) and refs[neighbor] in nodes:
					upstream = refs[neighbor]
					path = graph.upstream_path(ref, upstream, way["id"])
					approaches[ref].append((geo.bearing(*nodes[upstream], *here), path, road_of(way)))

	result = []
	for node_id, found in approaches.items():
		unique: list[Approach] = []
		for b, path, road in found:
			same = next((i for i, (u, _, _) in enumerate(unique) if geo.angle_diff(b, u) <= SAME_APPROACH_DEG), None)
			if same is None:
				unique.append((b, path, road))
			elif geo.polyline_length(path) > geo.polyline_length(unique[same][1]):
				unique[same] = (unique[same][0], path, road)  # same light: keep the longest road
		lat, lon = nodes[node_id]
		result.append((node_id, lat, lon, unique or [(-1.0, [], {})]))
	return result


def extract_approaches(data: dict) -> list[tuple[int, float, float, list[float]]]:
	"""Returns [(osm_node_id, lat, lon, [approach bearings])] for every signal node."""
	return [(node_id, lat, lon, [b for b, _, _ in found]) for node_id, lat, lon, found in extract_lights(data)]


def import_data(db: Database, cfg: Config, data: dict) -> tuple[int, int]:
	"""Stores the lights of an Overpass answer. Returns (signal nodes, lights)."""
	extracted = extract_lights(data)
	count = 0
	with db.connection():
		for node_id, lat, lon, found in extracted:
			for b, path, road in found:
				db.upsert_light(node_id, lat, lon, b, path, road)
				count += 1
	db.connection().commit()
	created = db.assign_intersections(cfg.intersection_cluster_m)
	log.info("imported %d signal nodes -> %d lights, %d new intersections", len(extracted), count, created)
	return len(extracted), count


def needs_import(db: Database) -> bool:
	"""Empty database, or imported by an older version of the importer."""
	return db.count_lights() == 0 or db.get_meta("import_version") != str(IMPORT_VERSION)


def run_import(db: Database, cfg: Config) -> tuple[int, int]:
	data = download(cfg)
	result = import_data(db, cfg, data)
	del data
	try:
		speed = download(cfg, query=speed_roads_query(cfg.osm_import_bbox, cfg.osm_import_area, cfg.osm_motorway_bbox), what="speed limits")
		import_speed_roads(db, speed)
	except Exception as error:  # the lights are imported: the speed limits of the last import stay
		log.error("speed limits import failed: %s", error)
	db.set_meta("imported_area", cfg.osm_import_area or ",".join(map(str, cfg.osm_import_bbox)))
	db.set_meta("import_version", str(IMPORT_VERSION))
	return result


# Waits (seconds) between the import attempts while the database has no light; the last one repeats
RETRY_DELAYS_S = (60, 120, 300, 600, 900)


def import_until_done(
	db: Database,
	cfg: Config,
	stop: threading.Event,
	delays: Sequence[float] = RETRY_DELAYS_S,
	run: Callable[[Database, Config], object] = run_import,
) -> bool:
	"""Imports the lights; while it fails and the database has no light, tries again
	(Overpass is often busy). An outdated import that fails keeps the lights it had.
	Returns True once imported, False when stopped or when the old lights are kept."""
	attempt = 0
	try:
		while not stop.is_set():
			try:
				run(db, cfg)
				log.info("%d lights after the OSM import", db.count_lights())
				return True
			except Exception as error:
				log.error("OSM import failed: %s", error)
				if db.count_lights() > 0:
					log.warning("keeping the %d lights of the previous import", db.count_lights())
					return False
			delay = delays[min(attempt, len(delays) - 1)]
			attempt += 1
			log.error("no light in the database: new OSM import attempt in %ds", delay)
			stop.wait(delay)
		return False
	finally:
		db.release()


def start_import(db: Database, cfg: Config) -> tuple[threading.Thread, threading.Event]:
	"""Runs import_until_done in the background, so the server answers during the import."""
	stop = threading.Event()
	thread = threading.Thread(target=import_until_done, args=(db, cfg, stop), name="osm-import", daemon=True)
	thread.start()
	return thread, stop


# ---------------------------------------------------------------- speed limits


# Roads imported in the motorway box (around the import area): the motorways that pass
# near the area without entering it, with their slip roads
MOTORWAY_CLASSES = ("motorway", "motorway_link")


def speed_roads_query(bbox: tuple[float, float, float, float], area: str = "", motorway_bbox: tuple[float, float, float, float] | None = None) -> str:
	"""Every drivable way of the import area, and the motorways of `motorway_bbox`, with
	their tags and geometry."""
	zone, where = _area_filter(bbox, area)
	classes = "|".join(sorted(DRIVABLE))
	selection = f'way["highway"~"^({classes})$"]{where};'
	if motorway_bbox:
		s, w, n, e = motorway_bbox
		selection += f'\nway["highway"~"^({"|".join(MOTORWAY_CLASSES)})$"]({s},{w},{n},{e});'
	return f"""
[out:json][timeout:180];
{zone}
(
{selection}
);
out tags geom qt;
"""


# (osm way id, points, oneway, forward km/h, backward km/h, highway)
SpeedRoad = tuple[int, list[Point], int, int, int, str]


def extract_speed_roads(data: dict) -> list[SpeedRoad]:
	"""The drivable ways of an Overpass answer, with their speed limits. Ways without known
	limit are kept: the client must know the driver is on them, not on the road next to them.
	The points come from `out geom` (geometry) or from the nodes (`out body`)."""
	nodes: dict[int, Point] = {}
	for element in data.get("elements", []):
		if element["type"] == "node":
			nodes[element["id"]] = (element["lat"], element["lon"])
	roads = []
	for element in data.get("elements", []):
		tags = element.get("tags", {})
		if element["type"] != "way" or tags.get("highway") not in DRIVABLE or tags.get("area") == "yes":
			continue
		if "geometry" in element:
			points = [(round(p["lat"], 6), round(p["lon"], 6)) for p in element["geometry"] if p]
		else:
			points = [nodes[ref] for ref in element.get("nodes", []) if ref in nodes]
		if len(points) < 2:
			continue
		forward, backward = speed_limits(tags)
		roads.append((element["id"], points, oneway_of(tags), forward, backward, tags["highway"]))
	return roads


def import_speed_roads(db: Database, data: dict) -> int:
	"""Replaces the stored speed limits by those of an Overpass answer; returns the road count."""
	roads = extract_speed_roads(data)
	db.replace_speed_roads(roads)
	known = sum(1 for road in roads if road[3] or road[4])
	log.info("imported %d roads, %d with a known speed limit", len(roads), known)
	return len(roads)


# ---------------------------------------------------------------- roads (admin light placement)

# A light placed by an admin snaps on a road at most this far (meters)
MAX_SNAP_M = 40.0


def roads_query(box: tuple[float, float, float, float]) -> str:
	s, w, n, e = box
	return f"""
[out:json][timeout:60];
way["highway"]({s},{w},{n},{e})->.ways;
(.ways; node(w.ways););
out body;
"""


def download_roads(cfg: Config, box: tuple[float, float, float, float], attempts: int = 2) -> dict:
	"""The ways (with their nodes) of a small box, from the first Overpass mirror that answers."""
	body = urllib.parse.urlencode({"data": roads_query(box)}).encode()
	errors = []
	for attempt in range(attempts):
		for url in [u.strip() for u in cfg.overpass_url.split(",") if u.strip()]:
			request = urllib.request.Request(url, data=body, headers={"User-Agent": "OpenLights-importer/0.1"})
			log.info("downloading the roads of %s from %s (attempt %d)", box, url, attempt + 1)
			try:
				with urllib.request.urlopen(request, timeout=30) as response:
					return json.load(response)
			except Exception as error:  # busy mirrors: 429/502/504, empty answers
				log.warning("overpass %s failed: %s", url, error)
				errors.append(f"{url}: {error}")
		if attempt + 1 < attempts:
			time.sleep(2)
	raise RuntimeError("every Overpass mirror failed: " + "; ".join(errors))


def _parse(data: dict) -> tuple[dict[int, Point], list[dict]]:
	nodes: dict[int, Point] = {}
	ways: list[dict] = []
	for element in data.get("elements", []):
		if element["type"] == "node":
			nodes[element["id"]] = (element["lat"], element["lon"])
		elif element["type"] == "way" and element.get("tags", {}).get("highway") in DRIVABLE:
			ways.append(element)
	return nodes, ways


def extract_roads(data: dict) -> list[tuple[int, list[Point], int, str]]:
	"""[(osm way id, points, oneway, name)] of the drivable ways of an Overpass answer."""
	nodes, ways = _parse(data)
	roads = []
	for way in ways:
		points = [nodes[ref] for ref in way.get("nodes", []) if ref in nodes]
		if len(points) >= 2:
			tags = way.get("tags", {})
			roads.append((way["id"], points, oneway_of(tags), tags.get("name", "") or tags.get("ref", "")))
	return roads


def place_light(
	data: dict, lat: float, lon: float, approach_bearing: float, way_id: int = 0, max_snap: float = MAX_SNAP_M
) -> tuple[float, float, float, list[Point], dict] | None:
	"""Snaps a light on a road of an Overpass answer: the way `way_id` (any way when 0 or
	absent), the nearest segment. Of the directions the traffic may drive there, keeps the
	one closest to `approach_bearing`. Returns (lat, lon, approach bearing, approach path, road)
	or None when no road is within `max_snap` meters."""
	nodes, ways = _parse(data)
	candidates = [way for way in ways if way["id"] == way_id] or ways
	best: tuple[float, dict, int, int, Point] | None = None
	for way in candidates:
		refs = [ref for ref in way.get("nodes", []) if ref in nodes]
		for a, b in zip(refs, refs[1:]):
			ax, ay = geo.to_local(lat, lon, *nodes[a])
			bx, by = geo.to_local(lat, lon, *nodes[b])
			dx, dy = bx - ax, by - ay
			length2 = dx * dx + dy * dy
			t = 0.0 if length2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length2))
			offset = math.hypot(ax + t * dx, ay + t * dy)
			if offset <= max_snap and (best is None or offset < best[0]):
				pa, pb = nodes[a], nodes[b]
				best = (offset, way, a, b, (pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t))
	if best is None:
		return None
	_, way, a, b, point = best
	oneway = oneway_of(way.get("tags", {}))
	# forward: the traffic drives a -> b, the light faces it from a
	directions = []
	if oneway != -1:
		directions.append((geo.bearing(*nodes[a], *nodes[b]), a))
	if oneway != 1:
		directions.append((geo.bearing(*nodes[b], *nodes[a]), b))
	bearing, upstream = min(directions, key=lambda d: geo.angle_diff(d[0], approach_bearing) if approach_bearing >= 0 else 0)
	downstream = b if upstream == a else a
	graph = RoadGraph({**nodes, LIGHT_NODE: point}, ways)
	if geo.haversine(*point, *nodes[upstream]) < 0.5:
		# The light sits on its upstream node: the road starts there, as for an imported light
		path = [point] + graph.upstream_path(downstream, upstream, way["id"])[2:]
	else:
		path = graph.upstream_path(LIGHT_NODE, upstream, way["id"], exclude=downstream)
	return point[0], point[1], bearing, path, road_of(way)


# Id of the placed light in the road graph (OSM ids are positive)
LIGHT_NODE = -1
