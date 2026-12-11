---
name: light-rhythm
description: The statistical method that estimates a traffic light's rhythm (red/green durations, phase, timeslots, desynchronizations) from users' SR/SG/AG events, and the probability that it is red at a given date. Use when implementing or changing the rhythm estimation (replacing the basic estimator of src/client/app/model/prediction.ts) or the prediction shown to drivers.
---

# Light rhythm estimation

The reference prototype is `draft/test.py` (git-ignored, Python, seconds). This skill is
self-contained: everything needed to port it is below. Units here are seconds; the app
uses epoch **milliseconds** (`date_ms`).

## Model of a light

- A light runs **plans**. A plan = (start hour, red duration R, green duration G). It runs
  every day from its start hour until the next plan's start hour. Each plan **restarts
  the cycle red** at its start hour (cutting the previous cycle short).
- Cycle C = R + G. Within a plan, red starts at `anchor + n·C`.
- **Anchor**: the date red starts, modulo C, counted from the timeslot's start hour.
  Anchors are only comparable within one day: a day is not a whole number of cycles,
  and each plan restarts at its start hour.
- **Desynchronization**: the light's clock jumps (and stays shifted). Durations are
  unchanged, the anchor moves. All timeslots shift at once.
- Orange: the prototype only knows red/green. In the app, treat SO→SR as part of
  "not green" (or extend: estimate O like R, anchored on the red anchor).

## Events (what users send)

| Event | Meaning | Precision |
|---|---|---|
| SR / SG | user tapped "switched to red / green" | **late** by a human reaction delay (always > 0) |
| AG | car crossed the stop line (GPS) | exact date, no human delay; may be a little after red (amber crossing) |
| AR | never sent | – |

Key fact: **a duration is a difference of two taps, so the delay cancels out; an anchor
is a single tap, so it carries the full delay** (≈ 1–1.5 s). Not correcting it was the
main source of error near switches.

## Pipeline

### 1. Pairs, per user
For each user, split their events into **epochs** at every AG (a user's epoch = what they
saw while waiting at one light). Drop an epoch with two consecutive identical events
(corrupted). In an epoch, consecutive pairs give:
- SR→SG: one red duration `SG − SR`, and one **green anchor** `SG`
- SG→SR: one green duration `SR − SG`, and one **red anchor** `SR`

Bucket every value by the **hour of the day** of its first event (24 buckets).

### 2. Per hour (or per group of hours): durations, cycle, anchors
- Drop outliers (median ± max(3.5 · 1.4826 · MAD, 2 s)).
- Initial guess `C0 = round(mean(R)) + round(mean(G))`. The mean is too noisy to get C to
  the second, and a 1 s error drifts the phase by ~50 s/hour.
- **Cycle search**: for each candidate `C ∈ [C0 − 3, C0 + 3]`, score how well the anchors
  gather on the circle of period C (resultant length of `2π · t / C`), computed both
  *day by day* (robust to desyncs) and *all days together* (rejects wrong multiples).
  Keep the best; on a tie, the closest to C0.
- **One color only** (a long color nobody sees end: every car crosses before it ends):
  try `C = known + d` for d in 5…120 s, keep the best concentration, shortest on a tie.
  Needs ≥ 4 anchors.
- **Red duration from anchors**: R = circular gap between the day's mean green anchor and
  mean red anchor (weighted average over days). Far more precise than measured durations,
  and the tap delay, common to both, cancels.
- Phases are circular: always use circular means and unwrap around them before a plain
  mean / standard deviation.

### 3. Timeslots (detecting plan changes)
1. Hours with a *confident* estimate (≥ 4 anchors of each color, or ≥ 6 one-sided), in
   order: join the current timeslot if **compatible** (same C, and red durations within
   the Student interval of their difference at CONFIDENCE = 0.99), else start a new one.
2. Merge neighbouring compatible timeslots (the day is circular) until stable.
3. Dissolve a small timeslot wedged between two compatible ones (noise, not a plan).
4. Hours without enough data between two confident hours: choose by dynamic programming
   the split (end of previous / new timeslots / start of next) minimizing a misfit cost
   (capped squared normalized duration errors, 10 per new timeslot).

Each timeslot's day starts at its start hour (`anchor_origin`).

### 4. Desynchronizations
Per timeslot, merge red anchors with green anchors moved back by R. Day by day, cut a
day where its two parts disagree (Bonferroni over the cut positions), then merge
consecutive parts whose phases agree (difference within `t · spread · √(1/a + 1/b)`).
Each disagreement is a window where the clock jumped; overlap the windows of all
timeslots → dates of the desynchronizations. Only anchors after the most recent one
are used for the current anchor (fall back to the timeslot's last synced period if
fewer than 2).

### 5. Anchor estimate — correct the tap delay
```
spread = std of one anchor around its day's mean (all anchors of the timeslot)
mean   = mean of the current (unwrapped) anchors
error  = spread / √n
# delay modelled as |N(0, σ)| (half-normal):
σ      = spread / √(1 − 2/π)
anchor = mean − σ · √(2/π)                     # "moments" (default)
error  = hypot(error, √(2/π) · σ / √(2(n−1)), ANCHOR_MODEL_STD)
```
- `ANCHOR_MODEL_STD = 0.3 s`: uncertainty the data cannot show. A delay with a floor
  (nobody reacts in 0 s) is indistinguishable from a later switch, so that floor is never
  corrected. This term keeps probabilities calibrated.
