"""Section 3: database and OSM import."""

import tempfile
import threading
import unittest
from pathlib import Path

from server import geo
from server.config import Config
from server.db import Database, EventRow
from server import importer
from server import roads
from server.importer import extract_approaches, extract_lights, import_data, overpass_query, parse_maxspeed, speed_limits
from server.debug.fixtures import LAT, LON, OVERPASS, USER, overpass_in_box


class ImportTest(unittest.TestCase):
	def test_query_by_area_or_bbox(self):
		by_area = overpass_query((1, 2, 3, 4), "Maisons-Alfort")
		self.assertIn('["name"="Maisons-Alfort"]', by_area)
		self.assertIn("(area.zone)", by_area)
		self.assertIn("(1,2,3,4)", overpass_query((1, 2, 3, 4)))
		self.assertNotIn('"evil', overpass_query((1, 2, 3, 4), 'a"evil'))

	def test_approaches(self):
		approaches = {node_id: bearings for node_id, _, _, bearings in extract_approaches(OVERPASS)}
		self.assertEqual(len(approaches[1]), 4)  # two-way crossing
		for expected in (0, 90, 180, 270):
			self.assertTrue(any(geo.angle_diff(b, expected) < 1 for b in approaches[1]), expected)
		self.assertEqual(len(approaches[2]), 1)  # oneway west -> east: traffic heading east
		self.assertAlmostEqual(approaches[2][0], 90, delta=1)
		self.assertEqual(len(approaches[3]), 1)  # direction=forward
		self.assertAlmostEqual(approaches[3][0], 90, delta=1)
		self.assertEqual(approaches[4], [-1.0])  # no way

	def test_approach_paths(self):
		lights = {node_id: found for node_id, _, _, found in extract_lights(OVERPASS)}
		for b, path, _road in lights[1]:
			self.assertEqual(path[0], (LAT, LON))  # starts at the light
			self.assertEqual(len(path), 2)  # the ways stop at the neighbor nodes
			# the traffic comes from path[1] towards the light
			self.assertLess(geo.angle_diff(geo.bearing(*path[1], *path[0]), b), 1)
		self.assertEqual(lights[4], [(-1.0, [], {})])

	def test_maxspeed(self):
		self.assertEqual([parse_maxspeed(v) for v in ("50", "30 mph", "FR:urban", "FR:zone30", "none", "", "70;50")], [50, 48, 50, 30, 0, 0, 70])

	def test_speed_limits(self):
		self.assertEqual(parse_maxspeed("FR:30"), 30)
		self.assertEqual(speed_limits({"maxspeed": "50"}), (50, 50))
		self.assertEqual(speed_limits({"maxspeed": "50", "maxspeed:backward": "30"}), (50, 30))
		self.assertEqual(speed_limits({"maxspeed:forward": "70"}), (70, 0))
		# no maxspeed: the zone tags, then the class of the way
		self.assertEqual(speed_limits({"zone:maxspeed": "FR:30"}), (30, 30))
		self.assertEqual(speed_limits({"maxspeed:type": "FR:urban"}), (50, 50))
		self.assertEqual(speed_limits({"source:maxspeed": "sign", "zone:traffic": "FR:rural"}), (80, 80))
		self.assertEqual(speed_limits({"highway": "living_street"}), (20, 20))
		self.assertEqual(speed_limits({"highway": "residential", "maxspeed": "signals"}), (0, 0))

	def test_road_is_stored(self):
		db = Database(":memory:")
		light_id = db.upsert_light(9, 48.85, 2.35, 90, [], {"way_id": 7, "name": "Rue X", "ref": "", "highway": "residential", "maxspeed": 30, "oneway": False, "lanes": 2})
		self.assertEqual(db.lights_by_ids([light_id])[0].road["name"], "Rue X")
		db.upsert_light(9, 48.85, 2.35, 90, [], {"way_id": 7, "name": "Rue Y"})
		self.assertEqual(db.lights_by_ids([light_id])[0].road["name"], "Rue Y")

	def test_approach_path_follows_the_road(self):
		"""The road goes on straight or under the same name, not into a side street."""
		d = 0.001  # ~111 m
		n = lambda i, lat, lon, tags=None: {"type": "node", "id": i, "lat": lat, "lon": lon, **({"tags": tags} if tags else {})}
		data = {"elements": [
			n(1, LAT, LON, {"highway": "traffic_signals"}),
			n(2, LAT - d, LON), n(3, LAT - 2 * d, LON + d * 0.3), n(4, LAT - 3 * d, LON + d * 1.6),
			n(5, LAT - 2 * d, LON - 2 * d),  # side street, sharp turn
			n(6, LAT - 2.5 * d, LON),  # straight on, other name
			{"type": "way", "id": 1, "nodes": [2, 1], "tags": {"highway": "primary", "name": "Main", "oneway": "yes"}},
			{"type": "way", "id": 2, "nodes": [3, 2], "tags": {"highway": "primary", "name": "Main", "oneway": "yes"}},
			{"type": "way", "id": 3, "nodes": [4, 3], "tags": {"highway": "primary", "name": "Main", "oneway": "yes"}},
			{"type": "way", "id": 4, "nodes": [5, 2], "tags": {"highway": "residential", "name": "Side"}},
			{"type": "way", "id": 5, "nodes": [6, 3], "tags": {"highway": "residential", "name": "Other"}},
		]}
		(b, path, road), = dict((i, f) for i, _, _, f in extract_lights(data))[1]
		self.assertLess(geo.angle_diff(b, 0), 1)
		# The light stands on the way of its approach
		self.assertEqual(road, {"way_id": 1, "name": "Main", "ref": "", "highway": "primary", "maxspeed": 0, "oneway": True, "lanes": 0})
		# 1 <- 2 <- 3 (Main, 17 degrees) <- 4 (Main again, a sharper turn than "Other" but the same name)
		self.assertEqual(path, [(LAT, LON), (LAT - d, LON), (LAT - 2 * d, LON + d * 0.3), (LAT - 3 * d, LON + d * 1.6)])

	def test_older_imports_are_redone(self):
		with tempfile.TemporaryDirectory() as directory:
			db = Database(Path(directory) / "db.sqlite")
			self.assertTrue(importer.needs_import(db))  # empty
			import_data(db, Config(), OVERPASS)
			self.assertTrue(importer.needs_import(db))  # imported before the version was stored
			db.set_meta("import_version", str(importer.IMPORT_VERSION))
			self.assertFalse(importer.needs_import(db))
			db.close()

	def test_old_databases_get_the_path_column(self):
		import sqlite3
		with tempfile.TemporaryDirectory() as directory:
			path = Path(directory) / "old.sqlite"
			c = sqlite3.connect(path)
			c.execute(
				"CREATE TABLE lights (id INTEGER PRIMARY KEY, osm_node_id INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, "
				"approach_bearing REAL NOT NULL, approach_key INTEGER NOT NULL, intersection_id INTEGER, UNIQUE (osm_node_id, approach_key))"
			)
			c.execute("INSERT INTO lights VALUES (1, 5, 48.85, 2.35, 90, 90, NULL)")
			c.commit()
			c.close()
			db = Database(path)
			self.assertEqual(db.lights_by_ids([1])[0].approach_path, [])
			db.upsert_light(5, 48.85, 2.35, 90, [(48.85, 2.35), (48.85, 2.349)])
			self.assertEqual(db.lights_by_ids([1])[0].approach_path, [(48.85, 2.35), (48.85, 2.349)])
			db.close()

	def test_import_is_idempotent(self):
		with tempfile.TemporaryDirectory() as directory:
			db = Database(Path(directory) / "db.sqlite")
			cfg = Config()
			import_data(db, cfg, OVERPASS)
			first = db.count_lights()
			ids = sorted(light.id for light in db.lights_in_circle(LAT, LON, 10))
			import_data(db, cfg, OVERPASS)
			self.assertEqual(db.count_lights(), first)
			self.assertEqual(sorted(light.id for light in db.lights_in_circle(LAT, LON, 10)), ids)
			self.assertEqual(first, 7)
			# The 4 approaches of node 1 share one intersection
			self.assertEqual(len({light.intersection_id for light in db.lights_in_circle(LAT, LON, 10)}), 1)
			db.close()


