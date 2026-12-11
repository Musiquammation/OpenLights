"""Statistical estimation of a traffic light's rhythm (skills/light-rhythm).

Port of the reference prototype (draft/test.py). From the full event history of
one light it estimates, per timeslot (light plan), the cycle, the red duration
and the anchor (when a red starts, modulo the cycle, counted from the
timeslot's start hour), with their standard errors, and the light's most
recent desynchronization.

Units: seconds inside this module. The dates are *local* seconds (UNIX epoch
seconds + the light's UTC offset at that date): the plans follow the city's
clock, so "the hour of the day" is a local hour. `estimate_light` converts the
app's epoch milliseconds in and out.

The "red" of the model is everything that is not green: a user marking the
amber phase (SO) starts the red there, and the orange duration is estimated on
its own (SO -> SR) so the client can show it as the first part of the red.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass, field
from datetime import datetime, timezone
from itertools import pairwise
from zoneinfo import ZoneInfo

# Event types (same values as the protocol's LightEventType)
SR, SG, AR, AG, SO = 0, 1, 2, 3, 4

CONFIDENCE = 0.99
# Quantile z such that P(-z < Z < z) = CONFIDENCE
Z = statistics.NormalDist().inv_cdf(0.5 + CONFIDENCE / 2)

HOUR = 3600
HOURS_IN_DAY = 24
DAY = HOURS_IN_DAY * HOUR

# A user's events further apart than this belong to different stops at the light
# (the prototype only splits at AG, which is not sent when the user disabled it)
EPOCH_GAP = 300.0
# Durations outside of this range are human mistakes
MIN_DURATION = 1.0
MAX_DURATION = 300.0
# Orange durations outside of this range are ignored
MAX_ORANGE = 10.0

# Values far from the median (more than OUTLIER_K robust standard deviations, and more
# than OUTLIER_MIN seconds) are dropped: at a plan change, a red running on into the next
# plan's red is measured as one long red, and its anchors fall anywhere
OUTLIER_K = 3.5
OUTLIER_MIN = 2.0

# Uncertainty the data can't show: the delay's model. A delay with a floor (nobody reacts in
# 0 s) is indistinguishable from a later switch, so its floor is never corrected. Added to
# the anchor's standard error, so the probabilities don't claim a precision they don't have.
ANCHOR_MODEL_STD = 0.3
HALF_NORMAL_SD = math.sqrt(1 - 2 / math.pi)  # sd of |N(0, 1)|
HALF_NORMAL_MEAN = math.sqrt(2 / math.pi)  # mean of |N(0, 1)|

# The anchors spread over hours and days: a cycle off by 1 s shifts the phase by ~50 s an
# hour. Candidate cycles around red + green (seconds)
CYCLE_SEARCH = 3
# When a color is long, every car gets through before it ends: nobody sees it end, so
# only the other color is measured. Try every cycle this color's duration allows.
ONE_SIDED_DURATIONS = range(5, 121)
ONE_SIDED_MIN_ANCHORS = 4  # below this, almost any cycle gathers the anchors

# Enough data for an hour to start or split a timeslot on its own
CONFIDENT_ANCHORS_BOTH = 4  # on each color
CONFIDENT_ANCHORS_ONE_SIDED = 6

MISFIT_CAP = 16.0
DEFAULT_SPREAD = 3.0  # seconds, when a timeslot has too few values to measure a spread
NEW_SLOT_COST = 10.0


# ---------------------------------------------------------------- statistics helpers


def t_quantile(df: float, z: float = Z) -> float:
	"""Student quantile matching `z` for `df` degrees of freedom (Cornish-Fisher expansion)."""
	if df < 1:
		return math.inf
	return z + (z**3 + z) / (4 * df) + (5 * z**5 + 16 * z**3 + 3 * z) / (96 * df**2)


def z_for(tests: int) -> float:
	"""Two-sided normal quantile for CONFIDENCE over `tests` tests at once (Bonferroni)."""
	return statistics.NormalDist().inv_cdf(1 - (1 - CONFIDENCE) / (2 * max(tests, 1)))


def drop_outliers(values: list[float]) -> list[float]:
	if len(values) < 3:
		return list(values)
	median = statistics.median(values)
	mad = statistics.median(abs(v - median) for v in values)
	limit = max(OUTLIER_K * 1.4826 * mad, OUTLIER_MIN)
	return [v for v in values if abs(v - median) <= limit]


def get_mean(values: list[float]) -> int | None:
	return round(statistics.mean(values)) if values else None


def standard_error(values: list[float]) -> float:
	"""Standard error of the mean of `values` (inf: too few values to tell)."""
	return statistics.stdev(values) / math.sqrt(len(values)) if len(values) >= 2 else math.inf


def correct_report_delay(times: list[float], spread: float, error: float, count: int) -> tuple[float, float]:
	"""(corrected anchor, its standard error) from the unwrapped anchor `times`.

	Users always tap *after* the switch: an anchor is the switch plus a positive delay,
	modelled as |N(0, sigma)| (half-normal). Its spread gives sigma, hence its mean
	("moments" correction). `spread` is the standard deviation of one anchor (measured on
	`count` anchors), `error` the standard error of their mean.
	"""
	mean = statistics.mean(times)
	if not math.isfinite(spread) or count < 3:
		return mean, error
	sigma = spread / HALF_NORMAL_SD
	# a standard deviation measured on `count` values is itself off by ~ sd / sqrt(2 (count - 1))
	sigma_error = sigma / math.sqrt(2 * (count - 1))
	return mean - HALF_NORMAL_MEAN * sigma, math.hypot(error, HALF_NORMAL_MEAN * sigma_error)


# ---------------------------------------------------------------- input / output


@dataclass
class Timestamp:
	date: float  # local seconds
	event: int  # SR, SG or AG (SO is turned into SR before the estimation)
	user: str


@dataclass
class Timeslot:
	"""A run of consecutive hours of one light plan (a plan may run at several times of day)."""

	start_hour: int  # local hour the run starts
	estimated: bool  # False: not enough data for this plan
	anchor_origin: int = 0  # local hour the anchor counts from (the plan's start)
	cycle: float = 0.0
	red: float = 0.0  # red duration (orange included)
	red_std: float = 0.0
	anchor: float = 0.0  # a red starts at anchor_origin + anchor + n * cycle (seconds)
	anchor_std: float = 0.0
	anchors: int = 0  # number of anchors the estimate stands on


@dataclass
class Rhythm:
	timeslots: list[Timeslot] = field(default_factory=list)
	# The most recent desynchronization happened between these two local dates (seconds)
	desync: tuple[float, float] | None = None
	orange: float = 0.0  # mean orange duration (0: unknown)


# ---------------------------------------------------------------- estimation


class _EpochData:
	def __init__(self):
		self.periods_red: list[float] = []
		self.periods_green: list[float] = []
		self.anchors_red: list[float] = []
		self.anchors_green: list[float] = []
		self.period_red: int | None = None
		self.period_green: int | None = None
		# The day of an anchor starts at this second of the day (an hour's or a timeslot's start)
		self.shift: float = 0.0
		# What the estimate stands on: "both" colors, only the "red" duration (green anchors),
		# only the "green" one, or None (not enough data)
		self.mode: str | None = None
		self.clean_periods_red: list[float] = []
		self.clean_periods_green: list[float] = []
		self.clean_anchors_red: list[float] = []
		self.clean_anchors_green: list[float] = []

	def extend(self, e: _EpochData):
		self.periods_red.extend(e.periods_red)
		self.periods_green.extend(e.periods_green)
		self.anchors_red.extend(e.anchors_red)
		self.anchors_green.extend(e.anchors_green)


# --- phases (circular values)


def _eval_anchor(cycle: float, value: float) -> float:
	return value - cycle * math.floor(value / cycle)


def _day_time(date: float, shift: float) -> tuple[int, float]:
	"""(day, seconds since that day started) of an anchor."""
	day = math.floor((date - shift) / DAY)
	return day, date - shift - day * DAY


def _by_day(dates: list[float], shift: float) -> dict[int, list[float]]:
	days: dict[int, list[float]] = {}
	for date in dates:
		day, time = _day_time(date, shift)
		days.setdefault(day, []).append(time)
	return days


def _circular_mean(cycle: float, values: list[float], weights: list[float] | None = None) -> float:
	weights = weights or [1.0] * len(values)
	angles = [2 * math.pi * v / cycle for v in values]
	center = math.atan2(
		sum(w * math.sin(a) for w, a in zip(weights, angles)),
		sum(w * math.cos(a) for w, a in zip(weights, angles)),
	)
	return _eval_anchor(cycle, cycle * center / (2 * math.pi))


def _unwrap_anchors(cycle: float, values: list[float]) -> list[float]:
	center = _circular_mean(cycle, values)
	return [center + (v - center + cycle / 2) % cycle - cycle / 2 for v in values]


def _phase_difference(cycle: float, a: float, b: float) -> float:
	return (a - b + cycle / 2) % cycle - cycle / 2


def _resultant(angles: list[float]) -> float:
	return math.hypot(sum(math.sin(a) for a in angles), sum(math.cos(a) for a in angles))


def _concentration(cycle: float, dates: list[float], shift: float) -> float:
	"""How much the phases agree, day by day (robust to desyncs) + all days together
	(rejects wrong multiples). The right cycle scores high on both."""
	if not dates:
		return 0.0
	days = [values for values in _by_day(dates, shift).values() if len(values) >= 2]
	day_count = sum(len(values) for values in days)
	by_days = sum(_resultant([2 * math.pi * v / cycle for v in values]) for values in days) / day_count if day_count else 0.0
	together = _resultant([2 * math.pi * _day_time(d, shift)[1] / cycle for d in dates]) / len(dates)
	return by_days + together


def _day_phases(cycle: float, dates: list[float], shift: float) -> tuple[dict[int, tuple[float, int]], list[float]]:
	"""Each day's mean phase, and every anchor's distance to its day's mean."""
	means: dict[int, tuple[float, int]] = {}
	residuals: list[float] = []
	for day, values in _by_day(dates, shift).items():
		center = _circular_mean(cycle, values)
		means[day] = (center, len(values))
		residuals += [_phase_difference(cycle, v, center) for v in values]
	return means, residuals


