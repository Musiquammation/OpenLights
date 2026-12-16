// Map display (Leaflet + rotation): position, lights colored by prediction, route, trips.
// While following, the map turns to the direction of travel and zooms out with the speed.

import L from "@/client/app/map/leafletRotate";
import { destination, haversine, type LatLon } from "@/client/app/geo";
import type { LightColor } from "@/client/app/model/prediction";
import type { Light } from "@/client/app/model/types";
import type { Database } from "@/client/app/storage/db";
import type { ViewBounds } from "@/client/app/sync/fetcher";
import { createOfflineTileLayer, MAX_ZOOM } from "@/client/app/map/offlineTiles";

/** Same values as the CSS variables of client/style.css */
export const COLORS: Record<LightColor, string> = {
	green: "#16a34a",
	orange: "#f29d00",
	red: "#e0312b",
	unknown: "#9a9a94",
};

/** Color of the admin tools (same as --admin in client/style.css) */
export const ADMIN_COLOR = "#7c3aed";

/** Lights are drawn a few meters before their node, on their approach road. */
const MARKER_OFFSET_M = 9;

/** Below this speed (m/s) the GPS heading is noise: the map keeps its bearing. */
const HEADING_MIN_SPEED = 1.5;
/** Heading changes smaller than this (degrees) do not turn the map: GPS noise. */
const HEADING_DEADBAND = 3;
/** Zoom by speed (km/h), interpolated between the points. */
const SPEED_ZOOM: Array<[number, number]> = [
	[0, 18],
	[15, 17.5],
	[30, 16.75],
	[50, 16],
	[70, 15.5],
	[90, 15],
	[130, 14.25],
];
/** The zoom changes only when the speed asks for a zoom this far from the current one. */
const ZOOM_HYSTERESIS = 0.25;
/** Weight of a new fix in the smoothed speed used for the zoom */
const SPEED_SMOOTHING = 0.4;
/** With the heading up, the position sits at this fraction of the visible map height (from the top). */
const POSITION_HEIGHT = 0.75;
/** Time constant (ms) of the map rotation */
const BEARING_TAU = 140;
/** Bounds (ms) of the glide between two GPS positions (the glide lasts as long as the last fix interval) */
const GLIDE_MIN_MS = 100;
const GLIDE_MAX_MS = 1500;
/** While following, the view is reported (tiles, lights) at most this often */
const VIEW_REPORT_MS = 400;

export function zoomForSpeed(kmh: number): number {
	if (kmh <= SPEED_ZOOM[0][0]) return SPEED_ZOOM[0][1];
	for (let i = 1; i < SPEED_ZOOM.length; i++) {
		const [s1, z1] = SPEED_ZOOM[i];
		if (kmh <= s1) {
			const [s0, z0] = SPEED_ZOOM[i - 1];
			return z0 + ((kmh - s0) / (s1 - s0)) * (z1 - z0);
		}
	}
	return SPEED_ZOOM[SPEED_ZOOM.length - 1][1];
}

/** Signed difference b - a, in (-180, 180]. */
function signedAngle(a: number, b: number): number {
	const d = (((b - a) % 360) + 540) % 360 - 180;
	return d === -180 ? 180 : d;
}

/** What the map does while it follows the position */
export interface FollowMode {
	/** map centered on the position */
	position: boolean;
	/** map turned to the direction of travel */
	headingUp: boolean;
	/** zoom out when going fast */
	speedZoom: boolean;
}

export interface MapCallbacks {
	onLightClick(lightId: number): void;
	onMapClick(position: LatLon): void;
	onUserDrag(): void;
	/** The user turned the map while it was turned to the direction of travel */
	onUserRotate?(): void;
	/** The map bearing changed (degrees, clockwise) */
	onBearing?(bearing: number): void;
	/** The user zoomed while the zoom followed the speed */
	onUserZoom?(): void;
	/** Pixels at the bottom of the map hidden by the interface */
	bottomInset?(): number;
	/** After every pan/zoom, and once at start */
	onViewChange?(bounds: ViewBounds, zoom: number): void;
}

