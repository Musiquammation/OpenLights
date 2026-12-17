"""Protobuf request handlers. Pure functions of (context, request) -> response,
so they can be tested without HTTP."""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from zoneinfo import ZoneInfo

from . import geo, importer, rhythm, roads
from .config import Config
from .db import Database, EventRow, LightRow, now_ms
from .generated import openlights_pb2 as pb

VERSION = "0.1.0"
USER_ID = re.compile(r"^[0-9a-f]{64}$")
MAX_BATCH = 500
# Largest side (meters) of a box query (map view): a city fits, a region does not
MAX_BOX_SIDE_M = 8000.0
SWITCH_TYPES = {pb.SR, pb.SG, pb.SO}
# Below this many switch reports, a light gets no rhythm estimate
MIN_RHYTHM_EVENTS = 8

log = logging.getLogger("openlights.api")


class ApiError(Exception):
	"""Error reported to the client as Ack(ok=false) with HTTP 400."""


Box = tuple[float, float, float, float]

# A speed limits query downloads the missing cells only when it covers at most this many
# (a client asks for one cell at a time); a larger box gets the stored roads only
MAX_DOWNLOAD_CELLS = 4
# Placing a light: the roads this far around it (meters) are needed (its approach road)
PLACE_ROADS_M = importer.APPROACH_PATH_M + 100


@dataclass
class Context:
	db: Database
	cfg: Config
	# (cfg, box) -> Overpass answer of a cell; replaced by the tests
	download_roads: Callable[[Config, Box], dict] = roads.download_cell
	roads: roads.RoadStore = field(init=False)

	def __post_init__(self):
		self.roads = roads.RoadStore(self.db, self.cfg, self.download_roads)


def check_user(user_id: str) -> None:
	if not USER_ID.match(user_id):
		raise ApiError("user_id must be 64 lowercase hex characters")


def _fill_light(ctx: Context, light: LightRow, out: pb.Light, max_events: int) -> None:
	out.id = light.id
	out.osm_node_id = light.osm_node_id
	out.position.lat = light.lat
	out.position.lon = light.lon
	out.approach_bearing = light.approach_bearing
	out.intersection_id = light.intersection_id
	for lat, lon in light.approach_path:
		point = out.approach_path.add()
		point.lat, point.lon = lat, lon
	if light.road:
		road = light.road
		out.road.osm_way_id = int(road.get("way_id", 0))
		out.road.name = str(road.get("name", ""))
		out.road.ref = str(road.get("ref", ""))
		out.road.highway = str(road.get("highway", ""))
		out.road.maxspeed_kmh = int(road.get("maxspeed", 0))
		out.road.oneway = bool(road.get("oneway", False))
		out.road.lanes = int(road.get("lanes", 0))
	for event in ctx.db.recent_events(light.id, max_events):
		e = out.events.add()
		e.light_id, e.date_ms, e.type, e.user_id = event.light_id, event.date_ms, event.type, event.user_id
	out.total_events = ctx.db.count_light_events(light.id)
	estimate = light_rhythm(ctx, light.id)
	if estimate is not None:
		out.rhythm.CopyFrom(estimate)
	for light_id, kind, user_id, date_ms in ctx.db.open_outages(light.id):
		o = out.outages.add()
		o.light_id, o.kind, o.user_id, o.date_ms = light_id, kind, user_id, date_ms


def sync_members(ctx: Context, light_id: int) -> list[int]:
	"""The light and every light synchronized with it (transitively through the groups), sorted."""
	members = {light_id}
	frontier = [light_id]
	while frontier:
		found = {lid for _, ids, _, _ in ctx.db.groups_of_lights(frontier) for lid in ids} - members
		members |= found
		frontier = sorted(found)
	return sorted(members)


def compute_rhythm(ctx: Context, light_ids: list[int], total_events: int) -> dict | None:
	"""Estimates the rhythm shared by synchronized lights from their merged history
	(JSON-able dict, dates in ms)."""
	cfg = ctx.cfg
	zone = ZoneInfo(cfg.time_zone)
	since = now_ms() - cfg.rhythm_history_days * 86_400_000
	# A user's epoch is what they saw at one light: key the users per light, so that taps of
	# one user on two lights of the group do not look like a corrupted epoch
	events = sorted(
		(date_ms, kind, f"{user_id}@{light_id}" if len(light_ids) > 1 else user_id)
		for light_id in light_ids
		for date_ms, kind, user_id in ctx.db.light_history(light_id, since)
	)
	if sum(1 for _, kind, _ in events if kind in SWITCH_TYPES) < MIN_RHYTHM_EVENTS:
		return None
	result = rhythm.estimate_light(events, zone)
	if not any(slot.estimated for slot in result.timeslots):
		return None
	desync = result.desync
	return {
		"timeslots": [asdict(slot) for slot in result.timeslots],
		"time_zone": cfg.time_zone,
		"orange": result.orange,
		"desync_ms": [rhythm.from_local(desync[0], zone), rhythm.from_local(desync[1], zone)] if desync else None,
		"event_count": total_events,
	}