def _anchor_spread(cycle: float, dates: list[float], shift: float) -> float:
	"""Spread of one anchor around its day's mean (inf: too few anchors to tell)."""
	means, residuals = _day_phases(cycle, dates, shift)
	freedom = len(residuals) - len(means)
	if freedom < 1:
		return math.inf
	return math.sqrt(sum(r * r for r in residuals) / freedom)


def _clean_anchors(cycle: float, dates: list[float], shift: float) -> list[float]:
	"""The anchors without outliers: far from their day's mean phase."""
	means, _ = _day_phases(cycle, dates, shift)
	residuals = [_phase_difference(cycle, _day_time(d, shift)[1], means[_day_time(d, shift)[0]][0]) for d in dates]
	kept = drop_outliers(residuals)
	return [d for d, r in zip(dates, residuals) if r in kept]


def _anchors_gap(cycle: float, reds: list[float], greens: list[float], shift: float) -> tuple[float, float]:
	"""The red duration as the gap from the red anchors to the green ones, and its standard
	error. Far more precise than the measured durations: the tap delay cancels out."""
	red_means, _ = _day_phases(cycle, reds, shift)
	green_means, _ = _day_phases(cycle, greens, shift)
	days = [day for day in red_means if day in green_means]
	if days:
		gaps = [(green_means[day][0] - red_means[day][0]) % cycle for day in days]
		weights = [float(min(red_means[day][1], green_means[day][1])) for day in days]
		gap = _circular_mean(cycle, gaps, weights)
	else:
		# never both colors the same day: hope the light kept in sync
		gap = (
			_circular_mean(cycle, [_day_time(d, shift)[1] for d in greens])
			- _circular_mean(cycle, [_day_time(d, shift)[1] for d in reds])
		) % cycle
	error = math.hypot(
		_anchor_spread(cycle, reds, shift) / math.sqrt(len(reds)),
		_anchor_spread(cycle, greens, shift) / math.sqrt(len(greens)),
	)
	return gap, error