export class MapView {
	readonly map: L.Map;
	private me: L.Marker;
	private accuracy: L.Circle;
	private lightsLayer = L.layerGroup();
	private markers = new Map<number, L.CircleMarker>();
	private routeLine: L.Polyline | null = null;
	private destinationMarker: L.Marker | null = null;
	private tripLine: L.Layer | null = null;
	private highlightIds = new Set<number>();
	private targetId: number | null = null;
	// Admin light placement
	private roadsLayer = L.layerGroup();
	private editMarker: L.Marker | null = null;
	private editArrow: L.Polyline | null = null;
	/** Releasing a dragged marker also clicks the map: that click is ignored */
	private editDragEnd = 0;

	// Camera while following
	private follow: FollowMode = { position: true, headingUp: true, speedZoom: true };
	/** Set by a user gesture, cleared by center() */
	private rotatePaused = false;
	private zoomPaused = false;
	/** shown position: glides linearly from glideFrom to glideTo, at the pace of the GPS */
	private shownPos: LatLon;
	private glideFrom: LatLon;
	private glideTo: LatLon;
	private glideStart = 0;
	private glideMs = GLIDE_MIN_MS;
	private lastFixAt = 0;
	/** smoothed speed (m/s), null before the first fix */
	private smoothSpeed: number | null = null;
	private lastMoveEnd = 0;
	private heading: number | null = null;
	/** bearing the map turns to (degrees, -heading) */
	private targetBearing = 0;
	/** arrow angle on screen, unwrapped so that it never spins the long way round */
	private arrowAngle = 0;
	private frame = 0;
	private lastFrame = 0;
	/** > 0 while the view is changed by code: the map events are not user gestures */
	private auto = 0;
	/** An animated zoom started by code: Leaflet starts it at the next frame */
	private autoZooming = false;
	private viewTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(element: HTMLElement, center: LatLon, db: Database | null, tileTemplate: string, attribution: string, private readonly callbacks: MapCallbacks) {
		this.shownPos = center;
		this.glideFrom = center;
		this.glideTo = center;
		this.map = L.map(element, {
			zoomControl: false,
			attributionControl: true,
			maxZoom: MAX_ZOOM,
			zoomSnap: 0.25,
			rotate: true,
			touchRotate: true,
			shiftKeyRotate: true,
			pitchDrag: false,
			touchPitch: false,
			rotateControl: false,
		});
		this.byCode(() => this.map.setView([center.lat, center.lon], 17));
		createOfflineTileLayer(db, tileTemplate, attribution).addTo(this.map);
		L.control.zoom({ position: "topleft" }).addTo(this.map);
		this.roadsLayer.addTo(this.map);
		this.lightsLayer.addTo(this.map);
		this.accuracy = L.circle([center.lat, center.lon], { radius: 10, weight: 0, fillOpacity: 0.12, interactive: false }).addTo(this.map);
		this.me = L.marker([center.lat, center.lon], {
			icon: L.divIcon({ className: "me-icon", html: '<div class="me-arrow"></div>', iconSize: [28, 28], iconAnchor: [14, 14] }),
			interactive: false,
			zIndexOffset: 1000,
		}).addTo(this.map);
		this.map.on("click", (e: L.LeafletMouseEvent) => {
			if (performance.now() - this.editDragEnd < 400) return;
			callbacks.onMapClick({ lat: e.latlng.lat, lon: e.latlng.lng });
		});
		this.map.on("dragstart", () => {
			this.follow = { ...this.follow, position: false };
			callbacks.onUserDrag();
		});
		this.map.on("rotate", () => {
			this.updateArrow();
			callbacks.onBearing?.(this.map.getBearing());
			if (this.auto || !this.follow.position || !this.follow.headingUp || this.rotatePaused) return;
			this.rotatePaused = true;
			callbacks.onUserRotate?.();
		});
		this.map.on("zoomstart", () => {
			if (this.auto || this.autoZooming || !this.follow.position || !this.follow.speedZoom || this.zoomPaused) return;
			this.zoomPaused = true;
			callbacks.onUserZoom?.();
		});
		this.map.on("zoomend", () => (this.autoZooming = false));
		// While following, the view moves at every frame: report it once it settles
		this.map.on("moveend", () => {
			if (this.viewTimer) clearTimeout(this.viewTimer);
			this.viewTimer = setTimeout(() => this.emitView(), 300);
		});
		// The element may be hidden (x-cloak, background tab) when Leaflet measures it
		new ResizeObserver(() => this.map.invalidateSize()).observe(element);
	}

