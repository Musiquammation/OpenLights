"""Section 2: statistical rhythm estimation (server side, skills/light-rhythm)."""

import statistics
import unittest
from zoneinfo import ZoneInfo

from server import rhythm
from server.debug.rhythm_sim import is_red, simulate
from server.rhythm import AG, DAY, HOUR, SG, SO, SR

# A local midnight (seconds): 2026-01-05 00:00 in Europe/Paris
MIDNIGHT = 1_767_567_600 + 3600
PARIS = ZoneInfo("Europe/Paris")


def brier(estimate: rhythm.Rhythm, plans, shift: float, start: float, hours: range) -> float:
	"""Brier score around every switch of the given hours, on a half-second grid."""
	errors = []
	for hour in hours:
		t = start + hour * HOUR + 600
		end = t + 1200
		while t < end:
			p = rhythm.red_probability(estimate, t)
			if p is not None:
				errors.append((p - (1.0 if is_red(t, plans, shift) else 0.0)) ** 2)
			t += 0.5
	return statistics.mean(errors)


def slot_at(estimate: rhythm.Rhythm, hour: int) -> rhythm.Timeslot:
	"""The timeslot running at a local hour (the last one started)."""
	started = [s for s in estimate.timeslots if s.start_hour <= hour]
	return max(started or estimate.timeslots, key=lambda s: s.start_hour)


def cycles_by_hour(estimate: rhythm.Rhythm) -> list[float]:
	return [slot_at(estimate, hour).cycle for hour in range(24)]


class EstimateTest(unittest.TestCase):
	def test_one_plan(self):
		plans = [(0, 50, 20)]
		estimate = rhythm.estimate(simulate(plans, MIDNIGHT, 1, 20, shift=0.4))
		slots = [s for s in estimate.timeslots if s.estimated]
		self.assertEqual(len(slots), 1)
		slot = slots[0]
		self.assertEqual(slot.cycle, 70)
		self.assertAlmostEqual(slot.red, 50, delta=0.5)
		# the tap delay (mean 1.2 s) is corrected
		self.assertAlmostEqual(slot.anchor, 0.4, delta=max(3 * slot.anchor_std, 0.6))
		self.assertIsNone(estimate.desync)
		# a red started at 0.4 s past midnight (+ 70 s cycles)
		self.assertGreater(rhythm.red_probability(estimate, MIDNIGHT + 3 * 70 + 20), 0.99)
		self.assertLess(rhythm.red_probability(estimate, MIDNIGHT + 3 * 70 + 60), 0.01)
		self.assertLess(brier(estimate, plans, 0.4, MIDNIGHT, range(0, 24, 3)), 0.06)

	def test_plan_change(self):
		plans = [(0, 50, 20), (7, 40, 35)]
		estimate = rhythm.estimate(simulate(plans, MIDNIGHT, 1, 25, seed=3))
		# A plan may be split in several timeslots (see the skill), never two plans merged
		self.assertEqual(cycles_by_hour(estimate), [70.0] * 7 + [75.0] * 17)
		self.assertIn(7, [s.start_hour for s in estimate.timeslots])
		self.assertAlmostEqual(slot_at(estimate, 12).red, 40, delta=0.8)
		self.assertLess(brier(estimate, plans, 0.4, MIDNIGHT, range(0, 24, 2)), 0.08)

	def test_not_enough_data(self):
		estimate = rhythm.estimate(simulate([(0, 50, 20)], MIDNIGHT, 1 / 24, 3))
		self.assertFalse(any(s.estimated for s in estimate.timeslots))
		self.assertIsNone(rhythm.red_probability(estimate, MIDNIGHT + 100))


class AppInterfaceTest(unittest.TestCase):
	def test_local_time(self):
		# 2026-01-05 is winter time in Paris: UTC+1
		self.assertEqual(rhythm.utc_offset_s(MIDNIGHT * 1000, PARIS), 3600)
		self.assertAlmostEqual(rhythm.from_local(rhythm.to_local(MIDNIGHT * 1000.0, PARIS), PARIS), MIDNIGHT * 1000.0)

	def test_plans_follow_the_local_clock(self):
		# The plan changes at 7:00 Paris time (6:00 UTC)
		plans = [(0, 50, 20), (7, 40, 35)]
		local = simulate(plans, MIDNIGHT + 3600, 1, 25, seed=3)  # local seconds
		events = [(rhythm.from_local(ts.date, PARIS), ts.event, ts.user) for ts in local]
		estimate = rhythm.estimate_light(events, PARIS)
		self.assertEqual(cycles_by_hour(estimate), [70.0] * 7 + [75.0] * 17)
		self.assertIn(7, [s.start_hour for s in estimate.timeslots])

	def test_orange(self):
		# SO starts the red; the SR after it is the same switch, its delay is the orange
		events = []
		for stop in range(6):
			t = MIDNIGHT * 1000.0 + stop * 600_000
			user = f"u{stop}"
			events += [(t, SG, user), (t + 20_000, SO, user), (t + 23_000, SR, user), (t + 73_000, SG, user), (t + 75_000, AG, user)]
		timestamps, oranges = rhythm.prepare(events, PARIS)
		self.assertEqual(oranges, [3.0] * 6)
		self.assertEqual([ts.event for ts in timestamps[:4]], [SG, SR, SG, AG])
		# the red counts from SO: 53 s
		self.assertAlmostEqual(timestamps[2].date - timestamps[1].date, 53)


if __name__ == "__main__":
	unittest.main()