def _refine_periods(data: _EpochData) -> None:
	data.mode = data.period_red = data.period_green = None
	data.clean_periods_red = drop_outliers(data.periods_red)
	data.clean_periods_green = drop_outliers(data.periods_green)
	data.clean_anchors_red = []
	data.clean_anchors_green = []
	red = get_mean(data.clean_periods_red)
	green = get_mean(data.clean_periods_green)
	shift = data.shift

	if red is not None and green is not None and len(data.anchors_red) >= 2 and len(data.anchors_green) >= 2:
		guess = red + green
		cycle = max(
			range(max(guess - CYCLE_SEARCH, 2), guess + CYCLE_SEARCH + 1),
			# on a tie (too few anchors to tell), stay as close as possible to the guess
			key=lambda c: (
				_concentration(c, data.anchors_red, shift) + _concentration(c, data.anchors_green, shift),
				-abs(c - guess),
			),
		)
		data.clean_anchors_red = _clean_anchors(cycle, data.anchors_red, shift)
		data.clean_anchors_green = _clean_anchors(cycle, data.anchors_green, shift)
		gap, _ = _anchors_gap(cycle, data.clean_anchors_red, data.clean_anchors_green, shift)
		data.period_red = round(gap) % cycle
		data.period_green = cycle - data.period_red
		if data.period_red == 0:
			data.mode = data.period_red = data.period_green = None
			return
		data.mode = "both"
		return

	# One color only: the one whose anchors are the most numerous
	sides = [
		(len(data.anchors_green), "red", red, data.anchors_green),
		(len(data.anchors_red), "green", green, data.anchors_red),
	]
	sides = [side for side in sides if side[2] is not None and side[0] >= ONE_SIDED_MIN_ANCHORS]
	if not sides:
		return
	_, mode, known, anchors = max(sides, key=lambda side: side[0])
	assert known is not None
	cycle = max(
		(known + duration for duration in ONE_SIDED_DURATIONS),
		# on a tie, the shortest: a multiple of the cycle gathers the anchors too
		key=lambda c: (_concentration(c, anchors, shift), -c),
	)
	if mode == "red":
		data.period_red, data.period_green = known, cycle - known
		data.clean_anchors_green = _clean_anchors(cycle, data.anchors_green, shift)
	else:
		data.period_red, data.period_green = cycle - known, known
		data.clean_anchors_red = _clean_anchors(cycle, data.anchors_red, shift)
	data.mode = mode