def light_rhythm(ctx: Context, light_id: int) -> pb.LightRhythm | None:
	"""The rhythm of a light, from the cache when no event arrived since (or when it was
	computed less than RHYTHM_REFRESH_S ago: a busy light is not re-estimated at every query).
	Synchronized lights share one estimate, from all their events, cached under the
	smallest id of the group: they get exactly the same cycle and anchors."""
	members = sync_members(ctx, light_id)
	key = members[0]
	total_events = sum(ctx.db.count_light_events(lid) for lid in members)
	now = now_ms()
	cached = ctx.db.get_rhythm(key)
	if cached and (cached[0] == total_events or now - cached[1] < ctx.cfg.rhythm_refresh_s * 1000):
		count, computed, text = cached
		data = json.loads(text)
	else:
		count, computed = total_events, now
		try:
			data = compute_rhythm(ctx, members, total_events)
		except Exception:  # an estimation bug must not break the query
			log.exception("rhythm estimation of light %d failed", light_id)
			data = None
		ctx.db.set_rhythm(key, count, computed, json.dumps(data))
	if data is None:
		return None
	out = pb.LightRhythm(time_zone=data["time_zone"], orange_ms=data["orange"] * 1000, computed_ms=computed, event_count=count)
	if data["desync_ms"]:
		out.desync_start_ms, out.desync_end_ms = data["desync_ms"]
	for slot in data["timeslots"]:
		out.timeslots.add(
			start_hour=slot["start_hour"],
			estimated=slot["estimated"],
			anchor_origin_hour=slot["anchor_origin"],
			cycle_ms=slot["cycle"] * 1000,
			red_ms=slot["red"] * 1000,
			red_std_ms=slot["red_std"] * 1000,
			anchor_ms=slot["anchor"] * 1000,
			anchor_std_ms=slot["anchor_std"] * 1000,
			anchors=slot["anchors"],
		)
	return out


def query_lights(ctx: Context, request: pb.LightsQuery) -> pb.LightsResponse:
	cfg = ctx.cfg
	area = request.WhichOneof("area")
	if area == "circle":
		radius = min(max(request.circle.radius_m, 1.0), cfg.max_intersection_radius)
		lights = ctx.db.lights_in_circle(request.circle.center.lat, request.circle.center.lon, radius)
	elif area == "corridor":
		points = [(p.lat, p.lon) for p in request.corridor.points]
		if not points:
			raise ApiError("corridor without points")
		points = geo.truncate_polyline(points, cfg.max_corridor_length)
		width = min(max(request.corridor.width_m, 1.0), 100.0)
		lights = ctx.db.lights_in_corridor(points, width)
	elif area == "box":
		sw, ne = request.box.south_west, request.box.north_east
		south, west, north, east = geo.clamp_box(sw.lat, sw.lon, ne.lat, ne.lon, MAX_BOX_SIDE_M)
		lights = ctx.db.lights_in_bbox(south, west, north, east)
	else:
		raise ApiError("query needs a circle, a corridor or a box")

	# Add the lights synchronized with the found ones: the client needs their events
	found = {light.id for light in lights}
	groups = ctx.db.groups_of_lights(sorted(found))
	partners = {lid for _, members, _, _ in groups for lid in members} - found
	lights += ctx.db.lights_by_ids(sorted(partners))

	max_events = request.max_events_per_light or cfg.events_per_light
	max_events = min(max_events, 1000)
	response = pb.LightsResponse(server_time_ms=now_ms())
	for light in lights:
		_fill_light(ctx, light, response.lights.add(), max_events)

	intersection_ids = sorted({light.intersection_id for light in lights if light.intersection_id})
	for iid, lat, lon in ctx.db.intersections_by_ids(intersection_ids):
		out = response.intersections.add(id=iid)
		out.center.lat, out.center.lon = lat, lon
		latest = ctx.db.latest_phase_order(iid)
		if latest:
			phases, user_id, date_ms = latest
			order = out.phases.add(intersection_id=iid, user_id=user_id, date_ms=date_ms)
			for phase in phases:
				order.phases.add(light_ids=phase)

	for gid, members, user_id, date_ms in groups:
		response.groups.add(id=gid, light_ids=members, user_id=user_id, date_ms=date_ms)
	return response


