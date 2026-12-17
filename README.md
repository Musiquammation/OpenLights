# OpenLights

Mobile app that predicts when the traffic light ahead turns green/orange/red and advises the
speed range that reaches it at green, from light synchronizations shared by drivers.

- **Drive mode**: speed with the speed limit of the road (OpenStreetMap), optional navigation, light ahead with countdown and advised speed range.
- **Training mode**: report the light switches (red/orange/green), link synchronized lights,
  define an intersection phase order, report outages. Passing a light sends an `AG` event.

Client: Capacitor + TypeScript + Alpine.js + MapLibre (OpenFreeMap vector tiles; the GPS simulator page uses Leaflet). Server: Python + SQLite. Protocol: protobuf.

## Quick start

	cp .env.example .env          # and .env.prod for Android builds
	make install
	make server import            # imports the lights of OSM_IMPORT_AREA (Maisons-Alfort), never automatic
	make server -- -debug
	make client -- -debug         # http://localhost:5173 (+ GPS simulator tab)

Production: the server runs from the `Dockerfile` (Northflank, which builds the `prod` branch:
pushing `master` deploys nothing). Every deployment restarts with an empty database, so deploy with
`make prod`: it downloads the production database, pushes `master` to `prod`, waits until
`GET /api/version` answers the new `VERSION_CODE` (`src/server/version.py`, checked every 5 s),
then overwrites the new database with the saved one (`make prod -- -nodb` skips the database).
A restart of the container also empties it (no persistent volume): `make prod` then stops,
and `make prod -- -db <file>` deploys and restores `<file>` (a backup of `dist/data/backups/`).
The admin endpoints need `ADMIN_KEY`: in the SERVER section of `.env` on your machine, and as a
secret environment variable on Northflank. `make admin -- status | version | download [file] |
upload <file>` runs them by hand (backups land in `dist/data/backups/`).
`make gh-pages` builds the browser version with `.env.prod` and publishes it on the `gh-pages`
branch (GitHub Pages).

Other targets: `make checklang`, `make check [-- -last | -section N]`, `make android build`.
See `skills/openlights-dev/SKILL.md` for the layout and conventions.
