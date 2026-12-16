// Map display (MapLibre, OpenFreeMap vector tiles): position, lights colored by prediction,
// route, trips. While following, the map turns to the direction of travel and zooms out
// with the speed. The map labels stay upright whatever the bearing (vector map).
//
// Zooms here are MapLibre zooms (512 px tiles): one less than the Leaflet/raster zoom
// showing the same scale. onViewChange reports the raster zoom, as the fetcher expects.

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, LngLatLike, MapLayerMouseEvent, StyleSpecification } from "maplibre-gl";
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

/** Lights are drawn a few meters before their node, on their approach road. */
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
/** With the heading up, the position sits at this fraction of the visible map height (from the top). */
const POSITION_HEIGHT = 0.75;
/**
 * Time constants (ms) of the map rotation, of the shown heading (arrow), of the shown
 * position, of the speed zoom and of the camera offset. Slow enough to hide the GPS noise.
 */
const BEARING_TAU = 450;
const HEADING_TAU = 450;
const POSITION_TAU = 300;
const ZOOM_TAU = 350;
const PADDING_TAU = 250;
/** Framing the next light: blend time constant (ms), margins (px) and zoom bounds */
const FRAME_TAU = 600;
const FRAME_MARGIN = 48;
/** room left under the search bar while framing (px) */
const FRAME_TOP = 84;
const FRAME_MIN_ZOOM = 12.5;
const FRAME_MAX_ZOOM = 17;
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
	/** The map rotation changed (degrees, clockwise rotation of the map: -heading when heading up) */
	onBearing?(bearing: number): void;
	/** Pixels at the bottom of the map hidden by the interface */
	bottomInset?(): number;
	/** After every pan/zoom, and once at start. `zoom`: raster (Leaflet) zoom. */
	onViewChange?(bounds: ViewBounds, zoom: number): void;
}

