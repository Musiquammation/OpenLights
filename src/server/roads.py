"""The drivable roads, downloaded from OpenStreetMap by grid cells (~1 km).

A cell is downloaded the first time a client needs it (the speed limits of a driver, the
roads an admin places a light on), then kept in the database: the drivers, the admins and
the placement of the lights all use the same roads. Every week the cells are downloaded
again; what changed is logged (table road_changes) and the lights standing on a road that
moved or disappeared are marked to be checked by an admin.

The grid is the one of the client (src/client/app/sync/speedRoads.ts).
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
import urllib.parse
import urllib.request
from collections.abc import Callable

from . import geo
from .config import Config
from .db import Database, RoadChange, RoadRow
from .importer import DRIVABLE, IMPLICIT_MAXSPEED_TAGS

log = logging.getLogger("openlights.roads")

# Size of a cell (degrees): ~1.1 km × ~1.1 km in Île-de-France. Same as the client.
CELL_LAT = 0.01
CELL_LON = 0.015
# A cell is downloaded with this margin (degrees, ~50 m): the ways on its border are in
CELL_PAD = 0.0005
# The clients ask for a cell with a margin of 0.0002 degree: a box is shrunk by this much
# before looking for its cells, so a client's box is one cell, not nine
BOX_SHRINK = 0.0003
# Cells are downloaded again after this long (seconds)
REFRESH_S = 7 * 24 * 3600.0
# After a failed download, a cell is not asked again to Overpass before this long (seconds)
RETRY_S = 60.0
# The weekly downloads: checked this often (seconds), at most this many cells each time,
# with this pause (seconds) between two cells (Overpass is shared)
REFRESH_TICK_S = 600.0
REFRESH_CELLS = 6
REFRESH_PAUSE_S = 5.0

# The tags kept with a way: those of its direction, speed limit, name and lanes
KEPT_TAGS = ("highway", "name", "ref", "oneway", "junction", "maxspeed", "maxspeed:forward", "maxspeed:backward", "lanes", *IMPLICIT_MAXSPEED_TAGS)

Box = tuple[float, float, float, float]


class RoadsUnavailable(Exception):
	"""A cell is not downloaded and Overpass did not give it."""


def cell_key(i: int, j: int) -> str:
	return f"{i}:{j}"


def cell_box(cell: str) -> Box:
	i, j = (int(part) for part in cell.split(":"))
	return i * CELL_LAT, j * CELL_LON, (i + 1) * CELL_LAT, (j + 1) * CELL_LON


def cells_in_box(box: Box) -> list[str]:
	"""The cells a box (south, west, north, east) touches, once shrunk by BOX_SHRINK."""
	south, west, north, east = box
	if north - south > 2 * BOX_SHRINK:
		south, north = south + BOX_SHRINK, north - BOX_SHRINK
	if east - west > 2 * BOX_SHRINK:
		west, east = west + BOX_SHRINK, east - BOX_SHRINK
	rows = range(math.floor(south / CELL_LAT), math.floor(north / CELL_LAT) + 1)
	columns = range(math.floor(west / CELL_LON), math.floor(east / CELL_LON) + 1)
	return [cell_key(i, j) for i in rows for j in columns]


def cell_query(box: Box) -> str:
	s, w, n, e = box
	classes = "|".join(sorted(DRIVABLE))
	return f"""
