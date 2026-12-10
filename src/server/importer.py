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
import time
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
(.signals; .ways; node(w.ways););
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


def extract_approaches(data: dict) -> list[tuple[int, float, float, list[float]]]:
	"""Returns [(osm_node_id, lat, lon, [approach bearings])] for every signal node."""
	nodes: dict[int, tuple[float, float]] = {}
	signals: dict[int, dict] = {}
	ways: list[dict] = []
	for element in data.get("elements", []):
		if element["type"] == "node":
			nodes[element["id"]] = (element["lat"], element["lon"])
			if element.get("tags", {}).get("highway") == "traffic_signals":
				signals[element["id"]] = element.get("tags", {})
		elif element["type"] == "way":
			ways.append(element)

	approaches: dict[int, list[float]] = {node_id: [] for node_id in signals}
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
			if allow_forward and index > 0 and refs[index - 1] in nodes:
				approaches[ref].append(geo.bearing(*nodes[refs[index - 1]], *here))
			if allow_backward and index + 1 < len(refs) and refs[index + 1] in nodes:
				approaches[ref].append(geo.bearing(*nodes[refs[index + 1]], *here))

	result = []
	for node_id, bearings in approaches.items():
		unique: list[float] = []
		for b in bearings:
			if all(geo.angle_diff(b, u) > SAME_APPROACH_DEG for u in unique):
				unique.append(b)
		lat, lon = nodes[node_id]
		result.append((node_id, lat, lon, unique or [-1.0]))
	return result


def import_data(db: Database, cfg: Config, data: dict) -> tuple[int, int]:
	"""Stores the lights of an Overpass answer. Returns (signal nodes, lights)."""
	extracted = extract_approaches(data)
	count = 0
	with db.connection():
		for node_id, lat, lon, bearings in extracted:
			for b in bearings:
				db.upsert_light(node_id, lat, lon, b)
				count += 1
	db.connection().commit()
	created = db.assign_intersections(cfg.intersection_cluster_m)
	log.info("imported %d signal nodes -> %d lights, %d new intersections", len(extracted), count, created)
	return len(extracted), count


def run_import(db: Database, cfg: Config) -> tuple[int, int]:
	data = download(cfg)
	result = import_data(db, cfg, data)
	db.set_meta("imported_area", cfg.osm_import_area or ",".join(map(str, cfg.osm_import_bbox)))
	return result
