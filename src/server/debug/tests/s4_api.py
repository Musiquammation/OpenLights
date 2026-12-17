"""Section 4: protobuf API and HTTP server."""

import hashlib
import math
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

from server import api, geo, rhythm, roads
from server.config import Config
from server.db import Database, now_ms
from server.debug.rhythm_sim import simulate
from server.generated import openlights_pb2 as pb
from server.importer import import_data
from server.server import create_server
from server.debug.fixtures import LAT, LON, OTHER_USER, OVERPASS, USER, overpass_in_box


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
		for light in response.lights:
			self.assertEqual(len(light.approach_path), 2)
			self.assertEqual((light.approach_path[0].lat, light.approach_path[0].lon), (LAT, LON))

	def test_radius_is_capped(self):
		# node 2 is ~1.1 km away: never returned, even when asking 5 km
		self.assertEqual(len(self.circle(5000).lights), 4)

	def test_query_box(self):
		box = pb.Box(south_west=pb.LatLon(lat=LAT - 0.02, lon=LON - 0.02), north_east=pb.LatLon(lat=LAT + 0.02, lon=LON + 0.02))
		response = api.query_lights(self.ctx, pb.LightsQuery(box=box))
		# the box also covers node 2 (~1.1 km away), unlike the capped circle
		self.assertGreater(len(response.lights), len(self.circle(5000).lights))
		# a huge box is shrunk around its center to MAX_BOX_SIDE_M per side
		south, west, north, east = geo.clamp_box(LAT - 5, LON - 5, LAT + 5, LON + 5, api.MAX_BOX_SIDE_M)
		self.assertAlmostEqual(geo.haversine(south, LON, north, LON), api.MAX_BOX_SIDE_M, delta=1)
		self.assertAlmostEqual(geo.haversine(LAT, west, LAT, east), api.MAX_BOX_SIDE_M, delta=20)
		self.assertAlmostEqual((south + north) / 2, LAT)

	def test_speed_roads(self):
		downloads = []
		self.ctx = api.Context(self.db, self.cfg, download_roads=lambda _cfg, box: downloads.append(box) or overpass_in_box(OVERPASS, box))
		d = 0.0002
		box = pb.Box(south_west=pb.LatLon(lat=LAT + 0.005 - d, lon=LON - d), north_east=pb.LatLon(lat=LAT + 0.005 + d, lon=LON + d))
		# the cell of the box is downloaded: way 100 and 101 cross its southern margin, 102 its north
		roads = {road.osm_way_id: road for road in api.speed_roads(self.ctx, box).roads}
		self.assertEqual(len(downloads), 1)
		self.assertEqual(roads, {})  # none crosses the small box itself
		near = pb.Box(south_west=pb.LatLon(lat=LAT - d, lon=LON - d), north_east=pb.LatLon(lat=LAT + d, lon=LON + d))
		roads = {road.osm_way_id: road for road in api.speed_roads(self.ctx, near).roads}
		self.assertEqual(sorted(roads), [100, 101])
		self.assertEqual((roads[100].forward_kmh, roads[100].backward_kmh, roads[100].highway), (50, 50, "primary"))
		self.assertEqual(len(roads[100].points), 3)
		count = len(downloads)
		api.speed_roads(self.ctx, near)
		self.assertEqual(len(downloads), count)  # kept in the database
		# a huge box is shrunk to 3 km around its center and downloads nothing: the stored roads
		huge = pb.Box(south_west=pb.LatLon(lat=LAT - 1, lon=LON - 1), north_east=pb.LatLon(lat=LAT + 1, lon=LON + 1))
		self.assertEqual({road.osm_way_id for road in api.speed_roads(self.ctx, huge).roads}, {100, 101, 102})
		self.assertEqual(len(downloads), count)
		# OpenStreetMap does not answer: an error, the client tries again
		def busy(_cfg, _box):
			raise RuntimeError("busy")
		self.ctx = api.Context(self.db, self.cfg, download_roads=busy)
		far = pb.Box(south_west=pb.LatLon(lat=LAT + 0.02 - d, lon=LON - d), north_east=pb.LatLon(lat=LAT + 0.02 + d, lon=LON + d))
		with self.assertRaises(api.ApiError):
			api.speed_roads(self.ctx, far)

	def test_speed_road_names(self):
		data = {"elements": OVERPASS["elements"][:-6] + [
			{"type": "way", "id": 100, "nodes": [10, 1, 11], "tags": {"highway": "primary", "name": "Rue X"}},
			{"type": "way", "id": 101, "nodes": [20, 1, 21], "tags": {"highway": "trunk", "ref": "N 6"}},
		]}
		self.ctx = api.Context(self.db, self.cfg, download_roads=lambda _cfg, box: overpass_in_box(data, box))
		d = 0.0002
		near = pb.Box(south_west=pb.LatLon(lat=LAT - d, lon=LON - d), north_east=pb.LatLon(lat=LAT + d, lon=LON + d))
		self.assertEqual({road.osm_way_id: road.name for road in api.speed_roads(self.ctx, near).roads}, {100: "Rue X", 101: "N 6"})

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

	def post_simulation(self, light_id, plans, other_id=None):
		"""A day of simulated reports on `light_id`, ending yesterday at local midnight
		(half of the users on `other_id`, when given)."""
		zone = ZoneInfo(self.cfg.time_zone)
		today = math.floor(rhythm.to_local(now_ms(), zone) / rhythm.DAY) * rhythm.DAY
		events = [
			pb.LightEvent(
				light_id=other_id if other_id is not None and int(ts.user.removeprefix("user")) % 2 else light_id,
				date_ms=rhythm.from_local(ts.date, zone),
				type=ts.event,
				user_id=hashlib.sha256(ts.user.encode()).hexdigest(),
			)
			for ts in simulate(plans, today - rhythm.DAY, 1, 20)
		]
		for i in range(0, len(events), api.MAX_BATCH):
			api.post_events(self.ctx, pb.EventBatch(events=events[i : i + api.MAX_BATCH]))

	def light(self, light_id):
		return next(l for l in self.circle().lights if l.id == light_id)

	def test_rhythm_estimate(self):
		self.cfg.rhythm_refresh_s = 0
		light_id = self.circle().lights[0].id
		self.assertFalse(self.light(light_id).HasField("rhythm"))
		self.post_simulation(light_id, [(0, 50, 20)])
		estimate = self.light(light_id).rhythm
		self.assertEqual(estimate.time_zone, "Europe/Paris")
		self.assertEqual(estimate.event_count, self.light(light_id).total_events)
		slot = estimate.timeslots[0]
		self.assertTrue(slot.estimated)
		self.assertEqual(slot.cycle_ms, 70_000)
		self.assertAlmostEqual(slot.red_ms, 50_000, delta=600)
		self.assertLess(slot.anchor_std_ms, 1000)
		# Cached until a new event arrives
		self.assertEqual(self.light(light_id).rhythm.computed_ms, estimate.computed_ms)
		batch = pb.EventBatch(events=[pb.LightEvent(light_id=light_id, date_ms=now_ms(), type=pb.SG, user_id=USER)])
		api.post_events(self.ctx, batch)
		self.assertGreater(self.light(light_id).rhythm.computed_ms, estimate.computed_ms)

	def test_synchronized_lights_share_the_rhythm(self):
		self.cfg.rhythm_refresh_s = 3600
		first, second = [l.id for l in self.circle().lights[:2]]
		self.post_simulation(first, [(0, 50, 20)], second)
		separate = self.light(first).rhythm  # cached light by light
		api.post_group(self.ctx, pb.SyncGroup(light_ids=[first, second], user_id=USER))
		a, b = self.light(first).rhythm, self.light(second).rhythm
		self.assertEqual(a.event_count, self.light(first).total_events + self.light(second).total_events)
		self.assertGreater(a.event_count, separate.event_count)
		self.assertEqual(a, b)
		self.assertEqual(a.timeslots[0].cycle_ms, 70_000)
		self.assertAlmostEqual(a.timeslots[0].red_ms, 50_000, delta=600)

	def test_rhythm_refresh_is_throttled(self):
		self.cfg.rhythm_refresh_s = 3600
		light_id = self.circle().lights[0].id
		self.light(light_id)  # caches "no estimate"
		self.post_simulation(light_id, [(0, 50, 20)])
		self.assertFalse(self.light(light_id).HasField("rhythm"))
		self.cfg.rhythm_refresh_s = 0
		self.assertTrue(self.light(light_id).HasField("rhythm"))

	def test_events_keep_the_client_date(self):
		# The date is the client's (when the user tapped), not the reception date
		light_id = self.circle().lights[0].id
		tapped = now_ms() - 3_600_000.5
		api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=light_id, date_ms=tapped, type=pb.SR, user_id=USER)]))
		self.assertEqual(self.db.light_history(light_id, 0), [(tapped, pb.SR, USER)])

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