def post_events(ctx: Context, request: pb.EventBatch) -> pb.Ack:
	if len(request.events) > MAX_BATCH:
		raise ApiError(f"at most {MAX_BATCH} events per batch")
	rows = []
	for event in request.events:
		check_user(event.user_id)
		# A device may still show a light an admin deleted: drop its events, keep the others
		if ctx.db.light_deleted(event.light_id):
			continue
		if not ctx.db.light_exists(event.light_id):
			raise ApiError(f"unknown light {event.light_id}")
		if not event.date_ms > 0:
			raise ApiError("invalid date")
		rows.append(EventRow(event.light_id, event.date_ms, int(event.type), event.user_id))
	accepted = ctx.db.add_events(rows)
	# A light that switches again is working: close its outage reports
	for row in rows:
		if row.type in SWITCH_TYPES:
			outages = ctx.db.open_outages(row.light_id)
			if outages and max(o[3] for o in outages) < row.date_ms:
				ctx.db.resolve_outages(row.light_id)
	return pb.Ack(ok=True, accepted=accepted)


def user_events(ctx: Context, request: pb.UserEventsRequest) -> pb.UserEventsResponse:
	check_user(request.user_id)
	events, total = ctx.db.user_events(request.user_id, min(request.limit or 200, 2000))
	response = pb.UserEventsResponse(total=total)
	for event in events:
		response.events.add(light_id=event.light_id, date_ms=event.date_ms, type=event.type, user_id=event.user_id)
	return response


def post_group(ctx: Context, request: pb.SyncGroup) -> pb.Ack:
	check_user(request.user_id)
	ids = sorted(set(request.light_ids))
	if len(ids) < 2:
		raise ApiError("a synchronization group needs at least two lights")
	for light_id in ids:
		if not ctx.db.light_exists(light_id):
			raise ApiError(f"unknown light {light_id}")
	gid = ctx.db.add_group(ids, request.user_id, request.date_ms or now_ms())
	# The lights now share one estimate: drop the ones computed light by light
	ctx.db.delete_rhythms(sorted({lid for light_id in ids for lid in sync_members(ctx, light_id)}))
	return pb.Ack(ok=True, accepted=1, id=gid)


def post_phases(ctx: Context, request: pb.PhaseOrder) -> pb.Ack:
	check_user(request.user_id)
	if not ctx.db.intersection_exists(request.intersection_id):
		raise ApiError(f"unknown intersection {request.intersection_id}")
	members = ctx.db.intersection_light_ids(request.intersection_id)
	phases = [list(phase.light_ids) for phase in request.phases if phase.light_ids]
	if not phases:
		raise ApiError("empty phase order")
	for phase in phases:
		for light_id in phase:
			if light_id not in members:
				raise ApiError(f"light {light_id} is not part of intersection {request.intersection_id}")
	oid = ctx.db.add_phase_order(request.intersection_id, phases, request.user_id, request.date_ms or now_ms())
	return pb.Ack(ok=True, accepted=1, id=oid)


def post_outage(ctx: Context, request: pb.Outage) -> pb.Ack:
	check_user(request.user_id)
	if not ctx.db.light_exists(request.light_id):
		raise ApiError(f"unknown light {request.light_id}")
	oid = ctx.db.add_outage(request.light_id, int(request.kind), request.user_id, request.date_ms or now_ms())
	return pb.Ack(ok=True, accepted=1, id=oid)


def health(ctx: Context, _request: pb.HealthRequest) -> pb.HealthResponse:
	return pb.HealthResponse(
		version=VERSION,
		server_time_ms=now_ms(),
		lights=ctx.db.count_lights(),
		events=ctx.db.count_events(),
		time_speed=ctx.cfg.time_speed,
	)


# Largest side (meters) of a speed limits query (the client asks for ~1 km cells)
MAX_SPEED_BOX_SIDE_M = 3000.0


def speed_roads(ctx: Context, request: pb.Box) -> pb.SpeedRoadsResponse:
	"""The roads (with their speed limits) crossing a box. The cells of a small box that were
	never downloaded are downloaded first (once: they stay in the database)."""
	sw, ne = request.south_west, request.north_east
	box = geo.clamp_box(sw.lat, sw.lon, ne.lat, ne.lon, MAX_SPEED_BOX_SIDE_M)
	if len(roads.cells_in_box(box)) <= MAX_DOWNLOAD_CELLS:
		try:
			ctx.roads.ensure(box)
		except roads.RoadsUnavailable as error:
			raise ApiError(str(error)) from error
	response = pb.SpeedRoadsResponse()
	for row in ctx.roads.roads(box):
		forward, backward = importer.speed_limits(row.tags)
		road = response.roads.add(
			osm_way_id=row.osm_way_id, oneway=importer.oneway_of(row.tags), forward_kmh=forward, backward_kmh=backward,
			highway=str(row.tags.get("highway", "")), name=row.name,
		)
		for lat, lon in row.points:
			road.points.add(lat=lat, lon=lon)
	return response