	/** Reports the visible area to onViewChange. */
	emitView(): void {
		const b = this.map.getBounds();
		this.callbacks.onViewChange?.({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }, this.map.getZoom());
	}

	/** Runs a view change made by code (not a user gesture). */
	private byCode(change: () => void): void {
		this.auto++;
		try {
			change();
		} finally {
			this.auto--;
		}
	}

	/**
	 * New GPS position. `heading`: degrees (null: unknown), `speed`: m/s.
	 * The map follows it as `follow` says.
	 */
	setPosition(p: LatLon, heading: number | null, speed: number, accuracy: number, follow: FollowMode): void {
		const now = performance.now();
		const wasFollowing = this.follow.position;
		this.follow = follow;
		// Glide from the shown position to the new one during the time the next fix should take
		const jump = !follow.position || !wasFollowing || haversine(this.shownPos, p) > 500;
		this.glideFrom = jump ? p : this.shownPos;
		this.glideTo = p;
		this.glideStart = now;
		this.glideMs = this.lastFixAt ? Math.min(Math.max(now - this.lastFixAt, GLIDE_MIN_MS), GLIDE_MAX_MS) : GLIDE_MIN_MS;
		this.lastFixAt = now;
		if (jump) this.shownPos = p;

		this.accuracy.setLatLng([p.lat, p.lon]).setRadius(Math.max(accuracy, 2));
		this.arrowElement()?.classList.toggle("no-heading", heading === null);
		if (heading === null) this.heading = null;
		else if (this.heading === null || (speed >= HEADING_MIN_SPEED && Math.abs(signedAngle(this.heading, heading)) >= HEADING_DEADBAND)) this.heading = heading;

		if (follow.position && !this.rotatePaused) {
			if (!follow.headingUp) this.targetBearing = 0;
			else if (this.heading !== null && speed >= HEADING_MIN_SPEED) this.targetBearing = (360 - this.heading) % 360;
		}

		this.smoothSpeed = this.smoothSpeed === null ? speed : this.smoothSpeed + SPEED_SMOOTHING * (speed - this.smoothSpeed);
		if (follow.position && follow.speedZoom && !this.zoomPaused) {
			const zoom = Math.round(zoomForSpeed(this.smoothSpeed * 3.6) * 4) / 4;
			const current = this.map.getZoom();
			const animating = (this.map as unknown as { _animatingZoom?: boolean })._animatingZoom;
			if (!animating && Math.abs(zoom - current) >= ZOOM_HYSTERESIS) {
				this.autoZooming = true;
				// Zoom on the point the camera will look at, so the position stays in place
				this.byCode(() => this.map.setView(this.cameraCenter(zoom), zoom, { animate: true }));
			}
		}
		this.animate();
	}

	/** Follows the position again, with the heading and the zoom (after a gesture paused them). */
	center(p: LatLon): void {
		this.rotatePaused = false;
		this.zoomPaused = false;
		this.follow = { ...this.follow, position: true };
		this.shownPos = this.glideFrom = this.glideTo = p;
		const zoom = this.follow.speedZoom && this.smoothSpeed !== null ? Math.round(zoomForSpeed(this.smoothSpeed * 3.6) * 4) / 4 : Math.max(this.map.getZoom(), 16);
		this.byCode(() => this.map.setView(this.cameraCenter(zoom), zoom, { animate: false }));
		if (!this.follow.headingUp) this.targetBearing = 0;
		this.animate();
	}