def _measured(data: _EpochData, red_color: bool) -> bool:
	return data.mode == "both" or data.mode == ("green" if red_color else "red")


def _cycle_of(data: _EpochData) -> int:
	assert data.period_red is not None and data.period_green is not None
	return data.period_red + data.period_green


def _red_estimate(data: _EpochData) -> tuple[float, float, int]:
	"""The red duration, its standard error and how many values it stands on."""
	assert data.period_red is not None and data.period_green is not None
	cycle = _cycle_of(data)
	if data.mode == "both":
		gap, error = _anchors_gap(cycle, data.clean_anchors_red, data.clean_anchors_green, data.shift)
		gap -= cycle * round((gap - data.period_red) / cycle)
		return gap, error, min(len(data.clean_anchors_red), len(data.clean_anchors_green))
	if data.mode == "red":
		values = data.clean_periods_red
		return statistics.mean(values), standard_error(values), len(values)
	values = data.clean_periods_green
	return cycle - statistics.mean(values), standard_error(values), len(values)


def _compatible(group: _EpochData, data: _EpochData) -> bool:
	"""Same cycle, and red durations within the CONFIDENCE interval of their difference."""
	if group.period_red is None or data.period_red is None:
		return False
	if _cycle_of(data) != _cycle_of(group):
		return False
	group_red, group_error, group_count = _red_estimate(group)
	data_red, data_error, data_count = _red_estimate(data)
	df = min(group_count, data_count) - 1
	return abs(data_red - group_red) <= t_quantile(df) * math.hypot(group_error, data_error)


def _confident(data: _EpochData) -> bool:
	if data.mode == "both":
		return min(len(data.clean_anchors_red), len(data.clean_anchors_green)) >= CONFIDENT_ANCHORS_BOTH
	if data.mode == "red":
		return len(data.clean_anchors_green) >= CONFIDENT_ANCHORS_ONE_SIDED
	if data.mode == "green":
		return len(data.clean_anchors_red) >= CONFIDENT_ANCHORS_ONE_SIDED
	return False


def _merged_anchors(data: _EpochData) -> list[float]:
	"""One anchor per timeslot, the red one: the measured red anchors, and the measured green
	ones moved back by the red duration."""
	assert data.period_red is not None
	return (data.clean_anchors_red if _measured(data, True) else []) + [
		a - data.period_red for a in (data.clean_anchors_green if _measured(data, False) else [])
	]


