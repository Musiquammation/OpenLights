"""Test server for the client integration tests (section 5).

	python -m server.debug.testserver --db /tmp/x.sqlite
prints "PORT <port>" once listening (port chosen by the OS).
"""

from __future__ import annotations

import argparse
import sys

from ..config import Config
from ..db import Database
from ..importer import import_data, import_speed_roads
from ..server import create_server
from .fixtures import OVERPASS


def main() -> int:
	parser = argparse.ArgumentParser()
	parser.add_argument("--db", required=True)
	args = parser.parse_args()
	cfg = Config(host="127.0.0.1", db_path=args.db)  # type: ignore[arg-type]
	db = Database(args.db)
	if db.count_lights() == 0:
		import_data(db, cfg, OVERPASS)
		import_speed_roads(db, OVERPASS)
	server = create_server(cfg, db, port=0)
	print(f"PORT {server.server_address[1]}", flush=True)
	try:
		server.serve_forever()
	except KeyboardInterrupt:
		pass
	return 0


if __name__ == "__main__":
	sys.exit(main())