	/** Puts the north up. While following, the map stops turning with the heading (until center()). */
	northUp(): void {
		if (this.follow.position && this.follow.headingUp && !this.rotatePaused) {
			this.rotatePaused = true;
			this.callbacks.onUserRotate?.();
		}
		this.targetBearing = 0;
		this.map.setBearing(0, { animate: true, duration: 0.45 });
	}

	private arrowElement(): HTMLElement | null {
		return this.me.getElement()?.querySelector<HTMLElement>(".me-arrow") ?? null;
	}

	/** The arrow shows the heading on screen: heading + map bearing. */
	private updateArrow(): void {
		const arrow = this.arrowElement();
		if (!arrow) return;
		const angle = (this.heading ?? 0) + this.map.getBearing();
		this.arrowAngle += signedAngle(this.arrowAngle, angle);
		arrow.style.transform = `rotate(${this.arrowAngle}deg)`;
	}

	/** Map center: the shown position, or a point ahead of it when the heading is up. */
	private cameraCenter(zoom = this.map.getZoom()): L.LatLng {
		const p = this.shownPos;
		const bearing = this.map.getBearing();
		if (!this.follow.headingUp || this.rotatePaused || this.heading === null) return L.latLng(p.lat, p.lon);
		const height = this.map.getSize().y;
		const visible = Math.max(height - (this.callbacks.bottomInset?.() ?? 0), height / 3);
		const below = visible * POSITION_HEIGHT - height / 2;
		const metersPerPixel = (40075016.686 * Math.cos((p.lat * Math.PI) / 180)) / 2 ** (zoom + 8);
		const ahead = destination(p, (360 - bearing) % 360, below * metersPerPixel);
		return L.latLng(ahead.lat, ahead.lon);
	}

	/** Starts the camera animation (smooth position and bearing) if it is not running. */
	private animate(): void {
		if (this.frame) return;
		this.lastFrame = performance.now();
		this.frame = requestAnimationFrame((t) => this.step(t));
	}

	private step(now: number): void {
		this.frame = 0;
		const dt = Math.min(now - this.lastFrame, 200);
		this.lastFrame = now;
		let moving = false;

		// Position: constant-speed glide between the last two GPS positions
		const t = Math.min((now - this.glideStart) / this.glideMs, 1);
		this.shownPos = {
			lat: this.glideFrom.lat + (this.glideTo.lat - this.glideFrom.lat) * t,
			lon: this.glideFrom.lon + (this.glideTo.lon - this.glideFrom.lon) * t,
		};
		if (t < 1) moving = true;
		this.me.setLatLng([this.shownPos.lat, this.shownPos.lon]);

		if (this.follow.position) {
			// Bearing
			if (!this.rotatePaused) {
				const current = this.map.getBearing();
				const diff = signedAngle(current, this.targetBearing);
				if (Math.abs(diff) > 0.05) {
					const kb = 1 - Math.exp(-dt / BEARING_TAU);
					const turn = Math.abs(diff) < 0.3 ? diff : diff * kb;
					this.byCode(() => this.map.setBearing(current + turn));
					moving = true;
				}
			}
			// Center (not during a zoom animation: Leaflet moves the panes itself, towards cameraCenter)
			const animatingZoom = (this.map as unknown as { _animatingZoom?: boolean })._animatingZoom;
			if (animatingZoom) moving = true;
			else {
				const size = this.map.getSize();
				const offset = this.map.latLngToContainerPoint(this.cameraCenter()).subtract(size.divideBy(2)).round();
				if (offset.x || offset.y) {
					if (Math.abs(offset.x) > size.x || Math.abs(offset.y) > size.y) this.byCode(() => this.map.setView(this.cameraCenter(), this.map.getZoom(), { animate: false }));
					else this.pan(offset);
				}
			}
		}
		this.updateArrow();
		if (moving) this.animate();
		else if (this.lastMoveEnd < this.lastPan) this.endMove();
	}

	private lastPan = 0;