def _sync_periods(cycle: int, dates: list[float], shift: float) -> list[list[float]]:
	"""The anchors split where the light got out of sync: day by day (and within a day, at
	the best cut if its two parts disagree), then consecutive parts whose phases agree are
	merged."""
	spread = _anchor_spread(cycle, dates, shift)
	means, residuals = _day_phases(cycle, dates, shift)
	freedom = len(residuals) - len(means)

	def phase(part: list[float]) -> float:
		return _circular_mean(cycle, [_day_time(d, shift)[1] for d in part])

	def agree(a: list[float], b: list[float], tests: int = 1) -> bool:
		error = spread * math.sqrt(1 / len(a) + 1 / len(b))
		limit = t_quantile(freedom, z_for(tests)) * error
		return abs(_phase_difference(cycle, phase(a), phase(b))) <= limit

	parts: list[list[float]] = []
	days: dict[int, list[float]] = {}
	for date in sorted(dates):
		days.setdefault(_day_time(date, shift)[0], []).append(date)
	for day in sorted(days):
		values = days[day]
		best = None
		cuts = range(2, len(values) - 1)
		for cut in cuts:
			before, after = values[:cut], values[cut:]
			gap = abs(_phase_difference(cycle, phase(after), phase(before)))
			error = spread * math.sqrt(1 / len(before) + 1 / len(after))
			if not agree(before, after, len(cuts)) and (best is None or gap / error > best[0]):
				best = (gap / error, cut)
		parts += [values[: best[1]], values[best[1] :]] if best else [values]

	if not parts:
		return []
	periods = [parts[0]]
	for part in parts[1:]:
		if agree(periods[-1], part):
			periods[-1] = periods[-1] + part
		else:
			periods.append(part)
	return periods


def _fill_hours(timestamps: list[Timestamp]) -> dict[int, _EpochData]:
	"""Durations and anchors of every user's stops, bucketed by local hour of the day."""
	edata = {hour: _EpochData() for hour in range(HOURS_IN_DAY)}
	for hour, data in edata.items():
		data.shift = hour * HOUR

	def handle_epoch(epoch: list[Timestamp]) -> None:
		switches = [ts for ts in epoch if ts.event in (SR, SG)]
		# Corrupted: the same switch reported twice in a row
		if any(i.event == j.event for i, j in pairwise(switches)):
			return
		for i, j in pairwise(switches):
			duration = j.date - i.date
			if not MIN_DURATION <= duration <= MAX_DURATION:
				continue
			hour = math.floor((i.date % DAY) / HOUR)
			if i.event == SR:
				edata[hour].periods_red.append(duration)  # red from SR to SG
				edata[hour].anchors_green.append(j.date)  # green starts at SG
			else:
				edata[hour].periods_green.append(duration)  # green from SG to SR
				edata[hour].anchors_red.append(j.date)  # red starts at SR

	by_user: dict[str, list[Timestamp]] = {}
	for ts in sorted(timestamps, key=lambda ts: ts.date):
		by_user.setdefault(ts.user, []).append(ts)
	for events in by_user.values():
		epoch: list[Timestamp] = []
		for ts in events:
			if epoch and ts.date - epoch[-1].date > EPOCH_GAP:
				handle_epoch(epoch)
				epoch = []
			epoch.append(ts)
			if ts.event == AG:
				handle_epoch(epoch)
				epoch = []
		handle_epoch(epoch)
	return edata


