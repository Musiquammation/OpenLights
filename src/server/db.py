"""SQLite storage of the server.

Every event ever received is kept (date, type, user) for each light: the
statistical rhythm estimation (rhythm.py) stands on the complete history, and
its result is cached per light in `rhythms`.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import geo

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT
);
CREATE TABLE IF NOT EXISTS intersections (
	id INTEGER PRIMARY KEY,
	lat REAL NOT NULL,
	lon REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS lights (
	id INTEGER PRIMARY KEY,
	osm_node_id INTEGER NOT NULL,
	lat REAL NOT NULL,
	lon REAL NOT NULL,
	-- bearing of the approaching traffic, -1 when unknown
	approach_bearing REAL NOT NULL,
	-- rounded bearing, part of the identity of a light across imports
	approach_key INTEGER NOT NULL,
	intersection_id INTEGER REFERENCES intersections(id),
	-- JSON [[lat, lon], ...]: the approach road from the light upstream, '' when unknown
	approach_path TEXT NOT NULL DEFAULT '',
	-- 1: created or moved by an admin, an OSM import never changes it
	manual INTEGER NOT NULL DEFAULT 0,
	-- JSON {way_id, name, ref, highway, maxspeed, oneway, lanes}: the OSM way the light
	-- stands on (the road of its approach), '' when unknown
	road TEXT NOT NULL DEFAULT '',
	-- 1: deleted by an admin. The row and its events are kept (an OSM import does not bring
	-- the light back), but no query returns it any more
	deleted INTEGER NOT NULL DEFAULT 0,
	-- why an admin should check the light (its road changed in OpenStreetMap), '' when fine
	review TEXT NOT NULL DEFAULT '',
	UNIQUE (osm_node_id, approach_key)
);
CREATE INDEX IF NOT EXISTS lights_position ON lights(lat, lon);
CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY,
	light_id INTEGER NOT NULL REFERENCES lights(id),
	date_ms REAL NOT NULL,
	type INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	received_ms REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS events_light ON events(light_id, date_ms);
CREATE INDEX IF NOT EXISTS events_user ON events(user_id, date_ms);
-- the client outbox may send the same event twice: deduplicate
CREATE UNIQUE INDEX IF NOT EXISTS events_unique ON events(light_id, date_ms, type, user_id);
CREATE TABLE IF NOT EXISTS sync_groups (
	id INTEGER PRIMARY KEY,
	user_id TEXT NOT NULL,
	date_ms REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_group_lights (
	group_id INTEGER NOT NULL REFERENCES sync_groups(id),
	light_id INTEGER NOT NULL REFERENCES lights(id),
	PRIMARY KEY (group_id, light_id)
);
CREATE INDEX IF NOT EXISTS sync_group_lights_light ON sync_group_lights(light_id);
CREATE TABLE IF NOT EXISTS phase_orders (
	id INTEGER PRIMARY KEY,
	intersection_id INTEGER NOT NULL REFERENCES intersections(id),
	-- JSON list of lists of light ids, in phase order
	phases TEXT NOT NULL,
	user_id TEXT NOT NULL,
	date_ms REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS outages (
	id INTEGER PRIMARY KEY,
	light_id INTEGER NOT NULL REFERENCES lights(id),
	kind INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	date_ms REAL NOT NULL,
	resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS outages_light ON outages(light_id);
-- drivable roads (OpenStreetMap ways), downloaded by grid cells (roads.py) when a client
-- first needs them, and downloaded again every week to see what changed
CREATE TABLE IF NOT EXISTS roads (
	osm_way_id INTEGER PRIMARY KEY,
	south REAL NOT NULL,
	west REAL NOT NULL,
	north REAL NOT NULL,
	east REAL NOT NULL,
	-- JSON [node id, ...] and [[lat, lon], ...], in the order of the way
	nodes TEXT NOT NULL,
	points TEXT NOT NULL,
	-- JSON {key: value} of the OSM tags that matter (roads.KEPT_TAGS)
	tags TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS roads_lat ON roads(south, north);
-- the cells downloaded (dates in seconds): `fetched` is the last success
CREATE TABLE IF NOT EXISTS road_cells (
	cell TEXT PRIMARY KEY,
	fetched REAL NOT NULL DEFAULT 0,
	failed REAL NOT NULL DEFAULT 0
);
-- the ways each cell's download returned (a way crossing two cells is in both)
CREATE TABLE IF NOT EXISTS road_cell_ways (
	cell TEXT NOT NULL,
	osm_way_id INTEGER NOT NULL,
	PRIMARY KEY (cell, osm_way_id)
);
CREATE INDEX IF NOT EXISTS road_cell_ways_way ON road_cell_ways(osm_way_id);
-- what the weekly downloads found changed in OpenStreetMap
CREATE TABLE IF NOT EXISTS road_changes (
	id INTEGER PRIMARY KEY,
	date_ms REAL NOT NULL,
	cell TEXT NOT NULL,
	osm_way_id INTEGER NOT NULL,
	-- added, removed, geometry (nodes or positions), tags
	kind TEXT NOT NULL,
	name TEXT NOT NULL,
	-- JSON [light id, ...]: the lights standing on the way, marked to be checked
	light_ids TEXT NOT NULL
);
-- cached rhythm estimate of a light (JSON), recomputed when new events arrive
CREATE TABLE IF NOT EXISTS rhythms (
	light_id INTEGER PRIMARY KEY REFERENCES lights(id),
	event_count INTEGER NOT NULL,
	computed_ms REAL NOT NULL,
	data TEXT NOT NULL
);
"""


