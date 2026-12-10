"""Synthetic events for `make server -debug`.

Every light near GPS_DOTS_STARTPOS gets a deterministic fake cycle so the
client UI shows predictions immediately. Approaches of the same intersection
that are roughly parallel share a phase, perpendicular ones alternate.
Events are generated for the last few minutes, with a little human noise.
"""

from __future__ import annotations

import logging
import random

from .. import geo
from ..config import Config
from ..db import Database, EventRow, now_ms
from ..generated import openlights_pb2 as pb

log = logging.getLogger("openlights.seed")

DEBUG_USER = "de" * 32
SEED_RADIUS_M = 1500
ORANGE_S = 3.0
HISTORY_S = 600


def light_cycle(intersection_id: int) -> tuple[float, float, float]:
	"""(green of axis A, green of axis B, epoch offset) seconds for an intersection, deterministic."""
	rng = random.Random(intersection_id)
	green_a = rng.randint(20, 40)
	green_b = rng.randint(15, 35)
	return float(green_a), float(green_b), rng.uniform(0, 90)


def schedule(light_bearing: float, intersection_id: int) -> tuple[float, float, float]:
	"""(green, red, epoch offset) of a light: axis A (north-south-ish) or axis B."""
	green_a, green_b, offset = light_cycle(intersection_id)
	cycle = green_a + green_b + 2 * ORANGE_S
	axis_a = light_bearing < 0 or geo.angle_diff(light_bearing % 180, 0) <= 45 or geo.angle_diff(light_bearing % 180, 180) <= 45
	if axis_a:
		return green_a, cycle - green_a - ORANGE_S, offset
	# Axis B is green while axis A is red (after A's orange)
	return green_b, cycle - green_b - ORANGE_S, offset + green_a + ORANGE_S


def seed_events(db: Database, cfg: Config) -> int:
	if not cfg.dots_start:
		log.info("no GPS_DOTS_STARTPOS: nothing to seed")
		return 0
	lights = db.lights_in_circle(cfg.dots_start[0], cfg.dots_start[1], SEED_RADIUS_M)
	rng = random.Random()
	end = now_ms() / 1000
	rows: list[EventRow] = []
	for light in lights:
		green, red, offset = schedule(light.approach_bearing, light.intersection_id or light.id)
		cycle = green + ORANGE_S + red
		# Last cycle start (switch to green) before `end - HISTORY_S`, then walk forward
		start = offset + ((end - HISTORY_S - offset) // cycle) * cycle
		t = start
		while t < end:
			for delta, kind in ((0, pb.SG), (green, pb.SO), (green + ORANGE_S, pb.SR)):
				date = t + delta + rng.gauss(0, 0.4)
				if date < end:
					rows.append(EventRow(light.id, round(date * 1000), kind, DEBUG_USER))
			t += cycle
	added = db.add_events(rows)
	log.info("debug seed: %d events added on %d lights around %s", added, len(lights), cfg.dots_start)
	return added