# ---------------------------------------------------------------- admin (key checked by the HTTP layer)

# Road changes listed to the admins (the most recent)
MAX_ROAD_CHANGES = 100


def admin_check(ctx: Context, _request: pb.HealthRequest) -> pb.Ack:
	return pb.Ack(ok=True, message="admin key accepted")


def admin_save_light(ctx: Context, request: pb.LightEdit) -> pb.Ack:
	"""Creates (id 0) or moves a light, snapped on the road the admin chose."""
	if request.id and not ctx.db.light_exists(request.id):
		raise ApiError(f"unknown light {request.id}")
	lat, lon = request.position.lat, request.position.lon
	if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == 0 and lon == 0):
		raise ApiError("invalid position")
	try:
		data = ctx.roads.overpass(geo.bbox_around([(lat, lon)], PLACE_ROADS_M))
	except roads.RoadsUnavailable as error:
		raise ApiError(str(error)) from error
	placed = importer.place_light(data, lat, lon, request.approach_bearing, request.osm_way_id)
	if placed is None:
		raise ApiError(f"no road within {importer.MAX_SNAP_M:.0f} m")
	lat, lon, bearing, path, road = placed
	if request.id:
		light_id = request.id
		ctx.db.move_light(light_id, lat, lon, bearing, path, road)
		log.warning("admin: light %d moved to %.6f,%.6f (bearing %.0f)", light_id, lat, lon, bearing)
	else:
		light_id = ctx.db.create_light(lat, lon, bearing, path, road)
		log.warning("admin: light %d created at %.6f,%.6f (bearing %.0f)", light_id, lat, lon, bearing)
	ctx.db.assign_intersections(ctx.cfg.intersection_cluster_m)
	return pb.Ack(ok=True, accepted=1, id=light_id)


def admin_reviews(ctx: Context, _request: pb.HealthRequest) -> pb.ReviewsResponse:
	"""The lights to check (their road changed in OpenStreetMap) and the last road changes."""
	response = pb.ReviewsResponse(road_cells=ctx.db.count_road_cells(), roads=ctx.db.count_roads())
	for light_id, lat, lon, reason in ctx.db.lights_to_review():
		response.lights.add(light_id=light_id, position=pb.LatLon(lat=lat, lon=lon), reason=reason)
	for date_ms, cell, way_id, kind, name, light_ids in ctx.db.road_changes(MAX_ROAD_CHANGES):
		response.changes.add(date_ms=date_ms, cell=cell, osm_way_id=way_id, kind=kind, name=name, light_ids=light_ids)
	return response


def admin_light_checked(ctx: Context, request: pb.LightDelete) -> pb.Ack:
	"""An admin checked a light: it leaves the list of the lights to check, unmoved."""
	if not ctx.db.light_exists(request.id):
		raise ApiError(f"unknown light {request.id}")
	ctx.db.clear_review(request.id)
	log.warning("admin: light %d checked", request.id)
	return pb.Ack(ok=True, accepted=1, id=request.id)


def admin_delete_light(ctx: Context, request: pb.LightDelete) -> pb.Ack:
	"""Deletes a light: no query returns it any more, its events are kept."""
	if not ctx.db.light_exists(request.id):
		raise ApiError(f"unknown light {request.id}")
	ctx.db.delete_light(request.id)
	log.warning("admin: light %d deleted", request.id)
	return pb.Ack(ok=True, accepted=1, id=request.id)


# path -> (request type, handler)
ROUTES = {
	"/api/health": (pb.HealthRequest, health),
	"/api/lights/query": (pb.LightsQuery, query_lights),
	"/api/events": (pb.EventBatch, post_events),
	"/api/users/events": (pb.UserEventsRequest, user_events),
	"/api/groups": (pb.SyncGroup, post_group),
	"/api/phases": (pb.PhaseOrder, post_phases),
	"/api/outages": (pb.Outage, post_outage),
	"/api/roads/speed": (pb.Box, speed_roads),
}

# Same, for the endpoints that need the admin key ("Authorization: Bearer <ADMIN_KEY>")
ADMIN_ROUTES = {
	"/api/admin/check": (pb.HealthRequest, admin_check),
	"/api/admin/lights": (pb.LightEdit, admin_save_light),
	"/api/admin/lights/delete": (pb.LightDelete, admin_delete_light),
	"/api/admin/lights/checked": (pb.LightDelete, admin_light_checked),
	"/api/admin/reviews": (pb.HealthRequest, admin_reviews),
}
