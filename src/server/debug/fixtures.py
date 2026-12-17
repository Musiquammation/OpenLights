"""Synthetic OpenStreetMap data shared by the tests and the test server.

	         21
	         |
	10 ---- [1] ---- 11      node 1: signal on a two-way crossing -> 4 lights
	         |
	         20

	30 --> [2] --> 31        node 2: signal on a oneway street   -> 1 light
	40 --- [3] --- 41        node 3: signal, direction=forward    -> 1 light
	       [4]               node 4: signal without way           -> 1 light (unknown approach)
"""

LAT, LON = 48.85, 2.35
D = 0.0005  # ~55 m in latitude


def node(node_id, lat, lon, tags=None):
	element = {"type": "node", "id": node_id, "lat": lat, "lon": lon}
	if tags:
		element["tags"] = tags
	return element


SIGNAL = {"highway": "traffic_signals"}

OVERPASS = {
	"elements": [
		node(1, LAT, LON, SIGNAL),
		node(10, LAT, LON - D),
		node(11, LAT, LON + D),
		node(20, LAT - D, LON),
		node(21, LAT + D, LON),
		node(2, LAT + 0.01, LON, SIGNAL),
		node(30, LAT + 0.01, LON - D),
		node(31, LAT + 0.01, LON + D),
		node(3, LAT + 0.02, LON, {**SIGNAL, "traffic_signals:direction": "forward"}),
		node(40, LAT + 0.02, LON - D),
		node(41, LAT + 0.02, LON + D),
		node(4, LAT + 0.03, LON, SIGNAL),
		{"type": "way", "id": 100, "nodes": [10, 1, 11], "tags": {"highway": "primary", "maxspeed": "50"}},
		{"type": "way", "id": 101, "nodes": [20, 1, 21], "tags": {"highway": "secondary", "zone:maxspeed": "FR:30"}},
		{"type": "way", "id": 102, "nodes": [30, 2, 31], "tags": {"highway": "residential", "oneway": "yes"}},
		{"type": "way", "id": 103, "nodes": [40, 3, 41], "tags": {"highway": "tertiary"}},
		{"type": "way", "id": 104, "nodes": [10, 20], "tags": {"highway": "footway"}},
	]
}

USER = "ab" * 32
OTHER_USER = "cd" * 32