class DatabaseTest(unittest.TestCase):
	def setUp(self):
		self.directory = tempfile.TemporaryDirectory()
		self.db = Database(Path(self.directory.name) / "db.sqlite")
		import_data(self.db, Config(), OVERPASS)
		self.light = self.db.lights_in_circle(LAT, LON, 10)[0]

	def tearDown(self):
		self.db.close()
		self.directory.cleanup()

	def test_events_are_all_kept_and_deduplicated(self):
		events = [EventRow(self.light.id, 1000.0 + i, 1, USER) for i in range(5)]
		self.assertEqual(self.db.add_events(events), 5)
		self.assertEqual(self.db.add_events(events), 0)  # same events sent again
		self.assertEqual(self.db.count_light_events(self.light.id), 5)
		recent = self.db.recent_events(self.light.id, 3)
		self.assertEqual([e.date_ms for e in recent], [1002.0, 1003.0, 1004.0])

	def test_corridor(self):
		points = [(LAT, LON - 0.002), (LAT, LON + 0.002)]
		found = self.db.lights_in_corridor(points, 20)
		self.assertEqual({light.osm_node_id for light in found}, {1})

	def test_groups(self):
		lights = self.db.lights_in_circle(LAT, LON, 10)
		gid = self.db.add_group([lights[0].id, lights[1].id], USER, 5.0)
		groups = self.db.groups_of_lights([lights[0].id])
		self.assertEqual(groups[0][0], gid)
		self.assertEqual(sorted(groups[0][1]), sorted([lights[0].id, lights[1].id]))


