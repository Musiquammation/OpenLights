"""Section 4: protobuf API and HTTP server."""

import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from server import api
from server.config import Config
from server.db import Database
from server.generated import openlights_pb2 as pb
from server.importer import import_data
from server.server import create_server
from server.debug.fixtures import LAT, LON, OTHER_USER, OVERPASS, USER


class ApiTest(unittest.TestCase):
	def setUp(self):
		self.directory = tempfile.TemporaryDirectory()
		self.cfg = Config(max_intersection_radius=300)
		self.db = Database(Path(self.directory.name) / "db.sqlite")
		import_data(self.db, self.cfg, OVERPASS)
		self.ctx = api.Context(self.db, self.cfg)

	def tearDown(self):
		self.db.close()
		self.directory.cleanup()

	def circle(self, radius=30):
		query = pb.LightsQuery()
		query.circle.center.lat, query.circle.center.lon, query.circle.radius_m = LAT, LON, radius
		return api.query_lights(self.ctx, query)

	def test_query_circle(self):
		response = self.circle()
		self.assertEqual(len(response.lights), 4)
		self.assertEqual(len(response.intersections), 1)

	def test_radius_is_capped(self):
		# node 2 is ~1.1 km away: never returned, even when asking 5 km
		self.assertEqual(len(self.circle(5000).lights), 4)

	def test_events_roundtrip(self):
		light_id = self.circle().lights[0].id
		batch = pb.EventBatch()
		for i, kind in enumerate((pb.SG, pb.SO, pb.SR, pb.SG)):
			batch.events.add(light_id=light_id, date_ms=1_000_000 + i * 10_000, type=kind, user_id=USER)
		self.assertEqual(api.post_events(self.ctx, batch).accepted, 4)
		self.assertEqual(api.post_events(self.ctx, batch).accepted, 0)
		light = next(l for l in self.circle().lights if l.id == light_id)
		self.assertEqual(light.total_events, 4)
		self.assertEqual([e.type for e in light.events], [pb.SG, pb.SO, pb.SR, pb.SG])
		mine = api.user_events(self.ctx, pb.UserEventsRequest(user_id=USER))
		self.assertEqual(mine.total, 4)
		self.assertEqual(api.user_events(self.ctx, pb.UserEventsRequest(user_id=OTHER_USER)).total, 0)

	def test_validation(self):
		with self.assertRaises(api.ApiError):
			api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=1, date_ms=5, user_id="bad")]))
		with self.assertRaises(api.ApiError):
			api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=9999, date_ms=5, user_id=USER)]))
		with self.assertRaises(api.ApiError):
			api.post_group(self.ctx, pb.SyncGroup(light_ids=[1], user_id=USER))

	def test_group_partners_are_returned(self):
		near = self.circle().lights[0].id
		far = api.query_lights(self.ctx, pb.LightsQuery(circle=pb.Circle(center=pb.LatLon(lat=LAT + 0.01, lon=LON), radius_m=30))).lights[0].id
		api.post_group(self.ctx, pb.SyncGroup(light_ids=[near, far], user_id=USER))
		response = self.circle()
		self.assertIn(far, [l.id for l in response.lights])
		self.assertEqual(len(response.groups), 1)

	def test_phases(self):
		response = self.circle()
		iid = response.intersections[0].id
		ids = [l.id for l in response.lights]
		order = pb.PhaseOrder(intersection_id=iid, user_id=USER, phases=[pb.Phase(light_ids=ids[:2]), pb.Phase(light_ids=ids[2:])])
		self.assertTrue(api.post_phases(self.ctx, order).ok)
		phases = self.circle().intersections[0].phases[0].phases
		self.assertEqual([list(p.light_ids) for p in phases], [ids[:2], ids[2:]])
		with self.assertRaises(api.ApiError):
			api.post_phases(self.ctx, pb.PhaseOrder(intersection_id=iid, user_id=USER, phases=[pb.Phase(light_ids=[9999])]))

	def test_outage_resolved_by_new_switch(self):
		light_id = self.circle().lights[0].id
		api.post_outage(self.ctx, pb.Outage(light_id=light_id, kind=pb.BLINKING, user_id=USER, date_ms=1000))
		self.assertEqual(len(next(l for l in self.circle().lights if l.id == light_id).outages), 1)
		api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=light_id, date_ms=2000, type=pb.SG, user_id=USER)]))
		self.assertEqual(len(next(l for l in self.circle().lights if l.id == light_id).outages), 0)


class HttpTest(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.directory = tempfile.TemporaryDirectory()
		cfg = Config(host="127.0.0.1")
		cls.db = Database(Path(cls.directory.name) / "db.sqlite")
		import_data(cls.db, cfg, OVERPASS)
		cls.server = create_server(cfg, cls.db, port=0)
		cls.port = cls.server.server_address[1]
		threading.Thread(target=cls.server.serve_forever, daemon=True).start()

	@classmethod
	def tearDownClass(cls):
		cls.server.shutdown()
		cls.server.server_close()
		cls.db.close()
		cls.directory.cleanup()

	def post(self, path, message):
		request = urllib.request.Request(
			f"http://127.0.0.1:{self.port}{path}",
			data=message.SerializeToString(),
			headers={"Content-Type": "application/x-protobuf"},
		)
		with urllib.request.urlopen(request, timeout=5) as response:
			self.assertEqual(response.headers["Access-Control-Allow-Origin"], "*")
			return response.read()

	def test_health(self):
		health = pb.HealthResponse.FromString(self.post("/api/health", pb.HealthRequest()))
		self.assertEqual(health.lights, 7)

	def test_bad_request(self):
		with self.assertRaises(urllib.error.HTTPError) as error:
			self.post("/api/events", pb.EventBatch(events=[pb.LightEvent(light_id=1, user_id="nope")]))
		self.assertEqual(error.exception.code, 400)
		self.assertIn("user_id", pb.Ack.FromString(error.exception.read()).message)
		error.exception.close()

	def test_unknown_endpoint(self):
		with self.assertRaises(urllib.error.HTTPError) as error:
			self.post("/api/nothing", pb.HealthRequest())
		self.assertEqual(error.exception.code, 404)
		error.exception.close()


if __name__ == "__main__":
	unittest.main()