@dataclass
class LightRow:
	id: int
	osm_node_id: int
	lat: float
	lon: float
	approach_bearing: float
	intersection_id: int
	approach_path: list[tuple[float, float]]
	# OSM way of the approach (see Road in the protocol), {} when unknown
	road: dict


@dataclass
class RoadRow:
	"""A drivable OSM way: its nodes, their positions, and the tags that matter."""

	osm_way_id: int
	nodes: list[int]
	points: list[tuple[float, float]]
	tags: dict

	@property
	def name(self) -> str:
		return str(self.tags.get("name", "") or self.tags.get("ref", ""))


@dataclass
class RoadChange:
	osm_way_id: int
	# added, removed, geometry, tags
	kind: str
	name: str
	# the change may move the lights on the way (they get a review reason)
	placement: bool
	light_ids: list[int] = field(default_factory=list)


@dataclass
class EventRow:
	light_id: int
	date_ms: float
	type: int
	user_id: str


def _encode_path(path: list[tuple[float, float]] | None) -> str:
	return json.dumps([[round(lat, 6), round(lon, 6)] for lat, lon in path], separators=(",", ":")) if path else ""


def _encode_road(road: dict | None) -> str:
	return json.dumps(road, separators=(",", ":"), ensure_ascii=False) if road else ""


def _light_row(row: tuple) -> LightRow:
	*fields, path, road = row
	return LightRow(*fields, [(lat, lon) for lat, lon in json.loads(path)] if path else [], json.loads(road) if road else {})


def now_ms() -> float:
	return time.time() * 1000