- Alternative "quantile": anchor = 5 % quantile − 0.063 σ. Less model-dependent, but
  breaks with early taps. Keep "moments" unless field data says otherwise.
- Never round the anchor or the red duration to the second (keep the exact mean).

### 6. Output per timeslot
`{ start_hour, cycle C, red ~ N(μR, σR), anchor ~ N(μA, σA), desync window }`.
Green = C − R (same unknown: do not sum over it separately).

## Probability that the light is red at date t

Continuous, no integer bins (bins move the switch by up to 0.5 s):
```
slot    = timeslot of the hour of t (last one started; before the first, the previous day's last)
x       = (t − slot.start_hour) mod DAY          # seconds since the timeslot's start
n0      = floor((x − μA) / C)
P(red)  = Σ_{n=n0−1}^{n0+1} [ Φ((x − nC − μA) / σA) − Φ((x − nC − μA − μR) / hypot(σA, σR)) ]
```
(valid since R > 0: red of cycle n is [A + nC, A + nC + R)). Time to the next switch,
green windows and the speed advice follow from the same distributions; show the range
`μ ± 2σ` rather than a single second when σ is large.

## Porting to the app

**Done**: `src/server/rhythm.py` (port, tests in `src/server/debug/tests/s2_rhythm.py`,
fast simulator `src/server/debug/rhythm_sim.py`), cached per light in the `rhythms` table
and sent as `Light.rhythm` (`api.light_rhythm`); client side in `prediction.ts`
(`rhythmSchedule`, `redProbability`, `rhythmConfidence`). Additions to the prototype: a
user's epoch also ends after `EPOCH_GAP` (300 s) without event and at the end of their
history; SO starts the red and the SR after it is dropped (orange = median SO→SR).
Known limit inherited from the prototype: dropping outliers of the (skewed) tap delays
shrinks the measured anchor spread, so errors are underestimated and one plan is
sometimes split into several timeslots (harmless for the prediction, each part is
estimated on its own).

- **Where**: the estimation needs a light's *full* event history and is heavy (cycle
  search, DP). Do it on the **server** (Python, close to the prototype), on new events
  or periodically, and send the per-timeslot estimate in the protocol (new message,
  see the `protocol-change` skill). `Light.events` only carries recent events.
  The client keeps the cached estimate for offline use and computes `P(red)`,
  `colorAt`, `greenWindows` from it.
- Keep the public API of `src/client/app/model/prediction.ts` (`computeSchedule`,
  `colorAt`, `greenWindows`, `confidenceOf`, `predict`) and replace its internals; keep
  the basic estimator as a fallback when the server has no estimate (too few events).
- **Local time**: the prototype uses `t mod 86400` (UTC). Plans follow the city's local
  time: compute hours/days in the light's time zone, and handle DST days (23 h / 25 h).
- Milliseconds everywhere in the app; keep durations as floats.
- `confidenceOf`: map large σA / a recent desync window / no estimate for the hour to
  `stale` / `desync` / `none`. AG events crossing a predicted red (beyond the amber
  tolerance) are still the best live desync signal.

## Validation

- Simulate with the prototype's `generate_timestamps` (cars, braking, Poisson arrivals,
  `user_population`, `desyncs`): fast (~25 s per simulated day).
- Shift the light's clock by a non-integer amount (`desyncs=[(0, 0.4)]`): a true anchor
  on a whole second hides rounding errors.
- Test several delay models, not only the generator's half-normal: lognormal, gamma,
  `0.5 s + |N|`, and a few % of early taps.
- Measure around every switch of the day, both ways, on a half-second grid, with the
  **Brier score** `mean (p − truth)²` and the switch bias (where p crosses ½ minus the
  true switch). Mean |p − truth| rewards overconfidence, and evaluating exactly at the
  switch instant penalizes an honest p ≈ ½.

Reference results (one simulated day, red 50 s / green 20 s, 1 % of drivers using the app):

| Delay model | no correction | moments + continuous + 0.3 s |
|---|---|---|
| half-normal σ = 2 | bias +1.70 s, Brier 0.42 | +0.08 s, 0.04 |
| half-normal + 5 % early | +1.60 s, 0.39 | −0.01 s, 0.03 |
| lognormal, median 1 s | +1.08 s, 0.31 | +0.37 s, 0.10 |
| 0.5 s + half-normal σ = 1 | +1.37 s, 0.34 | +0.54 s, 0.14 |

## Known limit and next steps

The common floor of human reaction time cannot be recovered from SR/SG alone. Options:
- calibrate once in the field (film a few lights) and subtract a constant offset;
- use AG (exact GPS dates) as hard bounds on the phase (loose in simulation: ±2 s);
- per-user calibration against the consensus (removes differences between users,
  not the shared delay);
- UX: tap on amber (predictable), or detect the color with the camera.
