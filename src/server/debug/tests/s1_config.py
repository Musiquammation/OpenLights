"""Section 1: configuration and geodesy."""

import tempfile
import unittest
from pathlib import Path

from server import geo
from server.config import apply_env_overrides, load_config, parse_env


ENV = """
# comment
# SHARED
PORT=9000
TIME_SPEED=2.5
MAX_INTERSECTION_RADIUS=250

# SERVER
DB_PATH=data/test.sqlite
OSM_IMPORT_BBOX=1,2,3,4
OSM_MOTORWAY_BBOX=5,6,7,8

# CLIENT
GPS_DOTS_STARTPOS=48.1,2.2
SERVER_URL="http://x:1"
"""


class ConfigTest(unittest.TestCase):
	def test_sections(self):
		env = parse_env(ENV)
		self.assertEqual(env["SHARED"]["PORT"], 9000)
		self.assertEqual(env["SHARED"]["TIME_SPEED"], 2.5)
		self.assertEqual(env["SERVER"]["OSM_IMPORT_BBOX"], "1,2,3,4")
		self.assertEqual(env["CLIENT"]["SERVER_URL"], "http://x:1")
		self.assertNotIn("PORT", env["SERVER"])

	def test_load_config(self):
		with tempfile.TemporaryDirectory() as directory:
			path = Path(directory) / ".env"
			path.write_text(ENV)
			cfg = load_config(path)
		self.assertEqual(cfg.port, 9000)
		self.assertEqual(cfg.time_speed, 2.5)
		self.assertEqual(cfg.max_intersection_radius, 250)
		self.assertEqual(cfg.osm_import_bbox, (1, 2, 3, 4))
		self.assertEqual(cfg.osm_motorway_bbox, (5, 6, 7, 8))
		self.assertEqual(cfg.dots_start, (48.1, 2.2))
		self.assertTrue(str(cfg.db_path).endswith("data/test.sqlite"))

	def test_env_overrides(self):
		env = apply_env_overrides(parse_env(ENV), {
			"PORT": "9100", "EVENTS_PER_LIGHT": "12", "ADMIN_KEY": "secret",
			"OSM_MOTORWAY_BBOX": "", "SERVER_URL": "http://ignored", "GPS_DOTS_STARTPOS": "1,1",
		})
		self.assertEqual(env["SHARED"]["PORT"], 9100)
		self.assertEqual(env["SERVER"]["EVENTS_PER_LIGHT"], 12)
		self.assertEqual(env["SERVER"]["ADMIN_KEY"], "secret")
		self.assertEqual(env["SERVER"]["OSM_MOTORWAY_BBOX"], "")
		# CLIENT keys are not read from the environment
		self.assertEqual(env["CLIENT"]["SERVER_URL"], "http://x:1")
		self.assertEqual(env["CLIENT"]["GPS_DOTS_STARTPOS"], "48.1,2.2")

	def test_repository_env_files(self):
		root = Path(__file__).resolve().parents[4]
		for name in (".env.example",):
			cfg = load_config(root / name)
			self.assertGreater(cfg.port, 0)


class GeoTest(unittest.TestCase):
	def test_haversine(self):
		# 0.001 degree of latitude is ~111 m
		self.assertAlmostEqual(geo.haversine(48.0, 2.0, 48.001, 2.0), 111.2, delta=0.5)

	def test_bearing(self):
		self.assertAlmostEqual(geo.bearing(48.0, 2.0, 48.1, 2.0), 0, delta=0.1)
		self.assertAlmostEqual(geo.bearing(48.0, 2.0, 48.0, 2.1), 90, delta=0.1)
		self.assertEqual(geo.angle_diff(350, 10), 20)

	def test_segment_distance(self):
		d = geo.distance_to_segment(48.0005, 2.0005, (48.0, 2.0), (48.0, 2.001))
		self.assertAlmostEqual(d, 55.6, delta=0.5)

	def test_truncate(self):
		points = [(48.0, 2.0), (48.01, 2.0), (48.02, 2.0)]
		truncated = geo.truncate_polyline(points, 1500)
		self.assertAlmostEqual(geo.polyline_length(truncated), 1500, delta=1)


if __name__ == "__main__":
	unittest.main()