class ImportRetryTest(unittest.TestCase):
	def setUp(self):
		self.db = Database(":memory:")
		self.cfg = Config()

	def test_retries_while_the_database_is_empty(self):
		calls = []

		def run(db, cfg):
			calls.append(1)
			if len(calls) < 3:
				raise RuntimeError("overpass busy")
			import_data(db, cfg, OVERPASS)

		self.assertTrue(importer.import_until_done(self.db, self.cfg, threading.Event(), delays=(0,), run=run))
		self.assertEqual(len(calls), 3)
		self.assertGreater(self.db.count_lights(), 0)

	def test_keeps_the_old_lights_when_a_reimport_fails(self):
		import_data(self.db, self.cfg, OVERPASS)
		calls = []

		def run(db, cfg):
			calls.append(1)
			raise RuntimeError("overpass busy")

		self.assertFalse(importer.import_until_done(self.db, self.cfg, threading.Event(), delays=(0,), run=run))
		self.assertEqual(len(calls), 1)

	def test_stops(self):
		stop = threading.Event()

		def run(db, cfg):
			stop.set()
			raise RuntimeError("overpass busy")

		self.assertFalse(importer.import_until_done(self.db, self.cfg, stop, delays=(60,), run=run))


def moved(data, node_id, dlat):
	"""A copy of an Overpass answer where a node moved north by dlat degrees."""
	return {"elements": [{**el, "lat": el["lat"] + dlat} if el["type"] == "node" and el["id"] == node_id else el for el in data["elements"]]}


