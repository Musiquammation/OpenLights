// Map display (Leaflet): position, lights colored by prediction, route, trips.

import L from "leaflet";
import { destination, type LatLon } from "@/client/app/geo";
import type { LightColor } from "@/client/app/model/prediction";
import type { Light } from "@/client/app/model/types";
import type { Database } from "@/client/app/storage/db";
import { createOfflineTileLayer } from "@/client/app/map/offlineTiles";

export const COLORS: Record<LightColor, string> = {
	green: "#22c55e",
	orange: "#f59e0b",
	red: "#ef4444",
	unknown: "#94a3b8",
};

/** Lights are drawn a few meters before their node, on their approach road. */
const MARKER_OFFSET_M = 9;

export interface MapCallbacks {
	onLightClick(lightId: number): void;
	onMapClick(position: LatLon): void;
	onUserDrag(): void;
}

export class MapView {
	readonly map: L.Map;
	private me: L.Marker;
	private accuracy: L.Circle;
	private lightsLayer = L.layerGroup();
	private markers = new Map<number, L.CircleMarker>();
	private routeLine: L.Polyline | null = null;
	private tripLine: L.Layer | null = null;
	private highlightIds = new Set<number>();
	private targetId: number | null = null;

	constructor(element: HTMLElement, center: LatLon, db: Database | null, tileTemplate: string, attribution: string, private readonly callbacks: MapCallbacks) {
		this.map = L.map(element, { zoomControl: false, attributionControl: true }).setView([center.lat, center.lon], 17);
		createOfflineTileLayer(db, tileTemplate, attribution).addTo(this.map);
		L.control.zoom({ position: "topleft" }).addTo(this.map);
		this.lightsLayer.addTo(this.map);
		this.accuracy = L.circle([center.lat, center.lon], { radius: 10, weight: 0, fillOpacity: 0.12, interactive: false }).addTo(this.map);
		this.me = L.marker([center.lat, center.lon], {
			icon: L.divIcon({ className: "me-icon", html: '<div class="me-arrow"></div>', iconSize: [28, 28], iconAnchor: [14, 14] }),
			interactive: false,
			zIndexOffset: 1000,
		}).addTo(this.map);
		this.map.on("click", (e: L.LeafletMouseEvent) => callbacks.onMapClick({ lat: e.latlng.lat, lon: e.latlng.lng }));
		this.map.on("dragstart", () => callbacks.onUserDrag());
		// The element may be hidden (x-cloak, background tab) when Leaflet measures it
		new ResizeObserver(() => this.map.invalidateSize()).observe(element);
	}

	setPosition(p: LatLon, heading: number | null, accuracy: number, follow: boolean): void {
		this.me.setLatLng([p.lat, p.lon]);
		this.accuracy.setLatLng([p.lat, p.lon]).setRadius(Math.max(accuracy, 2));
		const arrow = this.me.getElement()?.querySelector<HTMLElement>(".me-arrow");
		if (arrow) {
			arrow.style.transform = `rotate(${heading ?? 0}deg)`;
			arrow.classList.toggle("no-heading", heading === null);
		}
		if (follow) this.map.panTo([p.lat, p.lon], { animate: true, duration: 0.5 });
	}

	center(p: LatLon): void {
		this.map.setView([p.lat, p.lon], Math.max(this.map.getZoom(), 16));
	}

	/** Creates/updates the light markers. */
	updateLights(lights: Iterable<Light>, colorOf: (light: Light) => LightColor): void {
		for (const light of lights) {
			let marker = this.markers.get(light.id);
			if (!marker) {
				const p = light.approachBearing >= 0 ? destination(light, (light.approachBearing + 180) % 360, MARKER_OFFSET_M) : light;
				marker = L.circleMarker([p.lat, p.lon], { radius: 7, weight: 2, color: "#0f172a", fillOpacity: 0.95 });
				marker.on("click", (e) => {
					L.DomEvent.stopPropagation(e);
					this.callbacks.onLightClick(light.id);
				});
				marker.bindTooltip(`#${light.id}`, { direction: "top", offset: [0, -6] });
				marker.addTo(this.lightsLayer);
				this.markers.set(light.id, marker);
			}
			const isTarget = light.id === this.targetId;
			const highlighted = this.highlightIds.has(light.id);
			marker.setStyle({
				fillColor: COLORS[colorOf(light)],
				color: isTarget ? "#2563eb" : highlighted ? "#a855f7" : "#0f172a",
				weight: isTarget || highlighted ? 4 : 2,
			});
			marker.setRadius(isTarget ? 10 : 7);
		}
	}

	setTarget(lightId: number | null): void {
		this.targetId = lightId;
	}

	setHighlights(ids: number[]): void {
		this.highlightIds = new Set(ids);
	}

	setRoute(points: LatLon[] | null): void {
		this.routeLine?.remove();
		this.routeLine = points ? L.polyline(points.map((p) => [p.lat, p.lon] as [number, number]), { color: "#2563eb", weight: 6, opacity: 0.6 }).addTo(this.map) : null;
	}

	/** Draws a recorded trip, colored by speed. */
	showTrip(points: Array<LatLon & { speed: number }> | null): void {
		this.tripLine?.remove();
		this.tripLine = null;
		if (!points || points.length < 2) return;
		const group = L.featureGroup();
		for (let i = 1; i < points.length; i++) {
			const kmh = points[i].speed * 3.6;
			const color = kmh < 10 ? "#ef4444" : kmh < 30 ? "#f59e0b" : "#22c55e";
			L.polyline(
				[
					[points[i - 1].lat, points[i - 1].lon],
					[points[i].lat, points[i].lon],
				],
				{ color, weight: 5 },
			).addTo(group);
		}
		group.addTo(this.map);
		this.tripLine = group;
		this.map.fitBounds(group.getBounds(), { padding: [30, 30] });
	}

	invalidate(): void {
		this.map.invalidateSize();
	}
}
