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
# re-imported at the next start (2: approach paths)
IMPORT_VERSION = 2

# Approach paths: the road is followed upstream from the light up to this length (meters)
APPROACH_PATH_M = 600
# Into another way, the road goes on only if it turns less than this (degrees)...
CONTINUE_TURN_DEG = 35
# ... or less than this when the way has the same name or ref
SAME_ROAD_TURN_DEG = 70


def overpass_query(bbox: tuple[float, float, float, float], area: str = "") -> str:
	"""Signals of an administrative area (by name) when given, of the bbox otherwise."""
	if area:
		name = area.replace("\\", "").replace('"', "")
		selection = f'area["boundary"="administrative"]["name"="{name}"]->.zone;\nnode["highway"="traffic_signals"](area.zone)->.signals;'
	else:
		s, w, n, e = bbox
		selection = f'node["highway"="traffic_signals"]({s},{w},{n},{e})->.signals;'
	return f"""
[out:json][timeout:180];
{selection}
way(bn.signals)["highway"]->.ways;
node(w.ways)->.waynodes;
way(bn.waynodes)["highway"]->.near;
(.signals; .ways; .near; node(w.near););
out body;
"""


def download(cfg: Config, attempts: int = 2) -> dict:
	"""Downloads the Overpass answer. OVERPASS_URL may list several comma-separated mirrors."""
	body = urllib.parse.urlencode({"data": overpass_query(cfg.osm_import_bbox, cfg.osm_import_area)}).encode()
	where = f"area {cfg.osm_import_area!r}" if cfg.osm_import_area else f"bbox {cfg.osm_import_bbox}"
	errors = []
	for url in [u.strip() for u in cfg.overpass_url.split(",") if u.strip()]:
		for attempt in range(attempts):
			request = urllib.request.Request(url, data=body, headers={"User-Agent": "OpenLights-importer/0.1"})
			log.info("downloading traffic lights in %s from %s (attempt %d)", where, url, attempt + 1)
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
# (bearing of the facing traffic, approach path from the light upstream)
Approach = tuple[float, list[Point]]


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

	def upstream_path(self, light: int, upstream: int, way_id: int, max_length: float = APPROACH_PATH_M) -> list[Point]:
		"""The road the traffic facing `light` comes along, starting with the light itself.

		It starts on the edge upstream -> light and goes on while the road continues:
		same way first, then the straightest way (more tolerance for the same name or ref).
		"""
		path = [light, upstream]
		visited = {light, upstream}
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
	"""Returns [(osm_node_id, lat, lon, [(approach bearing, approach path)])] for every signal node.

	A light without way has one approach: bearing -1, empty path.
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
					approaches[ref].append((geo.bearing(*nodes[upstream], *here), path))

	result = []
	for node_id, found in approaches.items():
		unique: list[Approach] = []
		for b, path in found:
			same = next((i for i, (u, _) in enumerate(unique) if geo.angle_diff(b, u) <= SAME_APPROACH_DEG), None)
			if same is None:
				unique.append((b, path))
			elif geo.polyline_length(path) > geo.polyline_length(unique[same][1]):
				unique[same] = (unique[same][0], path)  # same light: keep the longest road
		lat, lon = nodes[node_id]
		result.append((node_id, lat, lon, unique or [(-1.0, [])]))
	return result


def extract_approaches(data: dict) -> list[tuple[int, float, float, list[float]]]:
	"""Returns [(osm_node_id, lat, lon, [approach bearings])] for every signal node."""
	return [(node_id, lat, lon, [b for b, _ in found]) for node_id, lat, lon, found in extract_lights(data)]


def import_data(db: Database, cfg: Config, data: dict) -> tuple[int, int]:
	"""Stores the lights of an Overpass answer. Returns (signal nodes, lights)."""
	extracted = extract_lights(data)
	count = 0
	with db.connection():
		for node_id, lat, lon, found in extracted:
			for b, path in found:
				db.upsert_light(node_id, lat, lon, b, path)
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