def estimate(timestamps: list[Timestamp]) -> Rhythm:
	"""The rhythm of one light from its SR/SG/AG events (local seconds)."""
	edata = _fill_hours(timestamps)
	for data in edata.values():
		_refine_periods(data)

	class Slot:
		"""A light plan: the hours it runs and their data."""

		def __init__(self, hours: list[int]):
			self.hours: list[int] = []
			self.data = _EpochData()
			self.add(hours)

		def add(self, hours: list[int]):
			self.hours += hours
			for hour in hours:
				self.data.extend(edata[hour])
			self.data.shift = self.start() * HOUR
			_refine_periods(self.data)

		def start(self) -> int:
			"""The hour its days start: the start of its longest run of consecutive hours."""
			hours = set(self.hours)
			if len(hours) == HOURS_IN_DAY or not hours:
				return 0

			def run(hour: int) -> int:
				length = 0
				while (hour + length) % HOURS_IN_DAY in hours:
					length += 1
				return length

			starts = [hour for hour in sorted(hours) if (hour - 1) % HOURS_IN_DAY not in hours]
			return max(starts, key=run)

	def misfit(hour: int, slot: Slot) -> float:
		"""How badly the partial data of `hour` fits `slot` (capped squared normalized errors)."""
		data, model = edata[hour], slot.data
		if model.period_red is None or model.period_green is None:
			return 0.0

		def spread(values: list[float]) -> float:
			return max(statistics.stdev(values), 1.0) if len(values) >= 2 else DEFAULT_SPREAD

		cost = 0.0
		for values, expected, reference in (
			(data.periods_red, model.period_red, model.clean_periods_red),
			(data.periods_green, model.period_green, model.clean_periods_green),
		):
			sd = spread(reference)
			cost += sum(min(((v - expected) / sd) ** 2, MISFIT_CAP) for v in values)
		return cost

	# 1. Confident hours, in the order of the day: join the current timeslot or start one
	known = [hour for hour in range(HOURS_IN_DAY) if _confident(edata[hour])]
	owner: dict[int, Slot] = {}
	slots: list[Slot] = []
	for hour in known:
		if slots and _compatible(slots[-1].data, edata[hour]):
			slots[-1].add([hour])
		else:
			slots.append(Slot([hour]))
		owner[hour] = slots[-1]

	def known_pairs() -> list[tuple[int, int, list[int]]]:
		"""Consecutive confident hours (the day is circular): (hour, next one, hours between)."""
		pairs = []
		for a, b in zip(known, known[1:] + known[:1]):
			between = []
			hour = (a + 1) % HOURS_IN_DAY
			while hour != b:
				between.append(hour)
				hour = (hour + 1) % HOURS_IN_DAY
			pairs.append((a, b, between))
		return pairs

	# 2. Merge neighbouring compatible timeslots until stable
	merged = True
	while merged:
		merged = False
		for a, b, _ in known_pairs():
			previous, current = owner[a], owner[b]
			if previous is not current and _compatible(previous.data, current.data):
				previous.add(current.hours)
				for hour in current.hours:
					owner[hour] = previous
				slots.remove(current)
				merged = True
				break

	# 2b. Dissolve a small timeslot wedged between two parts of one plan
	def size(slot: Slot) -> int:
		return len(slot.data.anchors_red) + len(slot.data.anchors_green)

	dissolved = True
	while dissolved and len(slots) > 2:
		dissolved = False
		runs: list[tuple[Slot, list[int]]] = []
		for hour in known:
			if runs and runs[-1][0] is owner[hour]:
				runs[-1][1].append(hour)
			else:
				runs.append((owner[hour], [hour]))
		if len(runs) > 1 and runs[0][0] is runs[-1][0]:
			runs[0] = (runs[0][0], runs[-1][1] + runs[0][1])
			runs.pop()
		for index, (slot, hours) in enumerate(runs):
			previous, following = runs[index - 1][0], runs[(index + 1) % len(runs)][0]
			if (
				previous is not slot
				and following is not slot
				and sorted(slot.hours) == sorted(hours)
				and size(slot) < min(size(previous), size(following))
				and (previous is following or _compatible(previous.data, following.data))
			):
				slots.remove(slot)
				for hour in hours:
					known.remove(hour)
					del owner[hour]
				if previous is not following:
					previous.add(following.hours)
					for hour in following.hours:
						owner[hour] = previous
					slots.remove(following)
				dissolved = True
				break

	# 3. Hours without a confident estimate between two confident hours: best split by
	#    dynamic programming (end of previous / new timeslots / start of next)
	def split_gap(previous: Slot, following: Slot, gap: list[int]) -> tuple[list[int], list[Slot], list[int]]:
		n = len(gap)
		costs_previous = [misfit(h, previous) for h in gap]
		costs_following = [misfit(h, following) for h in gap]
		new_cost: dict[tuple[int, int], tuple[float, Slot] | None] = {}

		def segment(i: int, j: int) -> tuple[float, Slot] | None:
			if (i, j) not in new_cost:
				slot = Slot(gap[i:j])
				new_plan = (
					_confident(slot.data)
					and not _compatible(previous.data, slot.data)
					and not _compatible(following.data, slot.data)
				)
				new_cost[(i, j)] = (NEW_SLOT_COST + sum(misfit(h, slot) for h in gap[i:j]), slot) if new_plan else None
			return new_cost[(i, j)]

		best = None
		for start in range(n + 1):
			middle: list[tuple[float, list[Slot]] | None] = [None] * (n + 1)
			middle[start] = (0.0, [])
			for j in range(start + 1, n + 1):
				for i in range(start, j):
					before, piece = middle[i], segment(i, j)
					if before is None or piece is None:
						continue
					cost = before[0] + piece[0]
					current = middle[j]
					if current is None or cost < current[0]:
						middle[j] = (cost, before[1] + [piece[1]])
			for end in range(start, n + 1):
				cut = middle[end]
				if cut is None:
					continue
				cost = sum(costs_previous[:start]) + cut[0] + sum(costs_following[end:])
				candidate = (cost, len(cut[1]), -start, -end, cut[1])
				if best is None or candidate[:4] < best[:4]:
					best = candidate
		assert best is not None
		_, _, negative_start, negative_end, new = best
		return gap[: -negative_start], new, gap[-negative_end:]

	if not slots:
		slots = [Slot(list(range(HOURS_IN_DAY)))]  # almost no data: one timeslot
		owner = {hour: slots[0] for hour in range(HOURS_IN_DAY)}
	else:
		splits = [(owner[a], owner[b], split_gap(owner[a], owner[b], between)) for a, b, between in known_pairs() if between]
		for previous, following, (to_previous, new, to_following) in splits:
			previous.add(to_previous)
			following.add(to_following)
			for hour in to_previous:
				owner[hour] = previous
			for hour in to_following:
				owner[hour] = following
			for slot in new:
				slots.append(slot)
				for hour in slot.hours:
					owner[hour] = slot

	estimated = [slot for slot in slots if slot.data.period_red is not None]

	# 4. Desynchronizations: the windows every timeslot sees, crossed
	windows: list[tuple[float, float]] = []
	for slot in estimated:
		periods = _sync_periods(_cycle_of(slot.data), _merged_anchors(slot.data), slot.data.shift)
		windows += [(max(a), min(b)) for a, b in pairwise(periods)]
	desyncs: list[tuple[float, float]] = []
	for begin, end in sorted(windows):
		if desyncs and begin < desyncs[-1][1]:
			desyncs[-1] = (max(desyncs[-1][0], begin), min(desyncs[-1][1], end))
		else:
			desyncs.append((begin, end))
	desync = max(desyncs, key=lambda window: window[1]) if desyncs else None

	# 5. Timeslot statistics
	def timeslot(slot: Slot, start_hour: int) -> Timeslot:
		data = slot.data
		empty = Timeslot(start_hour=start_hour, estimated=False)
		if data.period_red is None or data.period_green is None:
			return empty
		cycle = _cycle_of(data)
		if data.mode == "both":
			red, red_error, _ = _red_estimate(data)
		elif data.mode == "red":
			red, red_error = statistics.mean(data.clean_periods_red), standard_error(data.clean_periods_red)
		else:
			red = cycle - statistics.mean(data.clean_periods_green)
			red_error = standard_error(data.clean_periods_green)

		merged = _merged_anchors(data)
		if not merged:
			return empty
		current = [d for d in merged if desync is None or d >= desync[1]]
		if len(current) < 2:
			current = _sync_periods(cycle, merged, data.shift)[-1]
		spread = _anchor_spread(cycle, merged, data.shift)
		error = spread / math.sqrt(len(current))
		times = _unwrap_anchors(cycle, [_day_time(d, data.shift)[1] for d in current])
		center, error = correct_report_delay(times, spread, error, len(merged))
		error = math.hypot(error, ANCHOR_MODEL_STD)
		# unknown spreads: the phase is anywhere in the cycle
		if not math.isfinite(error):
			error = float(cycle)
		if not math.isfinite(red_error):
			red_error = DEFAULT_SPREAD
		return Timeslot(
			start_hour=start_hour,
			estimated=True,
			anchor_origin=round(data.shift / HOUR),
			cycle=float(cycle),
			red=red,
			red_std=max(red_error, 1e-6),
			anchor=center % cycle,
			anchor_std=max(error, 1e-6),
			anchors=len(merged),
		)

	starts = [hour for hour in range(HOURS_IN_DAY) if owner[hour] is not owner[(hour - 1) % HOURS_IN_DAY]] or [0]
	cache: dict[int, Timeslot] = {}
	result = []
	for hour in starts:
		slot = owner[hour]
		if id(slot) not in cache:
			cache[id(slot)] = timeslot(slot, hour)
		result.append(Timeslot(**{**cache[id(slot)].__dict__, "start_hour": hour}))
	return Rhythm(timeslots=result, desync=desync)


