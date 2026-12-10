// Vitest setup: in-memory IndexedDB and test options (before any app module is imported).
import "fake-indexeddb/auto";

window.OPTIONS = {
	TIME_SPEED: 10,
	GPS_PROVIDER: "code",
	ROUTING_PROVIDER: "straight",
	GPS_DOTS_STARTPOS: "48.85,2.35",
	SERVER_URL: "http://127.0.0.1:1",
	MAX_INTERSECTION_RADIUS: 400,
	MAX_ROUTE_LOOKAHEAD: 3000,
	MAX_AXIS_LOOKAHEAD: 1500,
	DEBUG: true,
};
