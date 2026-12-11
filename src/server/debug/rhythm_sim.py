"""Fast synthetic events for the rhythm estimation tests (no car simulation).

A light runs `plans` [(start hour, red s, green s)], each restarting red at its
local start hour, its clock shifted by `shift` seconds. Every stop of a user is
either SR, SG, AG (arrived at the end of a green) or SG, SR, SG, AG (queued too
far back to pass the first green). Taps are late by |N(0, delay_sigma)|.
"""

from __future__ import annotations

import math
import random

from ..rhythm import AG, DAY, HOUR, SG, SR, Timestamp


def plan_at(local: float, plans: list[tuple[int, float, float]]) -> tuple[float, float, float]:
	"""(local date the running plan started, red, green)."""
	day = math.floor(local / DAY) * DAY
	ordered = sorted(plans)
	running = [p for p in ordered if day + p[0] * HOUR <= local]
	if running:
		hour, red, green = running[-1]
		return day + hour * HOUR, red, green
	hour, red, green = ordered[-1]
	return day - DAY + hour * HOUR, red, green


def next_red(local: float, plans: list[tuple[int, float, float]], shift: float) -> tuple[float, float]:
	"""(date of the first red start after `local`, red duration of its cycle)."""
	origin, red, green = plan_at(local, plans)
	cycle = red + green
	n = math.ceil((local - origin - shift) / cycle)
	return origin + shift + n * cycle, red


def is_red(local: float, plans: list[tuple[int, float, float]], shift: float = 0.0) -> bool:
	origin, red, green = plan_at(local - shift, plans)
	return (local - shift - origin) % (red + green) < red


def simulate(
	plans: list[tuple[int, float, float]],
	start: float,
	days: float,
	stops_per_hour: float,
	shift: float = 0.4,
	delay_sigma: float = 1.5,
	seed: int = 1,
) -> list[Timestamp]:
	rng = random.Random(seed)
	delay = lambda: abs(rng.gauss(0, delay_sigma))  # noqa: E731
	timestamps: list[Timestamp] = []
	stops = int(days * 24 * stops_per_hour)
	for user in range(stops):
		arrival = start + rng.uniform(0, days * DAY)
		red_start, red = next_red(arrival, plans, shift)
		green_start = red_start + red
		events = [(red_start, SR), (green_start, SG)]
		if rng.random() < 0.4:
			# missed this green: waits for the next one
			second_red, second_red_duration = next_red(green_start + 0.001, plans, shift)
			events += [(second_red, SR), (second_red + second_red_duration, SG)]
			events = events[1:]
		user_id = f"user{user}"
		for date, kind in events:
			timestamps.append(Timestamp(date + delay(), kind, user_id))
		timestamps.append(Timestamp(events[-1][0] + 2 + rng.uniform(0, 3), AG, user_id))
	timestamps.sort(key=lambda ts: ts.date)
	return timestamps
