// GPS simulator page (client/dots.html), opened by the "dots" provider.
// Click on the map to add the next point, use the slider to set the speed.

import Alpine from "alpinejs";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { options, parseLatLon } from "@/client/app/options";
import { DOTS_CHANNEL, type DotsMessage } from "@/client/app/providers/gps-providers";

const channel = new BroadcastChannel(DOTS_CHANNEL);
const send = (message: DotsMessage) => channel.postMessage(message);

const state = Alpine.reactive({ kmh: 30, paused: false, connected: false, remainingM: 0, timeSpeed: 1, follow: true, hasRoute: false });

const start = parseLatLon(options.GPS_DOTS_STARTPOS);
const map = L.map("dots-map").setView([start.lat, start.lon], 17);
L.tileLayer(options.TILE_URL, { attribution: options.TILE_ATTRIBUTION, maxNativeZoom: 19, maxZoom: 21 }).addTo(map);
const me = L.circleMarker([start.lat, start.lon], { radius: 9, weight: 3, color: "#ffffff", fillColor: "#1f5ba8", fillOpacity: 1 }).addTo(map);
const path = L.polyline([], { color: "#121212", weight: 4, dashArray: "2 8", lineCap: "round" }).addTo(map);

map.on("click", (e: L.LeafletMouseEvent) => send({ type: "click", lat: e.latlng.lat, lon: e.latlng.lng }));
map.on("dragstart", () => (state.follow = false));

channel.onmessage = (event: MessageEvent<DotsMessage>) => {
	const message = event.data;
	if (message.type === "ping") send({ type: "pong" });
	if (message.type !== "state") return;
	state.connected = true;
	state.kmh = message.kmh;
	state.paused = message.paused;
	state.timeSpeed = message.timeSpeed;
	state.hasRoute = message.hasRoute;
	me.setLatLng([message.position.lat, message.position.lon]);
	path.setLatLngs(message.path.map((p) => [p.lat, p.lon] as [number, number]));
	state.remainingM = Math.round(message.path.reduce((total, p, i, all) => (i ? total + map.distance([all[i - 1].lat, all[i - 1].lon], [p.lat, p.lon]) : 0), 0));
	if (state.follow) map.panTo([message.position.lat, message.position.lon], { animate: false });
};

Alpine.data("dots", () => ({
	state,
	setSpeed(value: string) {
		send({ type: "speed", kmh: Number(value) });
	},
	togglePause() {
		send({ type: "pause", paused: !state.paused });
	},
	clear() {
		send({ type: "clear" });
	},
	followRoute() {
		send({ type: "followRoute" });
	},
	recenter() {
		state.follow = true;
	},
}));
Alpine.start();
// The body was hidden by x-cloak while Leaflet measured the map
new ResizeObserver(() => map.invalidateSize()).observe(document.getElementById("dots-map")!);
send({ type: "hello" });