class AdminTest(unittest.TestCase):
	"""/api/version and the admin endpoints (download / overwrite of the database)."""

	KEY = "test-admin-key"

	def setUp(self):
		self.directory = tempfile.TemporaryDirectory()
		self.cfg = Config(host="127.0.0.1", admin_key=self.KEY)
		self.db = Database(Path(self.directory.name) / "db.sqlite")
		import_data(self.db, self.cfg, OVERPASS)
		self.server = create_server(self.cfg, self.db, port=0)
		threading.Thread(target=self.server.serve_forever, daemon=True).start()

	def tearDown(self):
		self.server.shutdown()
		self.server.server_close()
		self.db.close()
		self.directory.cleanup()

	def call(self, method, path, data=None, key=KEY):
		headers = {"Authorization": f"Bearer {key}"} if key else {}
		request = urllib.request.Request(
			f"http://127.0.0.1:{self.server.server_address[1]}{path}", data=data, method=method, headers=headers
		)
		try:
			with urllib.request.urlopen(request, timeout=5) as response:
				return response.status, response.read()
		except urllib.error.HTTPError as error:
			with error:
				return error.code, error.read()

	def test_version_is_public(self):
		from server.version import VERSION_CODE

		self.assertEqual(self.call("GET", "/api/version", key=None), (200, f"{VERSION_CODE}\n".encode()))

	def test_key_is_required(self):
		self.assertEqual(self.call("GET", "/admin/db", key=None)[0], 403)
		self.assertEqual(self.call("GET", "/admin/db", key="wrong")[0], 403)
		self.assertEqual(self.call("PUT", "/admin/db", data=b"x", key="wrong")[0], 403)
		self.assertEqual(self.call("GET", "/admin/check")[0], 200)

	def test_disabled_without_key(self):
		self.cfg.admin_key = ""
		self.assertEqual(self.call("GET", "/admin/db", key="")[0], 404)
		self.assertEqual(self.call("GET", "/admin/db")[0], 404)

	def test_download_then_overwrite(self):
		event = pb.LightEvent(light_id=1, date_ms=1000, type=pb.SG, user_id=USER)
		api.post_events(api.Context(self.db, self.cfg), pb.EventBatch(events=[event]))
		status, saved = self.call("GET", "/admin/db")
		self.assertEqual(status, 200)
		self.assertTrue(saved.startswith(b"SQLite format 3\0"))
		# The production loses its data (new deployment), then gets the saved database back
		with self.db.connection() as c:
			c.execute("DELETE FROM events")
			c.execute("DELETE FROM lights")
		self.assertEqual((self.db.count_lights(), self.db.count_events()), (0, 0))
		status, body = self.call("PUT", "/admin/db", data=saved)
		self.assertEqual(status, 200, body)
		self.assertEqual((self.db.count_lights(), self.db.count_events()), (7, 1))

	def test_overwrite_refuses_other_files(self):
		self.assertEqual(self.call("PUT", "/admin/db", data=b"not a database" * 100)[0], 400)
		import sqlite3

		other = sqlite3.connect(":memory:")
		other.execute("CREATE TABLE something (x)")
		status, body = self.call("PUT", "/admin/db", data=other.serialize())
		other.close()
		self.assertEqual(status, 400)
		self.assertIn(b"not an OpenLights database", body)
		self.assertEqual(self.db.count_lights(), 7)