export class MapView {
	readonly map: maplibregl.Map;
	private me: maplibregl.Marker;
	private meArrow: HTMLElement;
	private destinationMarker: maplibregl.Marker | null = null;
	private lightPopup: maplibregl.Popup | null = null;
	/** GeoJSON of our layers: kept to be put back when the style (re)loads */
	private data = new Map<SourceId, GeoJSON.FeatureCollection>(SOURCES.map((id) => [id, collection([])]));
	private lights = new Map<number, Feature>();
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
	/** Next light framed with the position (null: none), and its smoothed shown position */
	private focus: LatLon | null = null;
	private shownFocus: LatLon | null = null;
	/** 0: the camera follows the position, 1: it frames the position and the light */
	private frameBlend = 0;
	/** zoom of the framing (without the user's offset), last computed */
	private frameZoomBase = 16;
	/** zoom to come back to after a framing when the zoom does not follow the speed */
	private zoomBeforeFrame: number | null = null;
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
	/** zoom the speed asks for, reached smoothly (null: none) */
	private targetZoom: number | null = null;
	/** top/bottom camera padding: puts the position low on the screen when heading up */
	private padTop = 0;
	private padBottom = 0;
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
			if (e.originalEvent) this.userMoving = true;
		});
		this.map.on("moveend", () => {
			this.userMoving = false;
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
			this.targetZoom = null;
			this.userZooming = true;
		});
		this.map.on("zoomend", () => this.endUserZoom());
		// The element may be hidden (x-cloak, background tab) when MapLibre measures it
		new ResizeObserver(() => this.map.resize()).observe(element);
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
		this.follow = follow;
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
		if (follow.position && follow.speedZoom && !this.userZooming && !this.focus) this.targetZoom = this.speedZoom();
		this.animate();
	}

	/** After a zoom by the user: the chosen zoom becomes the zoom of the current speed. */
	private endUserZoom(): void {
		if (!this.userZooming) return;
		this.userZooming = false;
		// Relative to the zoom the camera was following: the framing's or the speed's
		if (this.follow.position && this.focus) this.zoomOffset = this.map.getZoom() - this.frameZoomBase;
		else if (this.follow.position && this.follow.speedZoom) this.zoomOffset = this.map.getZoom() - this.speedZoomBase();
		this.animate();
	}

	/** Zoom of the current (smoothed) speed, without the user's offset */
	private speedZoomBase(): number {
		return zoomForSpeed((this.smoothSpeed ?? 0) * 3.6);
	}

	/** Zoom the camera takes at the current speed: the speed's zoom plus the user's offset */
	private speedZoom(): number {
		return Math.min(Math.max(this.speedZoomBase() + this.zoomOffset, this.map.getMinZoom()), this.map.getMaxZoom());
	}

	/** Follows the position again, with the heading (after a gesture paused it) and the speed zoom (with the user's offset). */
	center(p: LatLon): void {
		this.rotatePaused = false;
		this.forcedBearing = null;
		this.follow = { ...this.follow, position: true };
		this.shownPos = this.fixPos = p;
		this.fixAt = performance.now();
		// The zoom the user chose for this speed is kept (zoomOffset)
		const zoom = this.focus ? this.map.getZoom() : this.follow.speedZoom ? this.speedZoom() : Math.max(this.map.getZoom(), 15);
		this.targetZoom = null;
		if (!this.follow.headingUp) this.targetBearing = 0;
		else if (this.heading !== null) this.targetBearing = this.heading;
		this.updatePadding(1);
		this.map.stop();
		this.map.jumpTo({ center: lngLat(p), zoom, padding: { top: this.padTop, bottom: this.padBottom, left: 0, right: 0 } });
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

	/** The arrow shows the heading on screen: heading - map bearing. */
	private updateArrow(): void {
		const angle = (this.shownHeading ?? 0) - this.map.getBearing();
		this.arrowAngle += signedAngle(this.arrowAngle, angle);
		this.meArrow.style.transform = `rotate(${this.arrowAngle}deg)`;
	}

	/** Moves the camera padding towards its target (k: fraction of the way); true while it moves. */
	private updatePadding(k: number): boolean {
		let top = 0;
		let bottom = 0;
		if (this.focus) {
			// Framing: the whole visible map, between the search bar and the dashboard
			top = FRAME_TOP;
			bottom = this.callbacks.bottomInset?.() ?? 0;
		} else if (this.follow.headingUp && !this.rotatePaused && this.heading !== null) {
			const height = this.map.getContainer().clientHeight;
			const visible = Math.max(height - (this.callbacks.bottomInset?.() ?? 0), height / 3);
			const y = visible * POSITION_HEIGHT;
			if (y >= height / 2) top = 2 * y - height;
			else bottom = height - 2 * y;
		}
		const moving = Math.abs(top - this.padTop) > 0.5 || Math.abs(bottom - this.padBottom) > 0.5;
		this.padTop = moving ? this.padTop + (top - this.padTop) * k : top;
		this.padBottom = moving ? this.padBottom + (bottom - this.padBottom) * k : bottom;
		return moving && k < 1;
	}

	/**
	 * Zoom showing the position and `light` with FRAME_MARGIN around them, on a map turned to
	 * `bearing`, in the area left by the search bar and the dashboard.
	 */
	private frameZoom(light: LatLon, bearing: number): number {
		const p = this.shownPos;
		const cosLat = Math.cos((p.lat * Math.PI) / 180);
		const east = (light.lon - p.lon) * 111320 * cosLat;
		const north = (light.lat - p.lat) * 111320;
		const b = (bearing * Math.PI) / 180;
		// The vector from the position to the light, on screen (meters)
		const x = Math.abs(east * Math.cos(b) - north * Math.sin(b));
		const y = Math.abs(east * Math.sin(b) + north * Math.cos(b));
		const container = this.map.getContainer();
		const width = Math.max(container.clientWidth - 2 * FRAME_MARGIN, 50);
		const height = Math.max(container.clientHeight - FRAME_TOP - (this.callbacks.bottomInset?.() ?? 0) - 2 * FRAME_MARGIN, 50);
		const metersPerPixel = Math.max(x / width, y / height, 1e-3);
		const zoom = Math.log2((40075016.686 * cosLat) / metersPerPixel) - 9;
		return Math.min(Math.max(zoom, FRAME_MIN_ZOOM), FRAME_MAX_ZOOM);
	}

	/**
	 * Next light to frame with the position (null: none). The camera glides from following
	 * the position to framing both, and back.
	 */
	setFocus(light: LatLon | null): void {
		if (light && !this.focus && !this.follow.speedZoom) this.zoomBeforeFrame = this.map.getZoom();
		if (!light && this.focus) {
			this.focus = null;
			this.targetZoom = this.follow.speedZoom ? this.speedZoom() : this.zoomBeforeFrame;
			this.zoomBeforeFrame = null;
		}
		this.focus = light ? { lat: light.lat, lon: light.lon } : null;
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
		if (this.follow.position && userInput) moving = true;
		if (this.follow.position && !userInput) {
			const camera: maplibregl.JumpToOptions = { center: lngLat(this.shownPos) as LngLatLike };
			// Framing the next light: the camera glides to the middle of the position and the light
			const kf = 1 - Math.exp(-dt / FRAME_TAU);
			const blendGoal = this.focus ? 1 : 0;
			if (Math.abs(blendGoal - this.frameBlend) > 0.001) {
				this.frameBlend += (blendGoal - this.frameBlend) * kf;
				moving = true;
			} else this.frameBlend = blendGoal;
			if (this.focus) {
				// A new light: its shown position glides there too
				this.shownFocus = this.shownFocus ? { lat: this.shownFocus.lat + (this.focus.lat - this.shownFocus.lat) * kf, lon: this.shownFocus.lon + (this.focus.lon - this.shownFocus.lon) * kf } : this.focus;
				moving = true;
			}
			if (this.shownFocus && this.frameBlend > 0) {
				const f = this.frameBlend / 2;
				camera.center = [this.shownPos.lon + (this.shownFocus.lon - this.shownPos.lon) * f, this.shownPos.lat + (this.shownFocus.lat - this.shownPos.lat) * f];
				if (this.focus && !this.userZooming) {
					this.frameZoomBase = this.frameZoom(this.shownFocus, camera.bearing ?? this.map.getBearing());
					this.targetZoom = Math.min(Math.max(this.frameZoomBase + this.zoomOffset, this.map.getMinZoom()), this.map.getMaxZoom());
				}
			} else if (!this.focus) this.shownFocus = null;
			// Bearing
			const goal = this.rotatePaused ? this.forcedBearing : this.targetBearing;
			if (goal !== null) {
				const current = this.map.getBearing();
				const diff = signedAngle(current, goal);
				if (Math.abs(diff) > 0.05) {
					const turn = Math.abs(diff) < 0.3 ? diff : diff * (1 - Math.exp(-dt / BEARING_TAU));
					camera.bearing = current + turn;
					moving = true;
				} else if (this.rotatePaused) this.forcedBearing = null;
			}
			// Zoom asked by the speed
			if (this.targetZoom !== null && !this.userZooming) {
				const current = this.map.getZoom();
				const diff = this.targetZoom - current;
				if (Math.abs(diff) < 0.01) {
					camera.zoom = this.targetZoom;
					this.targetZoom = null;
				} else {
					camera.zoom = current + diff * (1 - Math.exp(-dt / ZOOM_TAU));
					moving = true;
				}
			}
			// Position low on the screen when the heading is up; the whole map while framing
			if (this.updatePadding(1 - Math.exp(-dt / PADDING_TAU))) moving = true;
			camera.padding = { top: this.padTop, bottom: this.padBottom, left: 0, right: 0 };
			this.map.jumpTo(camera);
		}
		this.updateArrow();
		if (moving) this.animate();
	}

	// ------------------------------------------------------------ lights

	/** Removes every light marker. */
	clearLights(): void {
		this.lights.clear();
		this.setData("ol-lights", []);
	}

	/** Creates/updates the light markers. */
	updateLights(lights: Iterable<Light>, colorOf: (light: Light) => LightColor): void {
		for (const light of lights) {
			const p = light.approachBearing >= 0 ? destination(light, (light.approachBearing + 180) % 360, MARKER_OFFSET_M) : light;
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
		this.targetZoom = null;
		this.padTop = this.padBottom = 0;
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

	private fit(points: LatLon[], padding: maplibregl.PaddingOptions, maxZoom?: number): void {
		const bounds = new maplibregl.LngLatBounds();
		for (const p of points) bounds.extend(lngLat(p));
		this.map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
		this.map.fitBounds(bounds, { padding, maxZoom, bearing: this.map.getBearing() });
	}

	/** Shows the route and the current position together. */
	fitRoute(points: LatLon[]): void {
		this.stopFollowing();
		this.fit(points, { top: 90, left: 30, bottom: 230, right: 30 }, 16);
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
