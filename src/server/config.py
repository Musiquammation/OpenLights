"""Loads the OpenLights .env file (same section rules as scripts/env.mjs).

An environment variable named like a SHARED or SERVER key (PORT, EVENTS_PER_LIGHT, ADMIN_KEY...)
replaces the value of the file: in production, Northflank reads .env.example and its own
environment variables change the settings (ADMIN_KEY is a Northflank secret).
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

SECTIONS = ("SHARED", "SERVER", "CLIENT")
REPO_ROOT = Path(__file__).resolve().parents[2]


def convert_value(raw: str):
	value = raw.strip()
	if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
		value = value[1:-1]
	if re.fullmatch(r"-?\d+", value):
		return int(value)
	if re.fullmatch(r"-?\d+\.\d+", value):
		return float(value)
	if value in ("true", "false"):
		return value == "true"
	return value


def parse_env(text: str) -> dict[str, dict]:
	result: dict[str, dict] = {name: {} for name in SECTIONS}
	section = "SHARED"
	for line in text.splitlines():
		trimmed = line.strip()
		header = re.fullmatch(r"#\s*([A-Z]+)\s*", trimmed)
		if header and header.group(1) in SECTIONS:
			section = header.group(1)
			continue
		if not trimmed or trimmed.startswith("#") or "=" not in trimmed:
			continue
		key, raw = trimmed.split("=", 1)
		result[section][key.strip()] = convert_value(raw)
	return result


# Keys an environment variable may replace (the CLIENT ones go to the client through options.js)
ENV_OVERRIDES = {
	"SHARED": ("PORT", "TIME_SPEED", "MAX_INTERSECTION_RADIUS", "MAX_ROUTE_LOOKAHEAD", "MAX_AXIS_LOOKAHEAD"),
	"SERVER": (
		"HOST", "DB_PATH", "OSM_IMPORT_AREA", "OSM_IMPORT_BBOX", "OSM_MOTORWAY_BBOX", "OVERPASS_URL",
		"EVENTS_PER_LIGHT", "INTERSECTION_CLUSTER_M", "TIME_ZONE", "RHYTHM_REFRESH_S",
		"RHYTHM_HISTORY_DAYS", "ADMIN_KEY",
	),
}


def apply_env_overrides(sections: dict[str, dict], environ=None) -> dict[str, dict]:
	"""Replaces the SHARED and SERVER values by the environment variables of the same name."""
	environ = os.environ if environ is None else environ
	for section, keys in ENV_OVERRIDES.items():
		for key in keys:
			if key in environ:
				sections[section][key] = convert_value(environ[key])
	return sections


@dataclass
class Config:
	port: int = 8020
	host: str = "0.0.0.0"
	time_speed: float = 1.0
	db_path: Path = REPO_ROOT / "dist" / "data" / "openlights.sqlite"
	osm_import_bbox: tuple[float, float, float, float] = (48.845, 2.330, 48.870, 2.370)
	# Name of an administrative area (e.g. a city); when set, it replaces the bbox
	osm_import_area: str = ""
	# Box south,west,north,east whose motorways (and slip roads) get their speed limits too:
	# those passing near the import area without entering it (None: none)
	osm_motorway_bbox: tuple[float, float, float, float] | None = None
	overpass_url: str = "https://overpass-api.de/api/interpreter"
	events_per_light: int = 60
	intersection_cluster_m: float = 35.0
	max_intersection_radius: float = 400.0
	max_route_lookahead: float = 3000.0
	max_axis_lookahead: float = 1500.0
	# Rhythm estimation: time zone of the lights (plans follow the local clock), minimum
	# delay between two estimations of a light, and the history it stands on
	time_zone: str = "Europe/Paris"
	rhythm_refresh_s: float = 60.0
	rhythm_history_days: float = 60.0
	# Key of the admin endpoints (/admin/...): empty disables them. In production it is the
	# environment variable ADMIN_KEY (a Northflank secret), see apply_env_overrides
	admin_key: str = ""
	# CLIENT values the server may need in debug mode (seeding around the start position)
	dots_start: tuple[float, float] | None = None
	raw: dict = field(default_factory=dict)

	@property
	def max_corridor_length(self) -> float:
		return max(self.max_route_lookahead, self.max_axis_lookahead)


def _floats(value, count: int) -> tuple[float, ...]:
	parts = tuple(float(part) for part in str(value).split(","))
	if len(parts) != count:
		raise ValueError(f"expected {count} comma-separated numbers, got {value!r}")
	return parts


def load_config(env_path: str | Path | None = None) -> Config:
	path = Path(env_path) if env_path else REPO_ROOT / ".env"
	sections = apply_env_overrides(parse_env(path.read_text(encoding="utf8")) if path.exists() else parse_env(""))
	shared, server, client = sections["SHARED"], sections["SERVER"], sections["CLIENT"]
	cfg = Config(raw=sections)
	cfg.port = int(shared.get("PORT", cfg.port))
	cfg.time_speed = float(shared.get("TIME_SPEED", cfg.time_speed))
	cfg.max_intersection_radius = float(shared.get("MAX_INTERSECTION_RADIUS", cfg.max_intersection_radius))
	cfg.max_route_lookahead = float(shared.get("MAX_ROUTE_LOOKAHEAD", cfg.max_route_lookahead))
	cfg.max_axis_lookahead = float(shared.get("MAX_AXIS_LOOKAHEAD", cfg.max_axis_lookahead))
	cfg.host = str(server.get("HOST", cfg.host))
	if "DB_PATH" in server:
		db_path = Path(str(server["DB_PATH"]))
		cfg.db_path = db_path if db_path.is_absolute() else REPO_ROOT / db_path
	if "OSM_IMPORT_BBOX" in server:
		cfg.osm_import_bbox = _floats(server["OSM_IMPORT_BBOX"], 4)  # type: ignore[assignment]
	cfg.osm_import_area = str(server.get("OSM_IMPORT_AREA", "")).strip()
	if str(server.get("OSM_MOTORWAY_BBOX", "")).strip():
		cfg.osm_motorway_bbox = _floats(server["OSM_MOTORWAY_BBOX"], 4)  # type: ignore[assignment]
	cfg.overpass_url = str(server.get("OVERPASS_URL", cfg.overpass_url))
	cfg.events_per_light = int(server.get("EVENTS_PER_LIGHT", cfg.events_per_light))
	cfg.intersection_cluster_m = float(server.get("INTERSECTION_CLUSTER_M", cfg.intersection_cluster_m))
	cfg.time_zone = str(server.get("TIME_ZONE", cfg.time_zone))
	cfg.rhythm_refresh_s = float(server.get("RHYTHM_REFRESH_S", cfg.rhythm_refresh_s))
	cfg.rhythm_history_days = float(server.get("RHYTHM_HISTORY_DAYS", cfg.rhythm_history_days))
	cfg.admin_key = str(server.get("ADMIN_KEY", "")).strip()
	if "GPS_DOTS_STARTPOS" in client:
		cfg.dots_start = _floats(client["GPS_DOTS_STARTPOS"], 2)  # type: ignore[assignment]
	return cfg