def red_probability(rhythm: Rhythm, t: float) -> float | None:
	"""Probability that the light is red at the local date `t` (seconds), None without an
	estimate for its hour. Continuous: red of cycle n is [A + nC, A + nC + R)."""
	if not rhythm.timeslots:
		return None
	hour = math.floor(t % DAY / HOUR)
	slot = max((s for s in rhythm.timeslots if s.start_hour <= hour), key=lambda s: s.start_hour, default=None)
	if slot is None:
		slot = max(rhythm.timeslots, key=lambda s: s.start_hour)
	if not slot.estimated:
		return None
	elapsed = (t - slot.anchor_origin * HOUR) % DAY
	start = statistics.NormalDist(slot.anchor, slot.anchor_std)
	end = statistics.NormalDist(slot.anchor + slot.red, math.hypot(slot.anchor_std, slot.red_std))
	n0 = math.floor((elapsed - slot.anchor) / slot.cycle)
	return sum(start.cdf(elapsed - n * slot.cycle) - end.cdf(elapsed - n * slot.cycle) for n in range(n0 - 1, n0 + 2))


# ---------------------------------------------------------------- app interface (milliseconds)


def utc_offset_s(date_ms: float, zone: ZoneInfo) -> float:
	"""Offset (seconds) of the zone's local time at the UTC date `date_ms`."""
	offset = datetime.fromtimestamp(date_ms / 1000, tz=timezone.utc).astimezone(zone).utcoffset()
	return offset.total_seconds() if offset else 0.0


