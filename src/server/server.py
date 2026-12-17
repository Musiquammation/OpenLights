"""OpenLights HTTP server (protobuf over HTTP POST).

Run from src/:  python -m server.server [--env ../.env] [--debug] [--import]
"""

from __future__ import annotations

import argparse
import hmac
import logging
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from google.protobuf.message import DecodeError

from . import api, importer, roads
from .config import Config, load_config
from .db import Database
from .version import VERSION_CODE

log = logging.getLogger("openlights")
CONTENT_TYPE = "application/x-protobuf"
MAX_BODY = 2 * 1024 * 1024
# Largest database accepted by PUT /admin/db
MAX_ADMIN_BODY = 1024 * 1024 * 1024
SQLITE_TYPE = "application/vnd.sqlite3"


def make_handler(ctx: api.Context):
	class Handler(BaseHTTPRequestHandler):
		server_version = "OpenLights/" + api.VERSION

		def log_message(self, format, *args):  # noqa: A002 - signature imposed by the base class
			log.debug("%s %s", self.address_string(), format % args)

		def _cors(self) -> None:
			self.send_header("Access-Control-Allow-Origin", "*")
			self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
			self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

		def _send(self, status: int, body: bytes, content_type: str = CONTENT_TYPE) -> None:
			self.send_response(status)
			self._cors()
			self.send_header("Content-Type", content_type)
			self.send_header("Content-Length", str(len(body)))
			self.end_headers()
			self.wfile.write(body)

		def do_OPTIONS(self):  # noqa: N802
			self.send_response(204)
			self._cors()
			self.send_header("Content-Length", "0")
			self.end_headers()

		def _text(self, status: int, text: str) -> None:
			self._send(status, (text + "\n").encode(), "text/plain; charset=utf-8")

		def _admin_refusal(self) -> tuple[int, str] | None:
			"""Admin endpoints need "Authorization: Bearer <ADMIN_KEY>": (status, reason) otherwise."""
			if not ctx.cfg.admin_key:
				return 404, "admin endpoints disabled (no ADMIN_KEY)"
			given = self.headers.get("Authorization", "").removeprefix("Bearer ").strip()
			if not hmac.compare_digest(given.encode(), ctx.cfg.admin_key.encode()):
				log.warning("admin %s %s refused (bad key) from %s", self.command, self.path, self.address_string())
				return 403, "bad admin key"
			return None

		def _is_admin(self) -> bool:
			"""Checks the admin key; sends the error (text) otherwise."""
			refusal = self._admin_refusal()
			if refusal:
				self._text(*refusal)
			return refusal is None

		def do_GET(self):  # noqa: N802
			if self.path == "/":
				stats = api.health(ctx, None)
				text = f"OpenLights server {stats.version} (code {VERSION_CODE}): {stats.lights} lights, {stats.events} events"
				self._text(200, text)
			elif self.path == "/api/version":
				self._text(200, str(VERSION_CODE))
			elif self.path == "/admin/check":
				if self._is_admin():
					self._text(200, f"ok {VERSION_CODE} {ctx.db.count_lights()} {ctx.db.count_events()}")
			elif self.path == "/admin/db":
				if self._is_admin():
					data = ctx.db.export_bytes()
					log.info("admin: database downloaded (%d bytes)", len(data))
					self._send(200, data, SQLITE_TYPE)
			else:
				self._send(404, b"not found\n", "text/plain")

		def do_PUT(self):  # noqa: N802
			if self.path != "/admin/db":
				self._text(404, "not found")
				return
			if not self._is_admin():
				return
			length = int(self.headers.get("Content-Length") or 0)
			if length <= 0 or length > MAX_ADMIN_BODY:
				self._text(413 if length > 0 else 400, f"database size {length} out of range")
				return
			try:
				ctx.db.restore_bytes(self.rfile.read(length))
			except ValueError as error:
				log.info("admin: database refused: %s", error)
				self._text(400, str(error))
				return
			lights, events = ctx.db.count_lights(), ctx.db.count_events()
			log.warning("admin: database overwritten (%d bytes): %d lights, %d events", length, lights, events)
			self._text(200, f"ok {lights} lights, {events} events")

		def handle_one_request(self):
			try:
				super().handle_one_request()
			finally:
				ctx.db.release()

		def do_POST(self):  # noqa: N802
			route = api.ROUTES.get(self.path)
			if route is None and self.path in api.ADMIN_ROUTES:
				refusal = self._admin_refusal()
				if refusal:
					self._send(refusal[0], api.pb.Ack(ok=False, message=refusal[1]).SerializeToString())
					return
				route = api.ADMIN_ROUTES[self.path]
			if route is None:
				self._send(404, api.pb.Ack(ok=False, message="unknown endpoint").SerializeToString())
				return
			length = int(self.headers.get("Content-Length") or 0)
			if length > MAX_BODY:
				self._send(413, api.pb.Ack(ok=False, message="body too large").SerializeToString())
				return
			request_type, handler = route
			try:
				request = request_type.FromString(self.rfile.read(length))
				response = handler(ctx, request)
			except (DecodeError, api.ApiError) as error:
				log.info("400 %s: %s", self.path, error)
				self._send(400, api.pb.Ack(ok=False, message=str(error)).SerializeToString())
				return
			except Exception:  # pragma: no cover - logged for debugging
				log.exception("500 %s", self.path)
				self._send(500, api.pb.Ack(ok=False, message="internal error").SerializeToString())
				return
			log.debug("200 %s", self.path)
			self._send(200, response.SerializeToString())

	return Handler


