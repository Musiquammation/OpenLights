// Map display (MapLibre, OpenFreeMap vector tiles): position, lights colored by prediction,
// route, trips. While following, the map turns to the direction of travel and zooms out
// with the speed. The map labels stay upright whatever the bearing (vector map).
//
// Zooms here are MapLibre zooms (512 px tiles): one less than the Leaflet/raster zoom
// showing the same scale. onViewChange reports the raster zoom, as the fetcher expects.

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, MapLayerMouseEvent, StyleSpecification } from "maplibre-gl";
import { destination, haversine, type LatLon } from "@/client/app/geo";
import type { LightColor } from "@/client/app/model/prediction";
import type { Light } from "@/client/app/model/types";
import type { Database } from "@/client/app/storage/db";
import type { ViewBounds } from "@/client/app/sync/fetcher";
import { MAX_ZOOM, purgeRasterTiles, registerMapProtocol, styleUrl } from "@/client/app/map/offlineTiles";
import { applyRotationThreshold } from "@/client/app/map/gestures";

/** Same values as the CSS variables of client/style.css */
export const COLORS: Record<LightColor, string> = {
	green: "#16a34a",
	orange: "#f29d00",
	red: "#e0312b",
	unknown: "#9a9a94",
};

/** Color of the admin tools (same as --admin in client/style.css) */
export const ADMIN_COLOR = "#7c3aed";
const ROUTE_COLOR = "#1f5ba8";
/** Shown when the map style cannot be loaded (offline before any visit) */
const LAND_COLOR = "#f2efe9";

/** Lights sharing a node are drawn this far (meters) before it, on their approach road. */
const MARKER_OFFSET_M = 9;
/** A tap this close (px) to a light opens it */
const LIGHT_TAP_PX = 14;

/** Below this speed (m/s) the GPS heading is noise: the map keeps its bearing. */
const HEADING_MIN_SPEED = 1.5;
/** Heading changes smaller than this (degrees) do not turn the map: GPS noise. */
const HEADING_DEADBAND = 3;
/** Zoom by speed (km/h), interpolated between the points (MapLibre zoom). */
const SPEED_ZOOM: Array<[number, number]> = [
	[0, 17],
	[15, 16.5],
	[30, 15.75],
	[50, 15],
	[70, 14.5],
	[90, 14],
	[130, 13.25],
];
/** Weight of a new fix in the smoothed speed used for the zoom */
const SPEED_SMOOTHING = 0.4;
/** With the heading up, the position sits at this fraction of the visible map height (from its top). */
const POSITION_HEIGHT = 0.75;
/**
 * Time constants (ms) of the map rotation, of the shown heading (arrow), of the shown
 * position, of the zoom and of the screen point where the position is shown (its anchor).
 * Slow enough to hide the GPS noise.
 */
const BEARING_TAU = 450;
const HEADING_TAU = 450;
const POSITION_TAU = 300;
const ZOOM_TAU = 380;
const ANCHOR_TAU = 420;
/**
 * Room (px) kept free around the position and the framed light, inside the visible map
 * (between the search bar and the dashboard): the marker and the side buttons stay clear.
 */
const SAFE_MARGIN_X = 52;
const SAFE_MARGIN_Y = 36;
/** Framing the next light: zoom bounds of the framing */
const FRAME_MIN_ZOOM = 12.5;
const FRAME_MAX_ZOOM = 17;
/** Zoom of a recentering when the zoom does not follow the speed, at least */
const RECENTER_MIN_ZOOM = 15;
/** The camera glides back to the position from at most this many screen sizes away; farther, it jumps */
const GLIDE_MAX_SCREENS = 3;
/** Duration (ms) of the glide back to the position (◎) */
const RECENTER_MS = 650;
const NO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 };
/** The position is extrapolated from the last fix (speed, heading) for at most this long (s) */
const PREDICT_MAX_S = 2;
/** The view is reported (lights to fetch) at most this often */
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

const lngLat = (p: LatLon): [number, number] => [p.lon, p.lat];

type Feature = GeoJSON.Feature<GeoJSON.Geometry, Record<string, unknown>>;

function collection(features: Feature[]): GeoJSON.FeatureCollection {
	return { type: "FeatureCollection", features };
}

function line(points: LatLon[], properties: Record<string, unknown> = {}): Feature {
	return { type: "Feature", properties, geometry: { type: "LineString", coordinates: points.map(lngLat) } };
}

/** Circle of `radius` meters around `p` (polygon) */
function circle(p: LatLon, radius: number): Feature {
	const ring = Array.from({ length: 49 }, (_, i) => lngLat(destination(p, (i * 360) / 48, radius)));
	return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } };
}

/** Our layers on top of the base map, by GeoJSON source */
const SOURCES = ["ol-accuracy", "ol-route", "ol-trip", "ol-roads", "ol-lights", "ol-arrow"] as const;
type SourceId = (typeof SOURCES)[number];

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
	/** The user moved the camera (drag, pinch, wheel, zoom buttons) */
	onUserMove?(): void;
	/** The map rotation changed (degrees, clockwise rotation of the map: -heading when heading up) */
	onBearing?(bearing: number): void;
	/** Pixels at the top of the map hidden by the interface (search bar, strips) */
	topInset?(): number;
	/** Pixels at the bottom of the map hidden by the interface (dashboard) */
	bottomInset?(): number;
	/** After every pan/zoom, and once at start. `zoom`: raster (Leaflet) zoom. */
	onViewChange?(bounds: ViewBounds, zoom: number): void;
}