[out:json][timeout:60];
way["highway"~"^({classes})$"]({s},{w},{n},{e});
(._;>;);
out body;
"""


def download_cell(cfg: Config, box: Box, attempts: int = 2) -> dict:
	"""The drivable ways (with their nodes) of a box, from the first Overpass mirror that answers."""
	body = urllib.parse.urlencode({"data": cell_query(box)}).encode()
	errors = []
	for attempt in range(attempts):
		for url in [u.strip() for u in cfg.overpass_url.split(",") if u.strip()]:
			request = urllib.request.Request(url, data=body, headers={"User-Agent": "OpenLights-importer/0.1"})
			log.info("downloading the roads of %s from %s (attempt %d)", box, url, attempt + 1)
			try:
				with urllib.request.urlopen(request, timeout=60) as response:
					return json.load(response)
			except Exception as error:  # busy mirrors: 429/502/504, empty answers
				log.warning("overpass %s failed: %s", url, error)
				errors.append(f"{url}: {error}")
		if attempt + 1 < attempts:
			time.sleep(2)
	raise RuntimeError("every Overpass mirror failed: " + "; ".join(errors))


def extract_ways(data: dict) -> list[RoadRow]:
	"""The drivable ways of an Overpass answer (`out body`: ways with their node ids, and the nodes)."""
	nodes: dict[int, tuple[float, float]] = {}
	for element in data.get("elements", []):
		if element["type"] == "node":
			nodes[element["id"]] = (round(element["lat"], 6), round(element["lon"], 6))
	ways = []
	for element in data.get("elements", []):
		tags = element.get("tags", {})
		if element["type"] != "way" or tags.get("highway") not in DRIVABLE or tags.get("area") == "yes":
			continue
		refs = [ref for ref in element.get("nodes", []) if ref in nodes]
		if len(refs) < 2:
			continue
		kept = {key: tags[key] for key in KEPT_TAGS if key in tags}
		ways.append(RoadRow(element["id"], refs, [nodes[ref] for ref in refs], kept))
	return ways


def as_overpass(rows: list[RoadRow]) -> dict:
	"""Stored roads as an Overpass answer (importer.place_light reads that)."""
	nodes: dict[int, tuple[float, float]] = {}
	ways = []
	for row in rows:
		nodes.update(zip(row.nodes, row.points))
		ways.append({"type": "way", "id": row.osm_way_id, "nodes": row.nodes, "tags": row.tags})
	return {"elements": [{"type": "node", "id": ref, "lat": lat, "lon": lon} for ref, (lat, lon) in nodes.items()] + ways}


class RoadStore:
	"""The cells of the database, downloaded when missing. One download at a time."""

	def __init__(self, db: Database, cfg: Config, download: Callable[[Config, Box], dict] = download_cell):
		self.db = db
		self.cfg = cfg
		self.download = download
		self._lock = threading.Lock()

	def ensure(self, box: Box, now: float | None = None) -> None:
		"""Downloads the cells of the box that the database does not have yet.
		Raises RoadsUnavailable when one cannot be downloaded."""
		now = time.time() if now is None else now
		for cell in cells_in_box(box):
			state = self.db.road_cell(cell)
			if state and state[0] > 0:
				continue
			if state and now - state[1] < RETRY_S:
				raise RoadsUnavailable("OpenStreetMap did not answer, try again in a minute")
			with self._lock:
				state = self.db.road_cell(cell)  # downloaded meanwhile by another request
				if state and state[0] > 0:
					continue
				self.fetch(cell, now)

	def fetch(self, cell: str, now: float | None = None) -> list[RoadChange]:
		"""Downloads a cell (again) and stores it; returns what changed. The caller holds the lock."""
		now = time.time() if now is None else now
		s, w, n, e = cell_box(cell)
		box = (round(s - CELL_PAD, 6), round(w - CELL_PAD, 6), round(n + CELL_PAD, 6), round(e + CELL_PAD, 6))
		try:
			data = self.download(self.cfg, box)
		except Exception as error:
			self.db.road_cell_failed(cell, now)
			raise RoadsUnavailable(f"roads unavailable: {error}") from error
		ways = extract_ways(data)
		changes = self.db.store_road_cell(cell, ways, now)
		log.info("cell %s: %d roads, %d changes", cell, len(ways), len(changes))
		for change in changes:
			lights = f", lights to check: {change.light_ids}" if change.light_ids else ""
			log.warning("cell %s: way %d (%s) %s%s", cell, change.osm_way_id, change.name or "no name", change.kind, lights)
		return changes

	def roads(self, box: Box) -> list[RoadRow]:
		return self.db.roads_in_bbox(*box)

	def overpass(self, box: Box) -> dict:
		"""The roads of a box (downloaded when missing), as an Overpass answer."""
		self.ensure(box)
		return as_overpass(self.roads(box))

	def refresh_stale(self, now: float | None = None, limit: int = REFRESH_CELLS, pause: float = 0.0, stop: threading.Event | None = None) -> list[RoadChange]:
		"""Downloads again the cells older than REFRESH_S (at most `limit`); returns the changes."""
		now = time.time() if now is None else now
		changes: list[RoadChange] = []
		for index, cell in enumerate(self.db.stale_road_cells(now - REFRESH_S, limit)):
			if stop is not None and stop.is_set():
				break
			if index and pause:
				(stop.wait if stop is not None else time.sleep)(pause)
			with self._lock:
				try:
					changes += self.fetch(cell, now)
				except RoadsUnavailable as error:
					log.warning("weekly download of cell %s failed: %s", cell, error)
		return changes


def start_refresh(store: RoadStore) -> tuple[threading.Thread, threading.Event]:
	"""Downloads again, in the background, the cells older than a week."""
	stop = threading.Event()

	def run() -> None:
		try:
			while not stop.wait(REFRESH_TICK_S):
				try:
					store.refresh_stale(pause=REFRESH_PAUSE_S, stop=stop)
				except Exception:  # pragma: no cover - logged, the next tick tries again
					log.exception("weekly roads download failed")
		finally:
			store.db.release()

	thread = threading.Thread(target=run, name="roads-refresh", daemon=True)
	thread.start()
	return thread, stop


def box_around(lat: float, lon: float, margin_m: float) -> Box:
	return geo.bbox_around([(lat, lon)], margin_m)