	/**
	 * Moves the map by `offset` screen pixels without redrawing everything: the tiles and the
	 * lights are refreshed (moveend) at most every VIEW_REPORT_MS while the camera moves.
	 */
	private pan(offset: L.Point): void {
		const map = this.map as unknown as { _rawPanBy(offset: L.Point): void };
		this.byCode(() => {
			map._rawPanBy(offset);
			this.map.fire("move");
		});
		this.lastPan = performance.now();
		if (this.lastPan - this.lastMoveEnd >= VIEW_REPORT_MS) this.endMove();
	}

	private endMove(): void {
		this.lastMoveEnd = performance.now();
		this.byCode(() => this.map.fire("moveend"));
	}

	/** Removes every light marker. */
	clearLights(): void {
		this.lightsLayer.clearLayers();
		this.markers.clear();
	}

	/** Creates/updates the light markers. */
	updateLights(lights: Iterable<Light>, colorOf: (light: Light) => LightColor): void {
		for (const light of lights) {
			let marker = this.markers.get(light.id);
			const p = light.approachBearing >= 0 ? destination(light, (light.approachBearing + 180) % 360, MARKER_OFFSET_M) : light;
			if (!marker) {
				marker = L.circleMarker([p.lat, p.lon], { radius: 6, weight: 2, color: "#ffffff", fillOpacity: 1, className: "light-marker" });
				marker.on("click", (e) => {
					L.DomEvent.stopPropagation(e);
					this.callbacks.onLightClick(light.id);
				});
				marker.bindTooltip(`#${light.id}`, { direction: "top", offset: [0, -6] });
				marker.addTo(this.lightsLayer);
				this.markers.set(light.id, marker);
			}
			// A light moved by an admin
			const shown = marker.getLatLng();
			if (Math.abs(shown.lat - p.lat) > 1e-7 || Math.abs(shown.lng - p.lon) > 1e-7) marker.setLatLng([p.lat, p.lon]);
			const isTarget = light.id === this.targetId;
			const highlighted = this.highlightIds.has(light.id);
			marker.setStyle({
				fillColor: COLORS[colorOf(light)],
				color: isTarget ? "#121212" : highlighted ? "#1f5ba8" : "#ffffff",
				weight: isTarget || highlighted ? 3 : 2,
			});
			marker.setRadius(isTarget ? 9 : 6);
		}
	}

	// ------------------------------------------------------------ admin light placement

	/** Draws the roads a light may be placed on (`selected`: index of the chosen one), or removes them. */
	setRoads(roads: Array<{ points: LatLon[] }> | null, selected: number | null = null): void {
		this.roadsLayer.clearLayers();
		roads?.forEach((road, i) => {
			const chosen = i === selected;
			L.polyline(
				road.points.map((p) => [p.lat, p.lon] as [number, number]),
				{ color: ADMIN_COLOR, weight: chosen ? 8 : 4, opacity: chosen ? 0.9 : 0.45, lineCap: "round", interactive: false },
			).addTo(this.roadsLayer);
		});
	}

	/**
	 * Shows the light being placed at `p`, with an arrow for the traffic facing it
	 * (`bearing`), or removes it (null). `onDrag` returns where the dragged light goes.
	 */
	setEditLight(p: LatLon | null, bearing = 0, onDrag?: (to: LatLon) => { position: LatLon; bearing: number }): void {
		if (!p) {
			this.editMarker?.remove();
			this.editArrow?.remove();
			this.editMarker = this.editArrow = null;
			return;
		}
		if (!this.editMarker) {
			this.editMarker = L.marker([p.lat, p.lon], {
				icon: L.divIcon({ className: "edit-light-icon", html: '<div class="edit-light"></div>', iconSize: [30, 30], iconAnchor: [15, 15] }),
				draggable: true,
				autoPan: true,
				zIndexOffset: 2000,
			}).addTo(this.map);
			this.editMarker.on("dragend", () => (this.editDragEnd = performance.now()));
		}
		const marker = this.editMarker;
		marker.off("drag");
		if (onDrag) {
			marker.on("drag", () => {
				const to = marker.getLatLng();
				const placed = onDrag({ lat: to.lat, lon: to.lng });
				marker.setLatLng([placed.position.lat, placed.position.lon]);
				this.drawArrow(placed.position, placed.bearing);
			});
		}
		marker.setLatLng([p.lat, p.lon]);
		this.drawArrow(p, bearing);
	}