def to_local(date_ms: float, zone: ZoneInfo) -> float:
	"""Epoch milliseconds -> local seconds."""
	return date_ms / 1000 + utc_offset_s(date_ms, zone)


def from_local(local_s: float, zone: ZoneInfo) -> float:
	"""Local seconds -> epoch milliseconds."""
	guess = local_s - utc_offset_s(local_s * 1000, zone)
	return (local_s - utc_offset_s(guess * 1000, zone)) * 1000


def prepare(events: list[tuple[float, int, str]], zone: ZoneInfo) -> tuple[list[Timestamp], list[float]]:
	"""(date_ms, type, user) events -> the timestamps of the estimation, and the orange
	durations (seconds). A user's SO starts the red; the SR that follows it is the same
	switch (to red after the amber) and is dropped."""
	timestamps: list[Timestamp] = []
	oranges: list[float] = []
	by_user: dict[str, list[tuple[float, int]]] = {}
	for date_ms, kind, user in events:
		by_user.setdefault(user, []).append((date_ms, kind))
	for user, items in by_user.items():
		items.sort()
		last_orange: float | None = None
		for date_ms, kind in items:
			if kind == SO:
				last_orange = date_ms
				timestamps.append(Timestamp(to_local(date_ms, zone), SR, user))
				continue
			if kind == SR and last_orange is not None:
				# the red that follows the user's amber: the red started at SO already
				duration = (date_ms - last_orange) / 1000
				last_orange = None
				if 0 < duration <= MAX_ORANGE:
					oranges.append(duration)
				continue
			last_orange = None
			if kind in (SR, SG, AG):
				timestamps.append(Timestamp(to_local(date_ms, zone), kind, user))
	return timestamps, oranges


def estimate_light(events: list[tuple[float, int, str]], zone: ZoneInfo) -> Rhythm:
	"""The rhythm of one light from its (date_ms, type, user) events. Dates of the result
	stay in local seconds (see `Rhythm.desync`); timeslot values are durations."""
	timestamps, oranges = prepare(events, zone)
	rhythm = estimate(timestamps)
	oranges = drop_outliers(oranges)
	rhythm.orange = statistics.median(oranges) if len(oranges) >= 3 else 0.0
	return rhythm