export class MapView {
	readonly map: maplibregl.Map;
	private me: maplibregl.Marker;
	private meArrow: HTMLElement;
	private destinationMarker: maplibregl.Marker | null = null;
	/** Places found by the address search, shown when Enter is pressed */
	private searchMarkers: maplibregl.Marker[] = [];
	private lightPopup: maplibregl.Popup | null = null;
	/** GeoJSON of our layers: kept to be put back when the style (re)loads */
	private data = new Map<SourceId, GeoJSON.FeatureCollection>(SOURCES.map((id) => [id, collection([])]));
	private lights = new Map<number, Feature>();
	private hiddenLightId: number | null = null;
	private highlightIds = new Set<number>();
	private targetId: number | null = null;
	private styleFailed = false;
	// Admin light placement
	private editMarker: maplibregl.Marker | null = null;
	private editDrag: (() => void) | null = null;
	/** Releasing a dragged marker may also click the map: that click is ignored */
	private editDragEnd = 0;

	// Camera while following
	private follow: FollowMode = { position: true, headingUp: true, speedZoom: true };
	/** Set by a user gesture, cleared by center() */
	private rotatePaused = false;
	/**
	 * Added to the zoom of the speed: a zoom by the user while following sets it so that the
	 * zoom they chose is the zoom of their current speed (and of that speed again, later).
	 */
	private zoomOffset = 0;
	/**
	 * Added to the zoom of the framing, never above 0: the position and the light must both
	 * stay in view, the user may only zoom out.
	 */
	private frameOffset = 0;
	/** Zoom chosen by the user while the zoom does not follow the speed (null: the current one) */
	private manualZoom: number | null = null;
	/** Next light framed with the position (null: none) */
	private focus: LatLon | null = null;
	/** zoom of the framing (without the user's offset), last computed */
	private frameZoomBase = 16;
	/**
	 * Screen point (px, in the map) where the position is shown while following. It glides to
	 * the point the mode asks for (anchorGoal), always inside the visible map. null: taken
	 * again from the map at the next frame (after a gesture, when following starts).
	 */
	private anchor: { x: number; y: number } | null = null;
	/** The next frame applies the zoom without gliding (zoom scale) */
	private zoomSnap = false;
	/** The recentering glide (easeTo) runs: the camera loop waits for its end (at most until easingUntil) */
	private easing = false;
	private easingUntil = 0;
	/** A zoom gesture of the user is running (the camera leaves the zoom alone) */
	private userZooming = false;
	/** A user gesture (or its inertia) moves the map: the camera leaves it alone */
	private userMoving = false;
	/** Fingers or mouse button on the map, last wheel event: a gesture may start */
	private touching = false;
	private wheelAt = 0;
	/**
	 * Shown position: follows (exponentially, POSITION_TAU) the last fix extrapolated at its
	 * speed and heading, so that it moves at a steady pace whatever the timing of the fixes.
	 */
	private shownPos: LatLon;
	private fixPos: LatLon;
	private fixAt = 0;
	/** velocity of the last fix, m/s towards the north and the east */
	private velocity = { north: 0, east: 0 };
	/** heading shown by the arrow, smoothed (degrees, null: unknown) */
	private shownHeading: number | null = null;
	/** smoothed speed (m/s), null before the first fix */
	private smoothSpeed: number | null = null;
	private heading: number | null = null;
	/** bearing the map turns to (MapLibre: the heading when heading up) */
	private targetBearing = 0;
	/** bearing asked by northUp() while the rotation is paused */
	private forcedBearing: number | null = null;
	/** arrow angle on screen, unwrapped so that it never spins the long way round */
	private arrowAngle = 0;
	private frame = 0;
	private lastFrame = 0;
	private viewTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(element: HTMLElement, center: LatLon, db: Database | null, private readonly style: string, private readonly callbacks: MapCallbacks) {
		this.shownPos = center;
		this.fixPos = center;
		registerMapProtocol(db);
		if (db) purgeRasterTiles(db).catch(() => undefined);
		this.map = new maplibregl.Map({
			container: element,
			style: styleUrl(style),
			center: lngLat(center),
			zoom: 16,
			maxZoom: MAX_ZOOM,
			maxPitch: 0,
			pitchWithRotate: false,
			touchPitch: false,
			attributionControl: { compact: true },
			// Handling closer to CoMaps: smooth wheel, the labels fade quickly
			fadeDuration: 150,
		});
		this.map.touchZoomRotate.enableRotation();
		applyRotationThreshold(this.map);
		this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-left");

		const icon = document.createElement("div");
		icon.className = "me-icon";
		this.meArrow = document.createElement("div");
		this.meArrow.className = "me-arrow";
		icon.append(this.meArrow);
		// Subpixel: a marker rounded to whole pixels shakes over a map that moves smoothly
		this.me = new maplibregl.Marker({ element: icon, subpixelPositioning: true }).setLngLat(lngLat(center)).addTo(this.map);

		this.map.on("style.load", () => this.addLayers());
		this.map.on("error", (e) => {
			// No style (offline before the first visit): a plain background, our layers still show
			// (a tile or a font error has a source, or comes once the style is there)
			if (this.map.isStyleLoaded() || this.styleFailed || (e as { sourceId?: string }).sourceId) return;
			console.warn("[map] style unavailable", e.error);
			this.styleFailed = true;
			this.map.setStyle({ version: 8, sources: {}, layers: [{ id: "land", type: "background", paint: { "background-color": LAND_COLOR } }] });
			window.addEventListener("online", () => this.map.setStyle(styleUrl(this.style)), { once: true });
		});

		this.map.on("click", (e) => this.onClick(e.point, e.lngLat));
		this.map.on("mouseenter", "ol-lights", (e: MapLayerMouseEvent) => {
			this.map.getCanvas().style.cursor = "pointer";
			const id = e.features?.[0]?.properties?.id;
			if (id === undefined) return;
			this.lightPopup?.remove();
			this.lightPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10, className: "light-tooltip" })
				.setLngLat(e.lngLat)
				.setText(`#${id}`)
				.addTo(this.map);
		});
		this.map.on("mouseleave", "ol-lights", () => {
			this.map.getCanvas().style.cursor = "";
			this.lightPopup?.remove();
			this.lightPopup = null;
		});

		// User gestures (events of the camera moved by code have no originalEvent)
		this.map.on("movestart", (e) => {
			if (!e.originalEvent) return;
			this.userMoving = true;
			callbacks.onUserMove?.();
		});
		this.map.on("moveend", () => {
			this.userMoving = false;
			// End of the recentering glide (or a gesture stopped it): the camera loop takes over
			if (this.easing) {
				this.easing = false;
				this.anchor = null;
			}
			this.endUserZoom();
			this.scheduleView();
			if (this.follow.position) this.animate();
		});
		this.map.on("move", () => this.scheduleView());
		// A camera change by code cancels a gesture that is starting (MapLibre runs both through one
		// scheduler): the camera waits as long as a finger or the mouse is on the map
		const press = (down: boolean) => {
			this.touching = down;
			if (!down) this.animate();
		};
		this.map.on("touchstart", () => press(true));
		this.map.on("touchend", (e) => press(e.originalEvent.touches.length > 0));
		this.map.on("touchcancel", (e) => press(e.originalEvent.touches.length > 0));
		this.map.on("mousedown", () => press(true));
		this.map.on("mouseup", () => press(false));
		this.map.on("wheel", () => {
			this.wheelAt = performance.now();
			this.animate();
		});
		this.map.on("dragstart", () => {
			this.follow = { ...this.follow, position: false };
			callbacks.onUserDrag();
		});
		this.map.on("rotate", () => {
			this.updateArrow();
			callbacks.onBearing?.(-this.map.getBearing());
		});
		this.map.on("rotatestart", (e) => {
			if (!e.originalEvent || !this.follow.position || !this.follow.headingUp || this.rotatePaused) return;
			this.rotatePaused = true;
			callbacks.onUserRotate?.();
		});
		this.map.on("zoomstart", (e) => {
			if (!e.originalEvent) return;
			this.userZooming = true;
		});
		this.map.on("zoomend", () => this.endUserZoom());
		// The element may be hidden (x-cloak, background tab) when MapLibre measures it
		new ResizeObserver(() => {
			this.map.resize();
			this.animate();
		}).observe(element);
	}

	// ------------------------------------------------------------ layers

	private addLayers(): void {
		const map = this.map;
		for (const id of SOURCES) if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: this.data.get(id)! });
		// Lines under the labels of the base map, like CoMaps; points on top
		const firstLabel = map.getStyle().layers.find((layer) => layer.type === "symbol")?.id;
		const round = { "line-cap": "round", "line-join": "round" } as const;
		map.addLayer({ id: "ol-route-casing", type: "line", source: "ol-route", layout: round, paint: { "line-color": "#0b2a55", "line-width": 9, "line-opacity": 0.35, "line-blur": 1 } }, firstLabel);
		map.addLayer({ id: "ol-route", type: "line", source: "ol-route", layout: round, paint: { "line-color": ROUTE_COLOR, "line-width": 7, "line-opacity": 0.85 } }, firstLabel);
		map.addLayer({ id: "ol-trip", type: "line", source: "ol-trip", layout: round, paint: { "line-color": ["get", "color"], "line-width": 5 } }, firstLabel);
		map.addLayer({ id: "ol-roads", type: "line", source: "ol-roads", layout: round, paint: { "line-color": ADMIN_COLOR, "line-width": ["get", "width"], "line-opacity": ["get", "opacity"] } }, firstLabel);
		map.addLayer({ id: "ol-accuracy", type: "fill", source: "ol-accuracy", paint: { "fill-color": "#3388ff", "fill-opacity": 0.12 } });
		map.addLayer({
			id: "ol-lights",
			type: "circle",
			source: "ol-lights",
			paint: {
				"circle-radius": ["get", "radius"],
				"circle-color": ["get", "fill"],
				"circle-stroke-color": ["get", "stroke"],
				"circle-stroke-width": ["get", "strokeWidth"],
				"circle-pitch-alignment": "map",
			},
		});
		map.addLayer({ id: "ol-arrow", type: "line", source: "ol-arrow", layout: round, paint: { "line-color": ADMIN_COLOR, "line-width": 4 } });
	}

	private setData(id: SourceId, features: Feature[]): void {
		const data = collection(features);
		this.data.set(id, data);
		(this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
	}

	/** The style as MapLibre uses it (fonts for the offline download), if loaded */
	loadedStyle(): StyleSpecification | undefined {
		return this.map.isStyleLoaded() ? this.map.getStyle() : undefined;
	}

	getCenter(): LatLon {
		const c = this.map.getCenter();
		return { lat: c.lat, lon: c.lng };
	}

	private onClick(point: maplibregl.Point, at: maplibregl.LngLat): void {
		if (performance.now() - this.editDragEnd < 400) return;
		if (this.map.getLayer("ol-lights")) {
			const hits = this.map.queryRenderedFeatures(
				[
					[point.x - LIGHT_TAP_PX, point.y - LIGHT_TAP_PX],
					[point.x + LIGHT_TAP_PX, point.y + LIGHT_TAP_PX],
				],
				{ layers: ["ol-lights"] },
			);
			let best: { id: number; d: number } | null = null;
			for (const hit of hits) {
				const [lon, lat] = (hit.geometry as GeoJSON.Point).coordinates;
				const p = this.map.project([lon, lat]);
				const d = Math.hypot(p.x - point.x, p.y - point.y);
				if (!best || d < best.d) best = { id: Number(hit.properties.id), d };
			}
			if (best) {
				this.callbacks.onLightClick(best.id);
				return;
			}
		}
		this.callbacks.onMapClick({ lat: at.lat, lon: at.lng });
	}

	/** Reports the visible area to onViewChange. */
	emitView(): void {
		const b = this.map.getBounds();
		this.callbacks.onViewChange?.({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }, this.map.getZoom() + 1);
	}

	/** While the camera moves (every frame when following), the view is reported at most every VIEW_REPORT_MS. */
	private scheduleView(): void {
		if (this.viewTimer) return;
		this.viewTimer = setTimeout(() => {
			this.viewTimer = null;
			this.emitView();
		}, VIEW_REPORT_MS);
	}

	// ------------------------------------------------------------ position and camera

	/**
	 * New GPS position. `heading`: degrees (null: unknown), `speed`: m/s.
	 * The map follows it as `follow` says.
	 */
	setPosition(p: LatLon, heading: number | null, speed: number, accuracy: number, follow: FollowMode): void {
		const wasFollowing = this.follow.position;
		this.setFollow(follow);
		const jump = !follow.position || !wasFollowing || haversine(this.shownPos, p) > 500;
		if (jump) this.shownPos = p;
		this.fixPos = p;
		this.fixAt = performance.now();
		const moving = heading !== null && speed >= HEADING_MIN_SPEED;
		const h = ((heading ?? 0) * Math.PI) / 180;
		this.velocity = moving ? { north: speed * Math.cos(h), east: speed * Math.sin(h) } : { north: 0, east: 0 };

		this.setData("ol-accuracy", [circle(p, Math.max(accuracy, 2))]);
		this.meArrow.classList.toggle("no-heading", heading === null);
		if (heading === null) this.heading = this.shownHeading = null;
		else if (this.heading === null || (speed >= HEADING_MIN_SPEED && Math.abs(signedAngle(this.heading, heading)) >= HEADING_DEADBAND)) this.heading = heading;
		if (this.shownHeading === null || jump) this.shownHeading = this.heading;

		if (follow.position && !this.rotatePaused) {
			if (!follow.headingUp) this.targetBearing = 0;
			else if (this.heading !== null && speed >= HEADING_MIN_SPEED) this.targetBearing = this.heading;
		}

		this.smoothSpeed = this.smoothSpeed === null ? speed : this.smoothSpeed + SPEED_SMOOTHING * (speed - this.smoothSpeed);
		this.animate();
	}

	/** What the map does while it follows the position (Settings): applied at once, the camera glides there. */
	setFollow(follow: FollowMode): void {
		const before = this.follow;
		this.follow = { ...follow };
		if (follow.position === before.position && follow.headingUp === before.headingUp && follow.speedZoom === before.speedZoom) return;
		// Following starts: the camera glides from where the position is now
		if (follow.position && !before.position) this.anchor = null;
		// The zoom stops following the speed: it stays where it is
		if (!follow.speedZoom && before.speedZoom) this.manualZoom = null;
		if (follow.headingUp !== before.headingUp) {
			this.rotatePaused = false;
			this.forcedBearing = null;
			this.targetBearing = follow.headingUp ? (this.heading ?? this.map.getBearing()) : 0;
		}
		this.animate();
	}

	/** After a zoom by the user: the chosen zoom becomes the zoom of the current mode. */
	private endUserZoom(): void {
		if (!this.userZooming) return;
		this.userZooming = false;
		this.keepUserZoom(this.map.getZoom());
		// The gesture may have moved the position on screen: it glides back to its place
		this.anchor = null;
		this.animate();
	}

	/**
	 * Keeps a zoom chosen by the user while following: relative to the framing (zooming out only:
	 * the light must stay in view), relative to the speed, or as is.
	 */
	private keepUserZoom(zoom: number): void {
		if (!this.follow.position) return;
		if (this.focus) this.frameOffset = Math.min(0, zoom - this.frameZoomBase);
		else if (this.follow.speedZoom) this.zoomOffset = zoom - this.speedZoomBase();
		else this.manualZoom = zoom;
	}

	/** Zoom of the current (smoothed) speed, without the user's offset */
	private speedZoomBase(): number {
		return zoomForSpeed((this.smoothSpeed ?? 0) * 3.6);
	}

	private clampZoom(zoom: number): number {
		return Math.min(Math.max(zoom, this.map.getMinZoom()), this.map.getMaxZoom());
	}

	/** Zoom the camera goes to while following, on a map turned to `bearing`. */
	private goalZoom(bearing: number): number {
		if (this.focus) {
			this.frameZoomBase = this.frameZoom(this.focus, bearing);
			return this.clampZoom(this.frameZoomBase + this.frameOffset);
		}
		if (this.follow.speedZoom) return this.clampZoom(this.speedZoomBase() + this.zoomOffset);
		this.manualZoom ??= this.map.getZoom();
		return this.clampZoom(this.manualZoom);
	}

	/**
	 * Follows the position again, with the heading (after a gesture paused it) and the zoom of
	 * the mode (with the user's offset). The camera glides there, or jumps from far away.
	 */
	center(p: LatLon): void {
		this.rotatePaused = false;
		this.forcedBearing = null;
		this.follow = { ...this.follow, position: true };
		this.shownPos = this.fixPos = p;
		this.fixAt = performance.now();
		// Without the speed zoom, the zoom the map has now (not too far out) is kept
		if (!this.follow.speedZoom) this.manualZoom = Math.max(this.map.getZoom(), RECENTER_MIN_ZOOM);
		if (!this.follow.headingUp) this.targetBearing = 0;
		else if (this.heading !== null) this.targetBearing = this.heading;
		this.map.stop();
		const bearing = this.targetBearing;
		const zoom = this.goalZoom(bearing);
		const goal = this.anchorGoal(zoom, bearing);
		const camera = { center: this.centerFor(p, goal, zoom, bearing), zoom, bearing, padding: NO_PADDING };
		const now = this.map.project(lngLat(p));
		const container = this.map.getContainer();
		const far = Math.hypot(now.x - goal.x, now.y - goal.y) > GLIDE_MAX_SCREENS * Math.hypot(container.clientWidth, container.clientHeight);
		this.anchor = null;
		if (far || Math.abs(this.map.getZoom() - zoom) > 4) this.map.jumpTo(camera);
		else {
			// The camera loop waits for the end of the glide (moveend), then takes over
			this.easing = true;
			this.easingUntil = performance.now() + RECENTER_MS + 400;
			this.map.easeTo({ ...camera, duration: RECENTER_MS });
		}
		this.animate();
	}

	/** Puts the north up. While following, the map stops turning with the heading (until center()). */
	northUp(): void {
		if (this.follow.position && this.follow.headingUp && !this.rotatePaused) {
			this.rotatePaused = true;
			this.callbacks.onUserRotate?.();
		}
		this.targetBearing = 0;
		if (this.follow.position) {
			this.forcedBearing = 0;
			this.animate();
		} else this.map.easeTo({ bearing: 0, duration: 450 });
	}

	isFollowing(): boolean {
		return this.follow.position;
	}

	/** The interface around the map changed size (dashboard, strips): the position keeps clear of it. */
	refreshCamera(): void {
		this.animate();
	}

	/** The arrow shows the heading on screen: heading - map bearing. */
	private updateArrow(): void {
		const angle = (this.shownHeading ?? 0) - this.map.getBearing();
		this.arrowAngle += signedAngle(this.arrowAngle, angle);
		this.meArrow.style.transform = `rotate(${this.arrowAngle}deg)`;
	}

	/**
	 * Where the position (and a framed light) may be shown (px, in the map element): the map
	 * left visible by the search bar and the dashboard, less the safe margins.
	 */
	private safeArea(): { left: number; right: number; top: number; bottom: number } {
		const container = this.map.getContainer();
		const width = container.clientWidth;
		const height = container.clientHeight;
		let top = (this.callbacks.topInset?.() ?? 0) + SAFE_MARGIN_Y;
		let bottom = height - (this.callbacks.bottomInset?.() ?? 0) - SAFE_MARGIN_Y;
		if (bottom - top < 60) {
			// Hardly any map left (landscape phone): the middle of what remains
			const middle = Math.min(Math.max((top + bottom) / 2, 30), height - 30);
			top = middle - 30;
			bottom = middle + 30;
		}
		let left = SAFE_MARGIN_X;
		let right = width - SAFE_MARGIN_X;
		if (right - left < 60) {
			left = width / 2 - 30;
			right = width / 2 + 30;
		}
		return { left, right, top, bottom };
	}

	/** The map turns with the direction of travel (the position then sits low on the screen) */
	private headingUpActive(): boolean {
		return this.follow.headingUp && !this.rotatePaused && this.heading !== null;
	}

	/**
	 * Screen point where the position should be, at `zoom` on a map turned to `bearing`:
	 * framing a light, the middle of the position and the light is the middle of the visible
	 * map; heading up, the position is low on it; otherwise in its middle. Always inside the
	 * safe area, whatever the light: the position is never hidden by the interface.
	 */
	private anchorGoal(zoom: number, bearing: number): { x: number; y: number } {
		const area = this.safeArea();
		const x = (area.left + area.right) / 2;
		const y = (area.top + area.bottom) / 2;
		let goal = { x, y };
		if (this.focus) {
			const v = this.screenVector(this.shownPos, this.focus, zoom, bearing);
			goal = { x: x - v.x / 2, y: y - v.y / 2 };
		} else if (this.headingUpActive()) goal = { x, y: area.top + (area.bottom - area.top) * POSITION_HEIGHT };
		return { x: Math.min(Math.max(goal.x, area.left), area.right), y: Math.min(Math.max(goal.y, area.top), area.bottom) };
	}

	/** Vector from `from` to `to` on screen (px) at `zoom`, on a map turned to `bearing`. */
	private screenVector(from: LatLon, to: LatLon, zoom: number, bearing: number): { x: number; y: number } {
		const a = maplibregl.MercatorCoordinate.fromLngLat(lngLat(from));
		const b = maplibregl.MercatorCoordinate.fromLngLat(lngLat(to));
		const world = 512 * 2 ** zoom;
		const r = (bearing * Math.PI) / 180;
		const mx = (b.x - a.x) * world;
		const my = (b.y - a.y) * world;
		return { x: mx * Math.cos(r) + my * Math.sin(r), y: -mx * Math.sin(r) + my * Math.cos(r) };
	}

	/** Map center that shows `p` at the screen point `anchor`, at `zoom` on a map turned to `bearing`. */
	private centerFor(p: LatLon, anchor: { x: number; y: number }, zoom: number, bearing: number): maplibregl.LngLat {
		const container = this.map.getContainer();
		const dx = container.clientWidth / 2 - anchor.x;
		const dy = container.clientHeight / 2 - anchor.y;
		const world = 512 * 2 ** zoom;
		const r = (bearing * Math.PI) / 180;
		const m = maplibregl.MercatorCoordinate.fromLngLat(lngLat(p));
		return new maplibregl.MercatorCoordinate(m.x + (dx * Math.cos(r) - dy * Math.sin(r)) / world, m.y + (dx * Math.sin(r) + dy * Math.cos(r)) / world).toLngLat();
	}

	/**
	 * Largest zoom showing the position and `light` inside the safe area, on a map turned to
	 * `bearing`, between FRAME_MIN_ZOOM and FRAME_MAX_ZOOM.
	 */
	private frameZoom(light: LatLon, bearing: number): number {
		const v = this.screenVector(this.shownPos, light, 0, bearing);
		const area = this.safeArea();
		const scale = Math.min((area.right - area.left) / Math.max(Math.abs(v.x), 1e-9), (area.bottom - area.top) / Math.max(Math.abs(v.y), 1e-9));
		return Math.min(Math.max(Math.log2(scale), FRAME_MIN_ZOOM), FRAME_MAX_ZOOM);
	}

	/**
	 * Next light to frame with the position (null: none). The camera glides from following
	 * the position to framing both, and back.
	 */
	setFocus(light: LatLon | null): void {
		this.focus = light ? { lat: light.lat, lon: light.lon } : null;
		this.animate();
	}

	// ------------------------------------------------------------ zoom scale

	/**
	 * Current zoom, and the largest zoom allowed (null: the map's): while a light is framed,
	 * the zoom keeping it in view with the position. `auto`: the zoom follows the speed or the
	 * framing, `offset`: how far the user moved it from there.
	 */
	zoomState(): { zoom: number; min: number; max: number; limit: number | null; auto: boolean; offset: number } {
		const framing = this.follow.position && this.focus !== null;
		const auto = this.follow.position && (framing || this.follow.speedZoom);
		return {
			zoom: this.map.getZoom(),
			min: this.map.getMinZoom(),
			max: this.map.getMaxZoom(),
			limit: framing ? this.clampZoom(this.frameZoomBase) : null,
			auto,
			offset: !auto ? 0 : framing ? this.frameOffset : this.zoomOffset,
		};
	}

	/**
	 * Zoom chosen on the zoom scale: applied at once (around the position while following),
	 * kept by the camera as a gesture zoom would be. Returns the zoom applied.
	 */
	setUserZoom(zoom: number): number {
		const limit = this.zoomState().limit;
		zoom = this.clampZoom(limit === null ? zoom : Math.min(zoom, limit));
		if (this.follow.position) {
			this.keepUserZoom(zoom);
			this.zoomSnap = true;
			this.animate();
		} else this.map.jumpTo({ zoom });
		return zoom;
	}

	/** Back to the zoom of the speed or of the framing, without the user's offset. */
	resetUserZoom(): void {
		if (this.focus) this.frameOffset = 0;
		else this.zoomOffset = 0;
		this.animate();
	}

	/** Starts the camera animation (smooth position, bearing and zoom) if it is not running. */
	private animate(): void {
		if (this.frame) return;
		this.lastFrame = performance.now();
		this.frame = requestAnimationFrame(() => this.step());
	}

	private step(): void {
		this.frame = 0;
		// One clock for everything (the frame timestamp may be older than the last fix)
		const now = performance.now();
		const dt = Math.min(Math.max(now - this.lastFrame, 0), 200);
		this.lastFrame = now;
		let moving = false;

		// Position: towards the last fix extrapolated at its velocity. The target is led by
		// POSITION_TAU so that the exponential follow does not lag behind a steady motion.
		const ahead = Math.min((now - this.fixAt) / 1000, PREDICT_MAX_S) + POSITION_TAU / 1000;
		const metersPerLat = 111320;
		const metersPerLon = 111320 * Math.cos((this.fixPos.lat * Math.PI) / 180);
		const target = {
			lat: this.fixPos.lat + (this.velocity.north * ahead) / metersPerLat,
			lon: this.fixPos.lon + (this.velocity.east * ahead) / metersPerLon,
		};
		const kp = 1 - Math.exp(-dt / POSITION_TAU);
		const dLat = target.lat - this.shownPos.lat;
		const dLon = target.lon - this.shownPos.lon;
		if (Math.hypot(dLat * metersPerLat, dLon * metersPerLon) > 0.02 || this.velocity.north || this.velocity.east) {
			this.shownPos = { lat: this.shownPos.lat + dLat * kp, lon: this.shownPos.lon + dLon * kp };
			moving = true;
		}
		this.me.setLngLat(lngLat(this.shownPos));

		// Heading of the arrow: smoothed like the map rotation, so that the arrow does not jerk at each fix
		if (this.heading !== null && this.shownHeading !== null) {
			const diff = signedAngle(this.shownHeading, this.heading);
			if (Math.abs(diff) > 0.05) {
				this.shownHeading += diff * (1 - Math.exp(-dt / HEADING_TAU));
				moving = true;
			} else this.shownHeading = this.heading;
		}

		const userInput = this.userMoving || this.userZooming || this.touching || now - this.wheelAt < 400;
		if (!this.follow.position) this.anchor = null;
		else if (userInput || (this.easing && now < this.easingUntil)) {
			// The camera waits; it then glides from where the gesture left the position
			this.anchor = null;
			moving = true;
		} else {
			if (this.easing) {
				// The glide did not end (background page): the loop takes over
				this.easing = false;
				this.map.stop();
				this.anchor = null;
			}
			if (this.followCamera(dt)) moving = true;
		}
		this.updateArrow();
		if (moving) this.animate();
	}

	/**
	 * One frame of the camera following the position: bearing, zoom and the screen point of
	 * the position glide to what the mode asks for. Returns true while they move.
	 */
	private followCamera(dt: number): boolean {
		let moving = false;
		// Bearing
		let bearing = this.map.getBearing();
		const goal = this.rotatePaused ? this.forcedBearing : this.targetBearing;
		if (goal !== null) {
			const diff = signedAngle(bearing, goal);
			if (Math.abs(diff) > 0.05) {
				bearing += Math.abs(diff) < 0.3 ? diff : diff * (1 - Math.exp(-dt / BEARING_TAU));
				moving = true;
			} else {
				bearing = goal;
				if (this.rotatePaused) this.forcedBearing = null;
			}
		}
		// Zoom of the mode (speed, framing or the user's), at once after the zoom scale
		const zoomGoal = this.goalZoom(bearing);
		let zoom = this.map.getZoom();
		if (this.zoomSnap || Math.abs(zoomGoal - zoom) < 0.005) zoom = zoomGoal;
		else {
			zoom += (zoomGoal - zoom) * (1 - Math.exp(-dt / ZOOM_TAU));
			moving = true;
		}
		this.zoomSnap = false;
		// Screen point of the position: from where it is now (start, after a gesture) to its place
		const anchorGoal = this.anchorGoal(zoom, bearing);
		if (!this.anchor) {
			const p = this.map.project(lngLat(this.shownPos));
			const container = this.map.getContainer();
			const far = Math.hypot(p.x - anchorGoal.x, p.y - anchorGoal.y) > GLIDE_MAX_SCREENS * Math.hypot(container.clientWidth, container.clientHeight);
			this.anchor = far ? anchorGoal : { x: p.x, y: p.y };
		}
		const dx = anchorGoal.x - this.anchor.x;
		const dy = anchorGoal.y - this.anchor.y;
		if (Math.hypot(dx, dy) < 0.3) this.anchor = anchorGoal;
		else {
			const k = 1 - Math.exp(-dt / ANCHOR_TAU);
			this.anchor = { x: this.anchor.x + dx * k, y: this.anchor.y + dy * k };
			moving = true;
		}
		this.map.jumpTo({ center: this.centerFor(this.shownPos, this.anchor, zoom, bearing), zoom, bearing, padding: NO_PADDING });
		return moving;
	}

	// ------------------------------------------------------------ lights

	/** Removes every light marker. */
	clearLights(): void {
		this.lights.clear();
		this.setData("ol-lights", []);
	}

	/** Hides the marker of a light (the one an admin is moving: its old place). */
	hideLight(lightId: number | null): void {
		this.hiddenLightId = lightId;
	}

	/** Draws the light markers: exactly these lights (a deleted one disappears). */
	updateLights(lights: Iterable<Light>, colorOf: (light: Light) => LightColor): void {
		const all = [...lights].filter((light) => light.id !== this.hiddenLightId);
		// Lights at the same point (the approaches of one OSM signal node) are drawn a few
		// meters before it, on their approach road; a light alone stays where it is
		const shared = new Map<string, number>();
		const key = (light: Light) => `${light.lat.toFixed(5)},${light.lon.toFixed(5)}`;
		for (const light of all) shared.set(key(light), (shared.get(key(light)) ?? 0) + 1);
		this.lights.clear();
		for (const light of all) {
			const apart = light.approachBearing >= 0 && (shared.get(key(light)) ?? 0) > 1;
			const p = apart ? destination(light, (light.approachBearing + 180) % 360, MARKER_OFFSET_M) : light;
			const isTarget = light.id === this.targetId;
			const highlighted = this.highlightIds.has(light.id);
			this.lights.set(light.id, {
				type: "Feature",
				properties: {
					id: light.id,
					fill: COLORS[colorOf(light)],
					stroke: isTarget ? "#121212" : highlighted ? ROUTE_COLOR : "#ffffff",
					strokeWidth: isTarget || highlighted ? 3 : 2,
					radius: isTarget ? 9 : 6,
				},
				geometry: { type: "Point", coordinates: lngLat(p) },
			});
		}
		this.setData("ol-lights", [...this.lights.values()]);
	}

	// ------------------------------------------------------------ admin light placement

	/** Draws the roads a light may be placed on (`selected`: index of the chosen one), or removes them. */
	setRoads(roads: Array<{ points: LatLon[] }> | null, selected: number | null = null): void {
		this.setData(
			"ol-roads",
			(roads ?? []).map((road, i) => line(road.points, { width: i === selected ? 8 : 4, opacity: i === selected ? 0.9 : 0.45 })),
		);
	}

	/**
	 * Shows the light being placed at `p`, with an arrow for the traffic facing it
	 * (`bearing`), or removes it (null). `onDrag` returns where the dragged light goes.
	 */
	setEditLight(p: LatLon | null, bearing = 0, onDrag?: (to: LatLon) => { position: LatLon; bearing: number }): void {
		if (!p) {
			this.editMarker?.remove();
			this.editMarker = null;
			this.editDrag = null;
			this.setData("ol-arrow", []);
			return;
		}
		if (!this.editMarker) {
			const element = document.createElement("div");
			element.className = "edit-light-icon";
			element.innerHTML = '<div class="edit-light"></div>';
			this.editMarker = new maplibregl.Marker({ element, draggable: true }).setLngLat(lngLat(p)).addTo(this.map);
			this.editMarker.on("dragend", () => (this.editDragEnd = performance.now()));
		}
		const marker = this.editMarker;
		if (this.editDrag) marker.off("drag", this.editDrag);
		this.editDrag = null;
		if (onDrag) {
			this.editDrag = () => {
				const to = marker.getLngLat();
				const placed = onDrag({ lat: to.lat, lon: to.lng });
				marker.setLngLat(lngLat(placed.position));
				this.drawArrow(placed.position, placed.bearing);
			};
			marker.on("drag", this.editDrag);
		}
		marker.setLngLat(lngLat(p));
		this.drawArrow(p, bearing);
	}

	/** Arrow on the road, pointing to the light in the direction of the traffic facing it. */
	private drawArrow(p: LatLon, bearing: number): void {
		const tail = destination(p, (bearing + 180) % 360, 28);
		const tip = destination(p, (bearing + 180) % 360, 6);
		const left = destination(tip, (bearing + 180 + 35) % 360, 8);
		const right = destination(tip, (bearing + 180 - 35) % 360, 8);
		this.setData("ol-arrow", [line([tail, tip]), line([left, tip, right])]);
	}

	/** Meters per screen pixel at the center of the map. */
	metersPerPixel(): number {
		const center = this.map.getCenter();
		return (40075016.686 * Math.cos((center.lat * Math.PI) / 180)) / 2 ** (this.map.getZoom() + 9);
	}

	private stopFollowing(): void {
		this.follow = { ...this.follow, position: false };
		this.anchor = null;
	}

	/** Centers the map on a point (zoom at least `minZoom`), without following the position. */
	showPoint(p: LatLon, minZoom = 16): void {
		this.stopFollowing();
		this.map.jumpTo({ center: lngLat(p), zoom: Math.max(this.map.getZoom(), minZoom), padding: { top: 0, bottom: 0, left: 0, right: 0 } });
	}

	setTarget(lightId: number | null): void {
		this.targetId = lightId;
	}

	setHighlights(ids: number[]): void {
		this.highlightIds = new Set(ids);
	}

	setRoute(points: LatLon[] | null): void {
		this.setData("ol-route", points ? [line(points)] : []);
	}

	setDestination(p: LatLon | null): void {
		this.destinationMarker?.remove();
		if (!p) {
			this.destinationMarker = null;
			return;
		}
		const element = document.createElement("div");
		element.className = "destination-icon";
		element.innerHTML = '<div class="destination-pin"></div>';
		this.destinationMarker = new maplibregl.Marker({ element, anchor: "bottom" }).setLngLat(lngLat(p)).addTo(this.map);
	}

	/**
	 * Shows the places found by the search as pins (none: removes them) and frames them.
	 * Tapping a pin calls `onPick` with its index.
	 */
	setSearchPins(places: Array<LatLon & { label: string }>, onPick: (index: number) => void): void {
		for (const marker of this.searchMarkers) marker.remove();
		this.searchMarkers = places.map((place, i) => {
			const element = document.createElement("button");
			element.type = "button";
			element.className = "search-pin-icon";
			element.title = place.label;
			element.setAttribute("aria-label", place.label);
			element.innerHTML = '<div class="search-pin"></div><span></span>';
			element.querySelector("span")!.textContent = place.label;
			// the map would see the tap too (onMapClick)
			element.addEventListener("click", (event) => {
				event.stopPropagation();
				onPick(i);
			});
			return new maplibregl.Marker({ element, anchor: "bottom" }).setLngLat(lngLat(place)).addTo(this.map);
		});
		if (places.length === 0) return;
		this.stopFollowing();
		if (places.length === 1) this.showPoint(places[0], 16);
		else this.fit(places, { top: 200, left: 50, bottom: 230, right: 50 }, 16);
	}

	private fit(points: LatLon[], padding: maplibregl.PaddingOptions, maxZoom?: number): void {
		const bounds = new maplibregl.LngLatBounds();
		for (const p of points) bounds.extend(lngLat(p));
		this.map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
		this.map.fitBounds(bounds, { padding, maxZoom, bearing: this.map.getBearing() });
	}

	/** Shows the route and the current position together. */
	fitRoute(points: LatLon[]): void {
		this.stopFollowing();
		this.fit(points, { top: 200, left: 30, bottom: 230, right: 30 }, 16);
	}

	/** Draws a recorded trip, colored by speed. */
	showTrip(points: Array<LatLon & { speed: number }> | null): void {
		if (!points || points.length < 2) {
			this.setData("ol-trip", []);
			return;
		}
		const segments: Feature[] = [];
		for (let i = 1; i < points.length; i++) {
			const kmh = points[i].speed * 3.6;
			segments.push(line([points[i - 1], points[i]], { color: kmh < 10 ? COLORS.red : kmh < 30 ? COLORS.orange : COLORS.green }));
		}
		this.setData("ol-trip", segments);
		this.stopFollowing();
		this.fit(points, { top: 30, left: 30, bottom: 30, right: 30 });
	}

	invalidate(): void {
		this.map.resize();
	}
}