def create_server(cfg: Config, db: Database, port: int | None = None) -> ThreadingHTTPServer:
	ctx = api.Context(db=db, cfg=cfg)
	server = ThreadingHTTPServer((cfg.host, cfg.port if port is None else port), make_handler(ctx))
	server.daemon_threads = True
	server.ctx = ctx  # type: ignore[attr-defined]
	return server


def main(argv: list[str] | None = None) -> int:
	parser = argparse.ArgumentParser(description="OpenLights server")
	parser.add_argument("--env", default=None, help="path of the .env file")
	parser.add_argument("--debug", action="store_true", help="verbose logs and synthetic events")
	parser.add_argument("--import", dest="force_import", action="store_true", help="re-import lights from OSM")
	args = parser.parse_args(argv)

	logging.basicConfig(
		level=logging.DEBUG if args.debug else logging.INFO,
		format="%(asctime)s %(levelname)-5s %(name)s: %(message)s",
		datefmt="%H:%M:%S",
	)
	cfg = load_config(args.env)
	db = Database(cfg.db_path)
	log.info("database %s", cfg.db_path)

	# The lights are only imported on demand (--import, `make server import`): a server
	# never downloads OSM by itself, the production database is restored by `make prod`
	stop_import = None
	if not args.force_import and importer.needs_import(db):
		if db.count_lights() == 0:
			log.warning("no light in the database: run `make server import` (or `make admin upload <file>`)")
		else:
			log.warning("the lights come from an older importer: `make server import` refreshes them")
	if args.force_import:
		if args.debug:
			# The synthetic events need the lights: one import before seeding them
			try:
				importer.run_import(db, cfg)
			except Exception as error:
				log.error("OSM import failed: %s", error)
		else:
			# Retried in the background while the database has no light (busy Overpass)
			_, stop_import = importer.start_import(db, cfg)

	if args.debug:
		from .debug.seed import seed_events

		seed_events(db, cfg)

	server = create_server(cfg, db)
	# The road cells older than a week are downloaded again: changes are logged, the lights
	# on a changed road are marked to be checked
	_, stop_roads = roads.start_refresh(server.ctx.roads)  # type: ignore[attr-defined]
	log.info("%d road cells, %d roads", db.count_road_cells(), db.count_roads())
	log.info("%d lights, %d events. Listening on http://%s:%d", db.count_lights(), db.count_events(), cfg.host, cfg.port)
	try:
		server.serve_forever()
	except KeyboardInterrupt:
		log.info("stopping")
	finally:
		stop_roads.set()
		if stop_import is not None:
			stop_import.set()
		server.server_close()
	return 0


if __name__ == "__main__":
	sys.exit(main())