class Database:
	"""Thread-safe access: one sqlite connection per thread."""

	def __init__(self, path: str | Path):
		self.path = str(path)
		if self.path != ":memory:":
			Path(self.path).parent.mkdir(parents=True, exist_ok=True)
		self._local = threading.local()
		self._memory_connection: sqlite3.Connection | None = None
		self._connections: list[sqlite3.Connection] = []
		self._lock = threading.Lock()
		self._migrate()

	def _migrate(self) -> None:
		with self.connection() as c:
			c.executescript(SCHEMA)
			# Databases created before the approach paths
			columns = {row[1] for row in c.execute("PRAGMA table_info(lights)")}
			if "approach_path" not in columns:
				c.execute("ALTER TABLE lights ADD COLUMN approach_path TEXT NOT NULL DEFAULT ''")
			if "manual" not in columns:
				c.execute("ALTER TABLE lights ADD COLUMN manual INTEGER NOT NULL DEFAULT 0")
			if "road" not in columns:
				c.execute("ALTER TABLE lights ADD COLUMN road TEXT NOT NULL DEFAULT ''")
			if "deleted" not in columns:
				c.execute("ALTER TABLE lights ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0")
			if "review" not in columns:
				c.execute("ALTER TABLE lights ADD COLUMN review TEXT NOT NULL DEFAULT ''")
			# The roads of the import area, replaced by the roads downloaded by cells
			c.execute("DROP TABLE IF EXISTS speed_roads")

	def connection(self) -> sqlite3.Connection:
		if self.path == ":memory:":
			# A single shared connection, otherwise every thread gets an empty database
			if self._memory_connection is None:
				self._memory_connection = sqlite3.connect(":memory:", check_same_thread=False)
			return self._memory_connection
		c = getattr(self._local, "connection", None)
		if c is None:
			c = sqlite3.connect(self.path, timeout=10, check_same_thread=False)
			c.execute("PRAGMA journal_mode=WAL")
			c.execute("PRAGMA foreign_keys=ON")
			self._local.connection = c
			with self._lock:
				self._connections.append(c)
		return c

	def release(self) -> None:
		"""Closes the connection of the current thread (the HTTP server uses one thread per request)."""
		c = getattr(self._local, "connection", None)
		if c is None:
			return
		self._local.connection = None
		with self._lock:
			if c in self._connections:
				self._connections.remove(c)
		c.close()

	def close(self) -> None:
		"""Closes every connection opened by any thread."""
		with self._lock:
			for c in self._connections:
				c.close()
			self._connections.clear()
		if self._memory_connection is not None:
			self._memory_connection.close()
			self._memory_connection = None
		self._local = threading.local()

	# ------------------------------------------------------------ whole database (admin)

	def export_bytes(self) -> bytes:
		"""A consistent copy of the whole database, as the bytes of a .sqlite file."""
		memory = sqlite3.connect(":memory:")
		try:
			self.connection().backup(memory)
			return memory.serialize()
		finally:
			memory.close()

	def restore_bytes(self, data: bytes) -> None:
		"""Replaces the whole content of the database by the .sqlite file `data`, in one
		transaction (the requests running meanwhile see either the old or the new content).
		Raises ValueError, without any change, when `data` is not an OpenLights database."""
		if not data.startswith(b"SQLite format 3\0") or len(data) < 100:
			raise ValueError("not a SQLite database")
		# A WAL database (header bytes 18-19 = 2) cannot be opened in memory: rollback mode (1)
		data = data[:18] + b"\x01\x01" + data[20:]
		source = sqlite3.connect(":memory:")
		try:
			try:
				source.deserialize(data)
				check = source.execute("PRAGMA integrity_check").fetchone()[0]
				tables = {row[0] for row in source.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
			except sqlite3.DatabaseError as error:
				raise ValueError(f"not a SQLite database: {error}") from error
			if check != "ok":
				raise ValueError(f"corrupted database: {check}")
			missing = {"meta", "lights", "events"} - tables
			if missing:
				raise ValueError(f"not an OpenLights database (no table {', '.join(sorted(missing))})")
			source.backup(self.connection())
		finally:
			source.close()
		# A database saved by an older server gets the newer columns
		self._migrate()

	# ------------------------------------------------------------ roads (by cells, see roads.py)

	def road_cell(self, cell: str) -> tuple[float, float] | None:
		"""(last download, last failure) of a cell, in seconds; None when never asked."""
		return self.connection().execute("SELECT fetched, failed FROM road_cells WHERE cell = ?", (cell,)).fetchone()

	def road_cell_failed(self, cell: str, date: float) -> None:
		with self.connection() as c:
			c.execute("INSERT INTO road_cells(cell, failed) VALUES (?, ?) ON CONFLICT(cell) DO UPDATE SET failed = excluded.failed", (cell, date))

	def stale_road_cells(self, before: float, limit: int) -> list[str]:
		"""The downloaded cells whose last download is older than `before`, oldest first."""
		rows = self.connection().execute(
			"SELECT cell FROM road_cells WHERE fetched > 0 AND fetched < ? ORDER BY fetched LIMIT ?", (before, limit)
		)
		return [row[0] for row in rows]

	def count_road_cells(self) -> int:
		return self.connection().execute("SELECT COUNT(*) FROM road_cells WHERE fetched > 0").fetchone()[0]

	def count_roads(self) -> int:
		return self.connection().execute("SELECT COUNT(*) FROM roads").fetchone()[0]

	def store_road_cell(self, cell: str, ways: list[RoadRow], date: float) -> list[RoadChange]:
		"""Stores the ways a cell's download returned, in one transaction, and returns what
		changed since its previous download (nothing the first time). A way no cell returns
		any more is removed. The lights standing on a way that moved, disappeared or changed
		its direction get a review reason."""
		c = self.connection()
		changes: list[RoadChange] = []
		with c:
			row = c.execute("SELECT fetched FROM road_cells WHERE cell = ?", (cell,)).fetchone()
			known = bool(row and row[0] > 0)
			before = {r[0] for r in c.execute("SELECT osm_way_id FROM road_cell_ways WHERE cell = ?", (cell,))}
			after = {way.osm_way_id for way in ways}
			for way in ways:
				old = c.execute("SELECT nodes, points, tags FROM roads WHERE osm_way_id = ?", (way.osm_way_id,)).fetchone()
				nodes, points, tags = json.dumps(way.nodes), _encode_path(way.points), _encode_road(way.tags) or "{}"
				if old is None:
					if known:
						changes.append(RoadChange(way.osm_way_id, "added", way.name, False))
				elif (old[0], old[1]) != (nodes, points):
					changes.append(RoadChange(way.osm_way_id, "geometry", way.name, True))
				elif old[2] != tags:
					old_tags = json.loads(old[2])
					placement = any(old_tags.get(k, "") != way.tags.get(k, "") for k in ("oneway", "junction", "highway"))
					changes.append(RoadChange(way.osm_way_id, "tags", way.name, placement))
				lats, lons = [p[0] for p in way.points], [p[1] for p in way.points]
				c.execute(
					"INSERT OR REPLACE INTO roads VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					(way.osm_way_id, min(lats), min(lons), max(lats), max(lons), nodes, points, tags),
				)
				c.execute("INSERT OR IGNORE INTO road_cell_ways(cell, osm_way_id) VALUES (?, ?)", (cell, way.osm_way_id))
			for way_id in before - after:
				c.execute("DELETE FROM road_cell_ways WHERE cell = ? AND osm_way_id = ?", (cell, way_id))
				if c.execute("SELECT 1 FROM road_cell_ways WHERE osm_way_id = ?", (way_id,)).fetchone() is None:
					old = c.execute("SELECT tags FROM roads WHERE osm_way_id = ?", (way_id,)).fetchone()
					tags = json.loads(old[0]) if old else {}
					changes.append(RoadChange(way_id, "removed", tags.get("name", "") or tags.get("ref", ""), True))
					c.execute("DELETE FROM roads WHERE osm_way_id = ?", (way_id,))
			c.execute(
				"INSERT INTO road_cells(cell, fetched, failed) VALUES (?, ?, 0) ON CONFLICT(cell) DO UPDATE SET fetched = excluded.fetched, failed = 0",
				(cell, date),
			)
			day = time.strftime("%Y-%m-%d", time.gmtime(date))
			for change in changes:
				if change.placement:
					rows = c.execute(
						"SELECT id FROM lights WHERE deleted = 0 AND road != '' AND json_extract(road, '$.way_id') = ?", (change.osm_way_id,)
					).fetchall()
					change.light_ids = [r[0] for r in rows]
					what = {"removed": "was removed", "geometry": "was redrawn", "tags": "changed its direction"}[change.kind]
					reason = f"its road {change.name or change.osm_way_id} (way {change.osm_way_id}) {what} in OpenStreetMap ({day})"
					c.executemany("UPDATE lights SET review = ? WHERE id = ?", [(reason, light_id) for light_id in change.light_ids])
				c.execute(
					"INSERT INTO road_changes(date_ms, cell, osm_way_id, kind, name, light_ids) VALUES (?, ?, ?, ?, ?, ?)",
					(date * 1000, cell, change.osm_way_id, change.kind, change.name, json.dumps(change.light_ids)),
				)
		return changes

	def roads_in_bbox(self, south: float, west: float, north: float, east: float) -> list[RoadRow]:
		"""The stored roads crossing the box (by their bounding box)."""
		rows = self.connection().execute(
			"SELECT osm_way_id, nodes, points, tags FROM roads WHERE south <= ? AND north >= ? AND west <= ? AND east >= ?",
			(north, south, east, west),
		).fetchall()
		return [RoadRow(way_id, json.loads(nodes), [(lat, lon) for lat, lon in json.loads(points)], json.loads(tags)) for way_id, nodes, points, tags in rows]

	def road_changes(self, limit: int) -> list[tuple[float, str, int, str, str, list[int]]]:
		"""The most recent (date_ms, cell, way id, kind, name, light ids) found by the weekly downloads."""
		rows = self.connection().execute(
			"SELECT date_ms, cell, osm_way_id, kind, name, light_ids FROM road_changes ORDER BY id DESC LIMIT ?", (limit,)
		).fetchall()
		return [(*row[:5], json.loads(row[5])) for row in rows]

	def lights_to_review(self) -> list[tuple[int, float, float, str]]:
		"""(id, lat, lon, reason) of the lights an admin should check."""
		return self.connection().execute("SELECT id, lat, lon, review FROM lights WHERE deleted = 0 AND review != '' ORDER BY id").fetchall()

	# ------------------------------------------------------------ meta

	def get_meta(self, key: str) -> str | None:
		row = self.connection().execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
		return row[0] if row else None

	def set_meta(self, key: str, value: str) -> None:
		with self.connection() as c:
			c.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (key, value))

	# ------------------------------------------------------------ lights

	def count_lights(self) -> int:
		return self.connection().execute("SELECT COUNT(*) FROM lights WHERE deleted = 0").fetchone()[0]

	def count_events(self) -> int:
		return self.connection().execute("SELECT COUNT(*) FROM events").fetchone()[0]

	def upsert_light(
		self, osm_node_id: int, lat: float, lon: float, approach_bearing: float,
		approach_path: list[tuple[float, float]] | None = None, road: dict | None = None,
	) -> int:
		"""Inserts a light if it does not exist yet; returns its id (stable across imports).
		A light an admin created or moved keeps its position."""
		key = -1 if approach_bearing < 0 else round(approach_bearing) % 360
		path = _encode_path(approach_path)
		c = self.connection()
		row = c.execute(
			"SELECT id FROM lights WHERE osm_node_id = ? AND approach_key = ?", (osm_node_id, key)
		).fetchone()
		if row:
			c.execute(
				"UPDATE lights SET lat = ?, lon = ?, approach_path = ?, road = ? WHERE id = ? AND manual = 0",
				(lat, lon, path, _encode_road(road), row[0]),
			)
			return row[0]
		cursor = c.execute(
			"INSERT INTO lights(osm_node_id, lat, lon, approach_bearing, approach_key, approach_path, road) VALUES (?, ?, ?, ?, ?, ?, ?)",
			(osm_node_id, lat, lon, approach_bearing, key, path, _encode_road(road)),
		)
		return int(cursor.lastrowid or 0)

	def create_light(
		self, lat: float, lon: float, approach_bearing: float, approach_path: list[tuple[float, float]], road: dict | None = None
	) -> int:
		"""A light placed by an admin. It has no OSM node: its osm_node_id is negative."""
		c = self.connection()
		with c:
			lowest = c.execute("SELECT MIN(osm_node_id) FROM lights").fetchone()[0]
			node_id = min(-1, (lowest or 0) - 1)
			cursor = c.execute(
				"INSERT INTO lights(osm_node_id, lat, lon, approach_bearing, approach_key, approach_path, road, manual) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
				(node_id, lat, lon, approach_bearing, round(approach_bearing) % 360, _encode_path(approach_path), _encode_road(road)),
			)
		return int(cursor.lastrowid or 0)

	def move_light(
		self, light_id: int, lat: float, lon: float, approach_bearing: float, approach_path: list[tuple[float, float]], road: dict | None = None
	) -> None:
		"""Moves a light (admin). Its events and its identity across imports (osm_node_id,
		approach_key) are kept; it leaves its intersection (assign_intersections gives it one)."""
		with self.connection() as c:
			c.execute(
				"UPDATE lights SET lat = ?, lon = ?, approach_bearing = ?, approach_path = ?, road = ?, manual = 1, review = '', intersection_id = NULL WHERE id = ?",
				(lat, lon, approach_bearing, _encode_path(approach_path), _encode_road(road), light_id),
			)

	def clear_review(self, light_id: int) -> None:
		with self.connection() as c:
			c.execute("UPDATE lights SET review = '' WHERE id = ?", (light_id,))

	def delete_light(self, light_id: int) -> None:
		"""Deletes a light (admin): it is hidden, its events are kept. It is marked manual so an
		OSM import leaves it deleted, and it leaves its intersection."""
		with self.connection() as c:
			c.execute("UPDATE lights SET deleted = 1, manual = 1, intersection_id = NULL WHERE id = ?", (light_id,))

	def lights_in_bbox(self, south: float, west: float, north: float, east: float) -> list[LightRow]:
		rows = self.connection().execute(
			"SELECT id, osm_node_id, lat, lon, approach_bearing, COALESCE(intersection_id, 0), approach_path, road FROM lights "
			"WHERE deleted = 0 AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
			(south, north, west, east),
		).fetchall()
		return [_light_row(row) for row in rows]

	def lights_by_ids(self, ids: list[int]) -> list[LightRow]:
		if not ids:
			return []
		marks = ",".join("?" * len(ids))
		rows = self.connection().execute(
			"SELECT id, osm_node_id, lat, lon, approach_bearing, COALESCE(intersection_id, 0), approach_path, road "
			f"FROM lights WHERE deleted = 0 AND id IN ({marks})",
			ids,
		).fetchall()
		return [_light_row(row) for row in rows]

	def light_exists(self, light_id: int) -> bool:
		return self.connection().execute("SELECT 1 FROM lights WHERE id = ? AND deleted = 0", (light_id,)).fetchone() is not None

	def light_deleted(self, light_id: int) -> bool:
		return self.connection().execute("SELECT 1 FROM lights WHERE id = ? AND deleted = 1", (light_id,)).fetchone() is not None

	def lights_in_circle(self, lat: float, lon: float, radius: float) -> list[LightRow]:
		south, west, north, east = geo.bbox_around([(lat, lon)], radius)
		return [
			light
			for light in self.lights_in_bbox(south, west, north, east)
			if geo.haversine(lat, lon, light.lat, light.lon) <= radius
		]

	def lights_in_corridor(self, points: list[tuple[float, float]], width: float) -> list[LightRow]:
		if len(points) == 1:
			return self.lights_in_circle(points[0][0], points[0][1], width)
		south, west, north, east = geo.bbox_around(points, width)
		segments = list(zip(points, points[1:]))
		return [
			light
			for light in self.lights_in_bbox(south, west, north, east)
			if any(geo.distance_to_segment(light.lat, light.lon, a, b) <= width for a, b in segments)
		]

	# ------------------------------------------------------------ intersections

	def assign_intersections(self, cluster_m: float) -> int:
		"""Gives an intersection to every light that has none. Returns the number of created intersections."""
		c = self.connection()
		created = 0
		centers: dict[int, tuple[float, float]] = {
			row[0]: (row[1], row[2]) for row in c.execute("SELECT id, lat, lon FROM intersections")
		}
		# Grid hashing: cells of ~cluster_m so only neighbor cells are compared
		cell = cluster_m / 111_000

		def key(lat: float, lon: float) -> tuple[int, int]:
			return int(lat // cell), int(lon // cell)

		grid: dict[tuple[int, int], list[int]] = {}
		for iid, (lat, lon) in centers.items():
			grid.setdefault(key(lat, lon), []).append(iid)

		orphans = c.execute("SELECT id, lat, lon FROM lights WHERE intersection_id IS NULL AND deleted = 0 ORDER BY id").fetchall()
		for light_id, lat, lon in orphans:
			ki, kj = key(lat, lon)
			best, best_d = None, cluster_m
			for di in (-1, 0, 1):
				for dj in (-1, 0, 1):
					for iid in grid.get((ki + di, kj + dj), []):
						d = geo.haversine(lat, lon, *centers[iid])
						if d <= best_d:
							best, best_d = iid, d
			if best is None:
				best = int(c.execute("INSERT INTO intersections(lat, lon) VALUES (?, ?)", (lat, lon)).lastrowid or 0)
				centers[best] = (lat, lon)
				grid.setdefault((ki, kj), []).append(best)
				created += 1
			c.execute("UPDATE lights SET intersection_id = ? WHERE id = ?", (best, light_id))
		c.commit()
		return created

	def intersections_by_ids(self, ids: list[int]) -> list[tuple[int, float, float]]:
		if not ids:
			return []
		marks = ",".join("?" * len(ids))
		return self.connection().execute(
			f"SELECT id, lat, lon FROM intersections WHERE id IN ({marks})", ids
		).fetchall()

	def intersection_exists(self, intersection_id: int) -> bool:
		return (
			self.connection().execute("SELECT 1 FROM intersections WHERE id = ?", (intersection_id,)).fetchone()
			is not None
		)

	def intersection_light_ids(self, intersection_id: int) -> set[int]:
		rows = self.connection().execute("SELECT id FROM lights WHERE intersection_id = ? AND deleted = 0", (intersection_id,))
		return {row[0] for row in rows}

	# ------------------------------------------------------------ events

	def add_events(self, events: list[EventRow]) -> int:
		"""Stores events, ignoring duplicates. Returns the number of new events."""
		received = now_ms()
		c = self.connection()
		before = c.total_changes
		with c:
			c.executemany(
				"INSERT OR IGNORE INTO events(light_id, date_ms, type, user_id, received_ms) VALUES (?, ?, ?, ?, ?)",
				[(e.light_id, e.date_ms, e.type, e.user_id, received) for e in events],
			)
		return c.total_changes - before

	def recent_events(self, light_id: int, limit: int) -> list[EventRow]:
		rows = self.connection().execute(
			"SELECT light_id, date_ms, type, user_id FROM events WHERE light_id = ? ORDER BY date_ms DESC LIMIT ?",
			(light_id, limit),
		).fetchall()
		return [EventRow(*row) for row in reversed(rows)]

	def light_history(self, light_id: int, since_ms: float) -> list[tuple[float, int, str]]:
		"""Every (date_ms, type, user_id) of a light since `since_ms`, sorted by date."""
		return self.connection().execute(
			"SELECT date_ms, type, user_id FROM events WHERE light_id = ? AND date_ms >= ? ORDER BY date_ms",
			(light_id, since_ms),
		).fetchall()

	def get_rhythm(self, light_id: int) -> tuple[int, float, str] | None:
		"""(event_count, computed_ms, JSON data) of the cached rhythm of a light."""
		return self.connection().execute(
			"SELECT event_count, computed_ms, data FROM rhythms WHERE light_id = ?", (light_id,)
		).fetchone()

	def set_rhythm(self, light_id: int, event_count: int, computed_ms: float, data: str) -> None:
		with self.connection() as c:
			c.execute(
				"INSERT OR REPLACE INTO rhythms(light_id, event_count, computed_ms, data) VALUES (?, ?, ?, ?)",
				(light_id, event_count, computed_ms, data),
			)

	def delete_rhythms(self, light_ids: list[int]) -> None:
		with self.connection() as c:
			c.executemany("DELETE FROM rhythms WHERE light_id = ?", [(lid,) for lid in light_ids])

	def count_light_events(self, light_id: int) -> int:
		return self.connection().execute("SELECT COUNT(*) FROM events WHERE light_id = ?", (light_id,)).fetchone()[0]

	def user_events(self, user_id: str, limit: int) -> tuple[list[EventRow], int]:
		c = self.connection()
		rows = c.execute(
			"SELECT light_id, date_ms, type, user_id FROM events WHERE user_id = ? ORDER BY date_ms DESC LIMIT ?",
			(user_id, limit),
		).fetchall()
		total = c.execute("SELECT COUNT(*) FROM events WHERE user_id = ?", (user_id,)).fetchone()[0]
		return [EventRow(*row) for row in rows], total

	# ------------------------------------------------------------ groups, phases, outages

	def add_group(self, light_ids: list[int], user_id: str, date_ms: float) -> int:
		c = self.connection()
		with c:
			gid = int(c.execute("INSERT INTO sync_groups(user_id, date_ms) VALUES (?, ?)", (user_id, date_ms)).lastrowid or 0)
			c.executemany(
				"INSERT OR IGNORE INTO sync_group_lights(group_id, light_id) VALUES (?, ?)",
				[(gid, lid) for lid in light_ids],
			)
		return gid

	def groups_of_lights(self, light_ids: list[int]) -> list[tuple[int, list[int], str, float]]:
		if not light_ids:
			return []
		c = self.connection()
		marks = ",".join("?" * len(light_ids))
		group_ids = [
			row[0]
			for row in c.execute(f"SELECT DISTINCT group_id FROM sync_group_lights WHERE light_id IN ({marks})", light_ids)
		]
		result = []
		for gid in group_ids:
			user_id, date_ms = c.execute("SELECT user_id, date_ms FROM sync_groups WHERE id = ?", (gid,)).fetchone()
			members = [row[0] for row in c.execute("SELECT light_id FROM sync_group_lights WHERE group_id = ?", (gid,))]
			result.append((gid, members, user_id, date_ms))
		return result

	def add_phase_order(self, intersection_id: int, phases: list[list[int]], user_id: str, date_ms: float) -> int:
		with self.connection() as c:
			return int(
				c.execute(
					"INSERT INTO phase_orders(intersection_id, phases, user_id, date_ms) VALUES (?, ?, ?, ?)",
					(intersection_id, json.dumps(phases), user_id, date_ms),
				).lastrowid
				or 0
			)

	def latest_phase_order(self, intersection_id: int) -> tuple[list[list[int]], str, float] | None:
		row = self.connection().execute(
			"SELECT phases, user_id, date_ms FROM phase_orders WHERE intersection_id = ? ORDER BY date_ms DESC LIMIT 1",
			(intersection_id,),
		).fetchone()
		return (json.loads(row[0]), row[1], row[2]) if row else None

	def add_outage(self, light_id: int, kind: int, user_id: str, date_ms: float) -> int:
		with self.connection() as c:
			return int(
				c.execute(
					"INSERT INTO outages(light_id, kind, user_id, date_ms) VALUES (?, ?, ?, ?)",
					(light_id, kind, user_id, date_ms),
				).lastrowid
				or 0
			)

	def open_outages(self, light_id: int) -> list[tuple[int, int, str, float]]:
		return self.connection().execute(
			"SELECT light_id, kind, user_id, date_ms FROM outages WHERE light_id = ? AND resolved = 0 ORDER BY date_ms",
			(light_id,),
		).fetchall()

	def resolve_outages(self, light_id: int) -> None:
		with self.connection() as c:
			c.execute("UPDATE outages SET resolved = 1 WHERE light_id = ?", (light_id,))
