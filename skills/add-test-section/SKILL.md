---
name: add-test-section
description: Add tests to OpenLights (sections, file naming, how check.sh finds them). Use when writing or moving tests.
---

# Adding tests

Tests are grouped in numbered **sections**; one section may contain client and server tests.

- Client: `src/client/debug/tests/sN_<name>.test.ts` (vitest, happy-dom, fake-indexeddb).
  `setup.ts` sets `window.OPTIONS` (TIME_SPEED=10) before any import; helpers in `helpers.ts`.
- Server: `src/server/debug/tests/sN_<name>.py` (unittest, run from `src/` as
  `server.debug.tests.sN_<name>`). Shared OSM fixture: `server/debug/fixtures.py`.

Current sections: 1 core/config, 2 prediction, 3 storage/sync/database, 4 protocol/API,
5 simulation (providers, TIME_SPEED, client ↔ real Python server via `testserver.py`).

A new section is just a new number: `make check -- -last` runs the highest one.
Close sqlite databases (`db.close()`) in tearDown: warnings are shown by unittest.
For time-dependent client code use `vi.useFakeTimers()`: the app clock reads `Date.now()`.