	/** Arrow on the road, pointing to the light in the direction of the traffic facing it. */
	private drawArrow(p: LatLon, bearing: number): void {
		const tail = destination(p, (bearing + 180) % 360, 28);
		const tip = destination(p, (bearing + 180) % 360, 6);
		const left = destination(tip, (bearing + 180 + 35) % 360, 8);
		const right = destination(tip, (bearing + 180 - 35) % 360, 8);
		const lines: Array<Array<[number, number]>> = [
			[[tail.lat, tail.lon], [tip.lat, tip.lon]],
			[[left.lat, left.lon], [tip.lat, tip.lon], [right.lat, right.lon]],
		];
		if (this.editArrow) this.editArrow.setLatLngs(lines);
		else this.editArrow = L.polyline(lines, { color: ADMIN_COLOR, weight: 4, lineCap: "round", lineJoin: "round", interactive: false }).addTo(this.map);
	}

	/** Meters per screen pixel at the center of the map. */
	metersPerPixel(): number {
		const center = this.map.getCenter();
		return (40075016.686 * Math.cos((center.lat * Math.PI) / 180)) / 2 ** (this.map.getZoom() + 8);
	}

	/** Centers the map on a point (zoom at least `minZoom`), without following the position. */
	showPoint(p: LatLon, minZoom = 17): void {
		this.follow = { ...this.follow, position: false };
		this.byCode(() => this.map.setView([p.lat, p.lon], Math.max(this.map.getZoom(), minZoom)));
	}

	setTarget(lightId: number | null): void {
		this.targetId = lightId;
	}

	setHighlights(ids: number[]): void {
		this.highlightIds = new Set(ids);
	}

	setRoute(points: LatLon[] | null): void {
		this.routeLine?.remove();
		this.routeLine = points
			? L.polyline(
					points.map((p) => [p.lat, p.lon] as [number, number]),
					{ color: "#1f5ba8", weight: 7, opacity: 0.85, lineCap: "round", lineJoin: "round", className: "route-line" },
				).addTo(this.map)
			: null;
	}

	setDestination(p: LatLon | null): void {
		this.destinationMarker?.remove();
		this.destinationMarker = p
			? L.marker([p.lat, p.lon], {
					icon: L.divIcon({ className: "destination-icon", html: '<div class="destination-pin"></div>', iconSize: [22, 30], iconAnchor: [11, 30] }),
					interactive: false,
				}).addTo(this.map)
			: null;
	}

	/** Shows the route and the current position together. */
	fitRoute(points: LatLon[]): void {
		this.follow = { ...this.follow, position: false };
		this.map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lon] as [number, number])), { paddingTopLeft: [30, 90], paddingBottomRight: [30, 230], maxZoom: 17 });
	}

	/** Draws a recorded trip, colored by speed. */
	showTrip(points: Array<LatLon & { speed: number }> | null): void {
		this.tripLine?.remove();
		this.tripLine = null;
		if (!points || points.length < 2) return;
		const group = L.featureGroup();
		for (let i = 1; i < points.length; i++) {
			const kmh = points[i].speed * 3.6;
			const color = kmh < 10 ? COLORS.red : kmh < 30 ? COLORS.orange : COLORS.green;
			L.polyline(
				[
					[points[i - 1].lat, points[i - 1].lon],
					[points[i].lat, points[i].lon],
				],
				{ color, weight: 5, lineCap: "round" },
			).addTo(group);
		}
		group.addTo(this.map);
		this.tripLine = group;
		this.follow = { ...this.follow, position: false };
		this.map.fitBounds(group.getBounds(), { padding: [30, 30] });
	}

	invalidate(): void {
		this.map.invalidateSize();
	}
}
