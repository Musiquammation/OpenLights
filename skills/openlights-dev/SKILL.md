---
name: openlights-dev
description: Layout, conventions and commands of the OpenLights repository (Capacitor/TypeScript client, Python server, protobuf). Use before changing anything in this repository.
---

# OpenLights development

## Conventions
- Indent with **tabs**. Code, comments and files in **English**.
- TypeScript imports use `@/` for `src/` (`@/client/app/clock`).
- Dates always come from `clock.now()` (`src/client/app/clock.ts`), never `Date.now()`:
  `TIME_SPEED` in `.env` accelerates the app time for tests.
- Every light event (date, type, user) is kept forever on the server.
- Python never writes bytecode: every script runs `python -B` and the Makefile exports
  `PYTHONDONTWRITEBYTECODE=1`. There is no `__init__.py` (namespace packages); both
  `__pycache__/` and `__init__.py` are git-ignored. Run Python through make or the scripts.
- Rhythm: the server estimates it from the whole history (`src/server/rhythm.py`, see the
  `light-rhythm` skill) and sends it as `Light.rhythm`; `src/client/app/model/prediction.ts`
  builds the schedule and P(red) from it, and falls back on the **basic** estimator (most
  recent durations) without an estimate or when live reports contradict it.
- Admin mode (Settings → Admin key = the server's `ADMIN_KEY`): purple tools create a light
  (`+` button), move one (its sheet → Move) along a road or delete one (its sheet → Delete, after a
  `confirm`); roads come from Overpass through
  `/api/admin/roads`, the server snaps the light and computes its approach road
  (`importer.place_light`). Such lights are `manual`: an OSM import never moves them; a created
  light has a negative `osm_node_id`. A deleted light is only flagged (`lights.deleted`, and `manual`
  so an import keeps it deleted): every query skips it, its events stay.
- Each light knows the OSM way it stands on (the way of its approach): `lights.road` (JSON),
  `Light.road` (`LightRoad`: name, ref, highway, maxspeed, oneway, lanes), filled by the import
  (`importer.road_of`, `IMPORT_VERSION` 3) and by `place_light`. Older databases need
  `make server import` to get it.
- Speed limits: the import also stores every drivable way of the area with its limit per
  direction (`speed_roads` table, `importer.speed_limits`: maxspeed:forward/backward, maxspeed,
  zone tags such as `zone:maxspeed=FR:30`, living_street = 20; 0 when unknown, the way is kept
  for matching). `/api/roads/speed` (Box) serves them; the client loads ~1 km cells around and
  ahead of the driver (`sync/speedRoads.ts`, IndexedDB `speedCells`), matches the fix on a road
  going its way (`model/speedLimit.ts`) and shows the limit as a sign at the top right of the speed.
- Map: MapLibre with OpenFreeMap vector tiles (`MAP_STYLE_URL`), through the `olmap://` protocol
  of `src/client/app/map/offlineTiles.ts` (offline tiles "v/z/x/y" in IndexedDB, zoom ≤ 14).
  MapLibre zooms are one less than Leaflet zooms. The camera loop of `mapView.ts` never calls
  `jumpTo` while a finger, the mouse or the wheel acts on the map: it would cancel the gesture.
  `gestures.ts` sets the pinch rotation threshold (degrees).
  Camera while following: the position is kept at a screen point (`anchor`) that glides to the
  point of the mode (heading up: low on the visible map; north up: its middle; framing the next
  light: both centered), always inside the map left visible by the search bar/strips
  (`topInset`) and the dashboard (`bottomInset`). Framing a light, the user may only zoom out
  (`frameOffset` ≤ 0). `zoomScale.ts`: on touch screens, a finger held on the right edge shows a
  zoom scale. `dots.html` still uses Leaflet + `TILE_URL`.
- Event dates are the client's (`clock.now()` at the tap, the GPS fix date for AG), never
  the reception date.

## Layout
- `protocols/openlights.proto` – the only contract between client and server.
- `client/` – web root: `index.html`, `dots.html` (GPS simulator), `style.css`,
  generated `options.js` (from `.env`), `public/protocols` (symlink to `protocols/`).
- `src/client/main.ts` – boot: load providers → `debug()` (if -debug) → check providers → `startApp()`.
- `src/client/app/` – app code: `providers/`, `model/`, `storage/`, `net/`, `sync/`, `map/`, `ui/`.
- `src/client/debug/` – `debug.ts`, the dots simulator page, tests (`tests/sN_*.test.ts`).
- `src/server/` – Python server (stdlib HTTP + sqlite). `api.py` handlers, `db.py`, `importer.py` (Overpass).
- `src/server/debug/` – `seed.py` (fake events for -debug), `testserver.py`, tests (`tests/sN_*.py`).
- `scripts/` – everything the Makefile runs.
- `dist/` (git-ignored) – `dist/client`: web build (Capacitor `webDir`), `dist/data`: server SQLite database.

## Environment files
`.env` (what runs locally), `.env.prod` (`make prod`, `make admin`, `make gh-pages`, `make android build`:
they stop without it), `.env.example` (versioned; the production server reads it, Northflank environment
variables replace its SHARED/SERVER values, `ADMIN_KEY` is a Northflank secret).
Sections `# SHARED`, `# SERVER`, `# CLIENT`: the client only receives SHARED + CLIENT.
Adding a client option: add it to the three files, then to `Options`/`DEFAULT_OPTIONS`
in `src/client/app/options.ts`.

## Commands
make cannot take `-flag` after a target: use `--` or drop the dash.
- `make client -- -debug` / `make client debug` – vite dev server, reloads on change
- `make server -- -debug` – server with verbose logs and seeded events around `GPS_DOTS_STARTPOS`
  (`import` re-imports OSM: the city `OSM_IMPORT_AREA`, or `OSM_IMPORT_BBOX` when it is empty,
  plus the speed limits of the motorways in `OSM_MOTORWAY_BBOX`;
  the server never imports by itself)
- `make prod [-- -nodb]` – deploys `master` to the `prod` branch (Northflank) and carries the
  production database over the redeploy, then publishes the web client (`make gh-pages`); `make admin -- status|version|download|upload <file>`
- `make checklang` – tsc + python compile + proto codegen
- `make check`, `make check -- -last`, `make check section 3`
- `make android build [-- -debug]` – APK in `android/app/build/outputs/apk/debug/` (`.env.prod`; with debug: `.env` and the debug options)

Always finish a change with `make checklang` and `make check`.
