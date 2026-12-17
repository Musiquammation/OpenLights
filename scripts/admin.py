"""Admin commands of an OpenLights server (make admin -- <command>).

	status             checks the key: prints "ok <version code> <lights> <events>"
	version            prints the VERSION_CODE the server runs (public, no key)
	download [file]    saves the server database (default dist/data/backups/prod-<date>.sqlite)
	                   and prints the path of the file
	upload <file>      OVERWRITES the server database with <file>

Needs .env.prod (the production), and stops without it: the server is its SERVER_URL (or the
environment variable OPENLIGHTS_URL), the key its ADMIN_KEY in the SERVER section (or the
environment variable ADMIN_KEY), the same value as the Northflank secret. The ADMIN_KEY of .env
only serves the local server. Only the standard library: runs with any python3.
"""

from __future__ import annotations

import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROD_ENV = ROOT / ".env.prod"


def env_value(path: Path, key: str) -> str:
	if not path.exists():
		return ""
	for line in path.read_text(encoding="utf8").splitlines():
		name, sep, value = line.strip().partition("=")
		if sep and name.strip() == key:
			return value.strip().strip("\"'")
	return ""


def prod_value(key: str) -> str:
	if not PROD_ENV.exists():
		sys.exit("[admin] .env.prod is missing (copy .env.example, set SERVER_URL and ADMIN_KEY)")
	return env_value(PROD_ENV, key)


def server_url() -> str:
	url = os.environ.get("OPENLIGHTS_URL") or prod_value("SERVER_URL")
	if not url:
		sys.exit("[admin] no server: set SERVER_URL in .env.prod (or OPENLIGHTS_URL)")
	return url.rstrip("/")


def admin_key() -> str:
	key = os.environ.get("ADMIN_KEY") or prod_value("ADMIN_KEY")
	if not key:
		sys.exit("[admin] no key: set ADMIN_KEY in the SERVER section of .env.prod (the Northflank secret)")
	return key


def request(method: str, path: str, data: bytes | None = None, key: bool = True, timeout: float = 600) -> bytes:
	headers = {"Authorization": f"Bearer {admin_key()}"} if key else {}
	if data is not None:
		headers["Content-Type"] = "application/vnd.sqlite3"
	req = urllib.request.Request(server_url() + path, data=data, method=method, headers=headers)
	try:
		with urllib.request.urlopen(req, timeout=timeout) as response:
			return response.read()
	except urllib.error.HTTPError as error:
		message = error.read().decode(errors="replace").strip()
		sys.exit(f"[admin] {method} {path}: HTTP {error.code} {message}")
	except (urllib.error.URLError, TimeoutError) as error:
		sys.exit(f"[admin] {method} {path}: {getattr(error, 'reason', error)}")


def main(argv: list[str]) -> int:
	command, args = (argv[0], argv[1:]) if argv else ("", [])
	if command == "status":
		print(request("GET", "/admin/check", timeout=30).decode().strip())
	elif command == "version":
		print(request("GET", "/api/version", key=False, timeout=30).decode().strip())
	elif command == "download":
		data = request("GET", "/admin/db")
		if not data.startswith(b"SQLite format 3\0"):
			sys.exit("[admin] the server did not send a SQLite database")
		target = Path(args[0]) if args else ROOT / "dist/data/backups" / time.strftime("prod-%Y%m%d-%H%M%S.sqlite")
		target.parent.mkdir(parents=True, exist_ok=True)
		target.write_bytes(data)
		print(f"[admin] {len(data)} bytes saved", file=sys.stderr)
		print(target)
	elif command == "upload" and len(args) == 1:
		data = Path(args[0]).read_bytes()
		print(request("PUT", "/admin/db", data=data).decode().strip())
	else:
		print(__doc__.strip(), file=sys.stderr)
		return 1
	return 0


if __name__ == "__main__":
	sys.exit(main(sys.argv[1:]))
