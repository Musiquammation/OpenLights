"""OpenLights HTTP server (protobuf over HTTP POST).

Run from src/:  python -m server.server [--env ../.env] [--debug] [--import]
"""

from __future__ import annotations

import argparse
import logging
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from google.protobuf.message import DecodeError

from . import api, importer
from .config import Config, load_config
from .db import Database

log = logging.getLogger("openlights")
CONTENT_TYPE = "application/x-protobuf"
MAX_BODY = 2 * 1024 * 1024


def make_handler(ctx: api.Context):
	class Handler(BaseHTTPRequestHandler):
		server_version = "OpenLights/" + api.VERSION

		def log_message(self, format, *args):  # noqa: A002 - signature imposed by the base class
			log.debug("%s %s", self.address_string(), format % args)

		def _cors(self) -> None:
			self.send_header("Access-Control-Allow-Origin", "*")
			self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
			self.send_header("Access-Control-Allow-Headers", "Content-Type")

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

		def do_GET(self):  # noqa: N802
			if self.path == "/":
				stats = api.health(ctx, None)
				text = f"OpenLights server {stats.version}: {stats.lights} lights, {stats.events} events\n"
				self._send(200, text.encode(), "text/plain; charset=utf-8")
			else:
				self._send(404, b"not found\n", "text/plain")

		def handle_one_request(self):
			try:
				super().handle_one_request()
			finally:
				ctx.db.release()

		def do_POST(self):  # noqa: N802
			route = api.ROUTES.get(self.path)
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

	stop_import = None
	if args.force_import or importer.needs_import(db):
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
	log.info("%d lights, %d events. Listening on http://%s:%d", db.count_lights(), db.count_events(), cfg.host, cfg.port)
	try:
		server.serve_forever()
	except KeyboardInterrupt:
		log.info("stopping")
	finally:
		if stop_import is not None:
			stop_import.set()
		server.server_close()
	return 0


if __name__ == "__main__":
	sys.exit(main())
