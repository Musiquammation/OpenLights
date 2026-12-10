"""Protobuf request handlers. Pure functions of (context, request) -> response,
so they can be tested without HTTP."""

from __future__ import annotations

import re
from dataclasses import dataclass

from . import geo
from .config import Config
from .db import Database, EventRow, LightRow, now_ms
from .generated import openlights_pb2 as pb

VERSION = "0.1.0"
USER_ID = re.compile(r"^[0-9a-f]{64}$")
MAX_BATCH = 500
SWITCH_TYPES = {pb.SR, pb.SG, pb.SO}


class ApiError(Exception):
	"""Error reported to the client as Ack(ok=false) with HTTP 400."""


@dataclass
class Context:
	db: Database
	cfg: Config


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
	for event in ctx.db.recent_events(light.id, max_events):
		e = out.events.add()
		e.light_id, e.date_ms, e.type, e.user_id = event.light_id, event.date_ms, event.type, event.user_id
	out.total_events = ctx.db.count_light_events(light.id)
	for light_id, kind, user_id, date_ms in ctx.db.open_outages(light.id):
		o = out.outages.add()
		o.light_id, o.kind, o.user_id, o.date_ms = light_id, kind, user_id, date_ms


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
	else:
		raise ApiError("query needs a circle or a corridor")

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


# path -> (request type, handler)
ROUTES = {
	"/api/health": (pb.HealthRequest, health),
	"/api/lights/query": (pb.LightsQuery, query_lights),
	"/api/events": (pb.EventBatch, post_events),
	"/api/users/events": (pb.UserEventsRequest, user_events),
	"/api/groups": (pb.SyncGroup, post_group),
	"/api/phases": (pb.PhaseOrder, post_phases),
	"/api/outages": (pb.Outage, post_outage),
}