class AdminLightsTest(unittest.TestCase):
	"""Lights created and moved by an admin (roads from the fixture instead of Overpass)."""

	def setUp(self):
		self.directory = tempfile.TemporaryDirectory()
		self.cfg = Config()
		self.db = Database(Path(self.directory.name) / "db.sqlite")
		import_data(self.db, self.cfg, OVERPASS)
		self.downloads = []

		def download(_cfg, box):
			self.downloads.append(box)
			return overpass_in_box(OVERPASS, box)

		self.ctx = api.Context(self.db, self.cfg, download_roads=download)

	def tearDown(self):
		self.db.close()
		self.directory.cleanup()

	def edit(self, lat, lon, bearing, light_id=0, way=0):
		return api.admin_save_light(self.ctx, pb.LightEdit(id=light_id, position=pb.LatLon(lat=lat, lon=lon), approach_bearing=bearing, osm_way_id=way))

	def stored(self, light_id):
		return self.db.lights_by_ids([light_id])[0]

	def test_placed_on_the_stored_roads(self):
		# the roads around the light are downloaded once (the client had them already, from the same cells)
		light_id = self.edit(LAT, LON + 0.0002, 90).id
		count = len(self.downloads)
		self.assertGreater(count, 0)
		self.edit(LAT, LON + 0.0003, 90, light_id=light_id)
		self.assertEqual(len(self.downloads), count)
		# Overpass busy: the cells already downloaded are enough
		self.ctx.roads.download = lambda _cfg, _box: (_ for _ in ()).throw(RuntimeError("busy"))
		self.edit(LAT, LON + 0.0004, 90, light_id=light_id)

	def test_reviews(self):
		light_id = self.db.lights_in_circle(LAT + 0.02, LON, 1)[0].id  # node 3, way 103
		self.edit(LAT + 0.02, LON, 90, light_id=light_id, way=103)
		# a week later, way 103 is gone from OpenStreetMap
		data = {"elements": [el for el in OVERPASS["elements"] if not (el["type"] == "way" and el["id"] == 103)]}
		self.ctx.roads.download = lambda _cfg, box: overpass_in_box(data, box)
		self.ctx.roads.refresh_stale(now=now_ms() / 1000 + roads.REFRESH_S + 1)
		reviews = api.admin_reviews(self.ctx, pb.HealthRequest())
		self.assertEqual([r.light_id for r in reviews.lights], [light_id])
		self.assertIn("removed", reviews.lights[0].reason)
		self.assertIn((103, "removed"), [(c.osm_way_id, c.kind) for c in reviews.changes])
		self.assertGreater(reviews.road_cells, 0)
		# checked by an admin: out of the list, unmoved
		before = self.stored(light_id)
		api.admin_light_checked(self.ctx, pb.LightDelete(id=light_id))
		self.assertEqual(list(api.admin_reviews(self.ctx, pb.HealthRequest()).lights), [])
		self.assertEqual(self.stored(light_id), before)
		with self.assertRaises(api.ApiError):
			api.admin_light_checked(self.ctx, pb.LightDelete(id=9999))

	def test_create_between_two_nodes(self):
		# 20 m east of node 1 on way 100 (10 - 1 - 11), a few meters off the road, traffic going east
		lon = LON + 20 / (111_320 * math.cos(math.radians(LAT)))
		light_id = self.edit(LAT + 0.00003, lon, 85).id
		light = self.stored(light_id)
		self.assertLess(light.osm_node_id, 0)
		self.assertAlmostEqual(light.lat, LAT, places=6)  # snapped on the road
		self.assertAlmostEqual(light.approach_bearing, 90, delta=1)
		# the approach road goes west, through node 1, up to node 10
		self.assertEqual(light.approach_path[1:], [(LAT, LON), (LAT, round(LON - 0.0005, 6))])
		# the other direction of the two-way road
		other = self.stored(self.edit(LAT, lon, 250).id)
		self.assertAlmostEqual(other.approach_bearing, 270, delta=1)
		self.assertEqual(other.approach_path[1:], [(LAT, round(LON + 0.0005, 6))])
		self.assertNotEqual(light.osm_node_id, other.osm_node_id)
		# both belong to the intersection of node 1
		self.assertEqual(light.intersection_id, self.db.lights_in_circle(LAT, LON, 1)[0].intersection_id)

	def test_oneway_keeps_its_direction(self):
		light = self.stored(self.edit(LAT + 0.01, LON + 0.0002, 270).id)
		self.assertAlmostEqual(light.approach_bearing, 90, delta=1)

	def test_far_from_roads(self):
		with self.assertRaises(api.ApiError):
			self.edit(LAT + 0.005, LON + 0.004, 0)
		with self.assertRaises(api.ApiError):
			self.edit(LAT, LON, 0, light_id=9999)

	def test_move_survives_import(self):
		light_id = self.db.lights_in_circle(LAT + 0.02, LON, 1)[0].id  # node 3, way 103
		api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=light_id, date_ms=1000, type=pb.SG, user_id=USER)]))
		self.assertEqual(self.edit(LAT + 0.02, LON + 0.0003, 90, light_id=light_id, way=103).id, light_id)
		moved = self.stored(light_id)
		self.assertAlmostEqual(moved.lon, LON + 0.0003, places=6)
		self.assertEqual(self.db.count_light_events(light_id), 1)
		count = self.db.count_lights()
		import_data(self.db, self.cfg, OVERPASS)
		self.assertEqual(self.db.count_lights(), count)
		self.assertEqual(self.stored(light_id), moved)

	def test_delete_survives_import(self):
		light_id = self.db.lights_in_circle(LAT + 0.02, LON, 1)[0].id
		api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=light_id, date_ms=1000, type=pb.SG, user_id=USER)]))
		count = self.db.count_lights()
		self.assertEqual(api.admin_delete_light(self.ctx, pb.LightDelete(id=light_id)).id, light_id)
		self.assertEqual(self.db.count_lights(), count - 1)
		self.assertEqual(self.db.lights_by_ids([light_id]), [])
		self.assertEqual(self.db.lights_in_circle(LAT + 0.02, LON, 1), [])
		self.assertEqual(self.db.count_light_events(light_id), 1)  # the events are kept
		# no more events, no second deletion, and an import does not bring it back
		ack = api.post_events(self.ctx, pb.EventBatch(events=[pb.LightEvent(light_id=light_id, date_ms=2000, type=pb.SR, user_id=USER)]))
		self.assertEqual(ack.accepted, 0)
		with self.assertRaises(api.ApiError):
			api.admin_delete_light(self.ctx, pb.LightDelete(id=light_id))
		import_data(self.db, self.cfg, OVERPASS)
		self.assertEqual(self.db.count_lights(), count - 1)
		self.assertEqual(self.db.lights_in_circle(LAT + 0.02, LON, 1), [])

	def test_http_needs_the_key(self):
		self.cfg.host, self.cfg.admin_key = "127.0.0.1", "k"
		server = create_server(self.cfg, self.db, port=0)
		threading.Thread(target=server.serve_forever, daemon=True).start()
		try:
			def post(path, message, key):
				request = urllib.request.Request(
					f"http://127.0.0.1:{server.server_address[1]}{path}", data=message.SerializeToString(), headers={"Authorization": f"Bearer {key}"}
				)
				try:
					with urllib.request.urlopen(request, timeout=5) as response:
						return response.status, pb.Ack.FromString(response.read())
				except urllib.error.HTTPError as error:
					with error:
						return error.code, pb.Ack.FromString(error.read())

			self.assertEqual(post("/api/admin/check", pb.HealthRequest(), "k")[0], 200)
			status, ack = post("/api/admin/check", pb.HealthRequest(), "wrong")
			self.assertEqual((status, ack.ok, ack.message), (403, False, "bad admin key"))
			self.assertEqual(post("/api/admin/lights", pb.LightEdit(), "wrong")[0], 403)
			self.assertEqual(post("/api/admin/lights/delete", pb.LightDelete(id=1), "wrong")[0], 403)
			self.assertEqual(post("/api/admin/reviews", pb.HealthRequest(), "wrong")[0], 403)
			self.assertEqual(post("/api/admin/roads", pb.Box(), "k")[0], 404)  # replaced by /api/roads/speed
			self.cfg.admin_key = ""
			self.assertEqual(post("/api/admin/check", pb.HealthRequest(), "")[0], 404)
		finally:
			server.shutdown()
			server.server_close()


if __name__ == "__main__":
	unittest.main()
