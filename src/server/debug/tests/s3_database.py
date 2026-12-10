"""Section 3: database and OSM import."""

import tempfile
import unittest
from pathlib import Path

from server import geo
from server.config import Config
from server.db import Database, EventRow
from server.importer import extract_approaches, import_data, overpass_query
from server.debug.fixtures import LAT, LON, OVERPASS, USER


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


if __name__ == "__main__":
	unittest.main()
