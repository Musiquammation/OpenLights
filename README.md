# OpenLights

Mobile app that predicts when the traffic light ahead turns green/orange/red and advises the
speed range that reaches it at green, from light synchronizations shared by drivers.

- **Drive mode**: speed, optional navigation, light ahead with countdown and advised speed range.
- **Training mode**: report the light switches (red/orange/green), link synchronized lights,
  define an intersection phase order, report outages. Passing a light sends an `AG` event.

Client: Capacitor + TypeScript + Alpine.js + Leaflet. Server: Python + SQLite. Protocol: protobuf.

## Quick start

	cp .env.example .env          # and .env.prod for Android builds
	make install
	make server -- -debug         # imports the lights of OSM_IMPORT_AREA (Maisons-Alfort) on first start
	make client -- -debug         # http://localhost:5173 (+ GPS simulator tab)

Production: the server runs from the `Dockerfile` (Northflank); `make gh-pages` builds the
browser version with `.env.prod` and publishes it on the `gh-pages` branch (GitHub Pages).

Other targets: `make checklang`, `make check [-- -last | -section N]`, `make android build`.
See `skills/openlights-dev/SKILL.md` for the layout and conventions.
