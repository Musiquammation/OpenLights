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
- `src/client/app/model/prediction.ts` is the **basic** rhythm estimator (most recent
  durations). The statistical method will replace its internals: keep the exported
  functions `computeSchedule`, `colorAt`, `greenWindows`, `confidenceOf`, `predict` stable.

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

## Environment files
`.env` (dev), `.env.prod` (`make android build`), `.env.example` (versioned).
Sections `# SHARED`, `# SERVER`, `# CLIENT`: the client only receives SHARED + CLIENT.
Adding a client option: add it to the three files, then to `Options`/`DEFAULT_OPTIONS`
in `src/client/app/options.ts`.

## Commands
make cannot take `-flag` after a target: use `--` or drop the dash.
- `make client -- -debug` / `make client debug` – vite dev server, reloads on change
- `make server -- -debug` – server with verbose logs and seeded events (`import` re-imports OSM)
- `make checklang` – tsc + python compile + proto codegen
- `make check`, `make check -- -last`, `make check section 3`
- `make android build` – APK in `android/app/build/outputs/apk/debug/`

Always finish a change with `make checklang` and `make check`.