class RoadsTest(unittest.TestCase):
	"""The roads, by cells (roads.py)."""

	def setUp(self):
		self.db = Database(":memory:")
		import_data(self.db, Config(), OVERPASS)
		self.data = OVERPASS
		self.downloads = []

		def download(_cfg, box):
			self.downloads.append(box)
			if self.data is None:
				raise RuntimeError("busy")
			return overpass_in_box(self.data, box)

		self.store = roads.RoadStore(self.db, Config(), download)

	def tearDown(self):
		self.db.close()

	def test_cells(self):
		# a client asks for a cell with a margin of 0.0002 degree: one cell
		i, j = 4870, 160
		box = (i * roads.CELL_LAT - 0.0002, j * roads.CELL_LON - 0.0002, (i + 1) * roads.CELL_LAT + 0.0002, (j + 1) * roads.CELL_LON + 0.0002)
		self.assertEqual(roads.cells_in_box(box), ["4870:160"])
		s, w, n, e = roads.cell_box("4870:160")
		self.assertAlmostEqual(s, 48.70)
		self.assertAlmostEqual(e, 2.415)
		self.assertEqual(len(roads.cells_in_box((48.701, 2.401, 48.719, 2.419))), 4)
		self.assertIn("motorway", roads.cell_query((1, 2, 3, 4)))
		self.assertIn("(1,2,3,4)", roads.cell_query((1, 2, 3, 4)))

	def test_extract_ways(self):
		ways = {way.osm_way_id: way for way in roads.extract_ways(OVERPASS)}
		self.assertEqual(sorted(ways), [100, 101, 102, 103])  # the footway is no road
		self.assertEqual(ways[100].nodes, [10, 1, 11])
		self.assertEqual(ways[100].points[1], (LAT, LON))
		self.assertEqual(ways[100].tags, {"highway": "primary", "maxspeed": "50"})
		self.assertEqual(speed_limits(ways[101].tags), (30, 30))
		# the stored roads give the same Overpass answer back (the placement reads that)
		again = {way.osm_way_id: way for way in roads.extract_ways(roads.as_overpass(list(ways.values())))}
		self.assertEqual(again, ways)

	def test_downloaded_once(self):
		box = geo.bbox_around([(LAT + 0.01, LON)], 100)  # node 2 (on a cell border: two cells)
		cells = len(roads.cells_in_box(box))
		self.store.ensure(box, now=1000)
		self.assertEqual(len(self.downloads), cells)
		self.assertEqual({road.osm_way_id for road in self.store.roads(box)}, {102})
		self.store.ensure(box, now=2000)
		self.assertEqual(len(self.downloads), cells)
		self.assertEqual(self.db.count_road_cells(), cells)

	def test_failed_download(self):
		self.data = None
		box = geo.bbox_around([(LAT + 0.01, LON)], 100)
		with self.assertRaises(roads.RoadsUnavailable):
			self.store.ensure(box, now=1000)
		# Overpass is not asked again right away
		with self.assertRaises(roads.RoadsUnavailable):
			self.store.ensure(box, now=1000 + roads.RETRY_S / 2)
		self.assertEqual(len(self.downloads), 1)
		self.data = OVERPASS
		self.store.ensure(box, now=1000 + roads.RETRY_S + 1)
		self.assertEqual(self.db.count_road_cells(), len(roads.cells_in_box(box)))

	def test_weekly_changes(self):
		box = geo.bbox_around([(LAT + 0.02, LON)], 100)  # node 3, way 103
		self.store.ensure(box, now=1000)
		light_id = self.db.lights_in_circle(LAT + 0.02, LON, 1)[0].id
		self.assertEqual(self.store.refresh_stale(now=2000), [])  # not a week old yet
		self.assertEqual(self.db.lights_to_review(), [])
		# a week later, node 40 of way 103 moved
		self.data = moved(OVERPASS, 40, 0.0001)
		changes = self.store.refresh_stale(now=1000 + roads.REFRESH_S + 1)
		self.assertEqual([(c.osm_way_id, c.kind, c.light_ids) for c in changes], [(103, "geometry", [light_id])])
		reviews = self.db.lights_to_review()
		self.assertEqual([r[0] for r in reviews], [light_id])
		self.assertIn("redrawn", reviews[0][3])
		self.assertEqual(self.db.road_changes(10)[0][2:5], (103, "geometry", ""))
		# nothing changed since: nothing logged
		self.assertEqual(self.store.refresh_stale(now=1000 + 2 * roads.REFRESH_S + 2), [])
		# moving the light (admin) takes it out of the list
		self.db.move_light(light_id, LAT + 0.02, LON, 90, [])
		self.assertEqual(self.db.lights_to_review(), [])

	def test_removed_and_added(self):
		center = (LAT + 0.01, LON)  # node 2, way 102 (oneway)
		box = geo.bbox_around([center], 100)
		self.store.ensure(box, now=1000)
		light_id = self.db.lights_in_circle(*center, 1)[0].id
		elements = [el for el in OVERPASS["elements"] if el.get("id") != 102 or el["type"] != "way"]
		elements.append({"type": "way", "id": 105, "nodes": [30, 2, 31], "tags": {"highway": "residential", "oneway": "yes", "name": "New"}})
		self.data = {"elements": elements}
		changes = {c.osm_way_id: c for c in self.store.refresh_stale(now=1000 + roads.REFRESH_S + 1)}
		self.assertEqual({k: c.kind for k, c in changes.items()}, {102: "removed", 105: "added"})
		self.assertEqual(changes[102].light_ids, [light_id])
		self.assertEqual({road.osm_way_id for road in self.store.roads(box)}, {105})
		self.assertIn("removed", self.db.lights_to_review()[0][3])
		# its direction changing is a change for the lights too, its name is not
		self.data = {"elements": elements[:-1] + [{**elements[-1], "tags": {"highway": "residential", "name": "New"}}]}
		changes = self.store.refresh_stale(now=1000 + 2 * roads.REFRESH_S + 2)
		self.assertEqual([(c.kind, c.placement) for c in changes], [("tags", True)])

	def test_way_in_two_cells(self):
		# way 101 runs south-north through node 1, which is on a cell border
		cells = roads.cells_in_box(geo.bbox_around([(LAT, LON)], 60))
		self.assertGreater(len(cells), 1)
		self.store.ensure(geo.bbox_around([(LAT, LON)], 60), now=1000)
		# one cell no longer returns it (a download cut at the border): it stays, from the other
		self.db.store_road_cell(cells[0], [], 3000)
		ids = {road.osm_way_id for road in self.db.roads_in_bbox(LAT - 0.001, LON - 0.001, LAT + 0.001, LON + 0.001)}
		self.assertEqual(ids, {100, 101})



if __name__ == "__main__":
	unittest.main()
