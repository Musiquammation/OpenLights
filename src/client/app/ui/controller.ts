// Application controller: wires the GPS, the light data, the server and the map
// to the reactive UI state. Every user action of index.html is a method of
// `actions` (see createActions).

import { clock } from "@/client/app/clock";
import { Geocoder, type Place } from "@/client/app/geocoding";
import { haversine, projectOnPolyline, type LatLon } from "@/client/app/geo";
import { MapView } from "@/client/app/map/mapView";
import { mountZoomScale } from "@/client/app/map/zoomScale";
import { clearTiles, countTiles, downloadTiles, tilesAround } from "@/client/app/map/offlineTiles";
import { guidance, remaining } from "@/client/app/model/guidance";
import { predict } from "@/client/app/model/prediction";
import { formatRange, speedRanges } from "@/client/app/model/speedAdvice";
import { canDrive, crossingKeys, crossingsAlong, nearestRoad, nudge, placedLight, placeOnRoad, slideTo, toNextCrossing, type Placement } from "@/client/app/model/placement";
import { SpeedLimitTracker } from "@/client/app/model/speedLimit";
import { findRouteTargetLight, findTargetLight, hasApproachPath, PassDetector, type Target } from "@/client/app/model/targeting";
import { approachFromLabel, eventLabel, roadDetails, roadName, EventType, OutageKind, type Light, type LightEvent } from "@/client/app/model/types";
import type { Api, Road } from "@/client/app/net/api";
import { options, parseLatLon } from "@/client/app/options";
import { DotsGpsProvider } from "@/client/app/providers/gps-providers";
import type { GpsFix, GpsProvider } from "@/client/app/providers/GpsProvider";
import type { Route, RoutingProvider, TravelMode } from "@/client/app/providers/RoutingProvider";
import { deleteAllDeviceData, storageEstimate, type Database } from "@/client/app/storage/db";
import { saveSettings, type Settings } from "@/client/app/storage/settings";
import { Fetcher, planFetches, planViewFetch, type FetchPlan, type ViewBounds } from "@/client/app/sync/fetcher";
import { LightStore } from "@/client/app/sync/lightStore";
import { Outbox } from "@/client/app/sync/outbox";
import { SpeedRoadStore } from "@/client/app/sync/speedRoads";
import { listTrips, TripRecorder } from "@/client/app/trips";
import { idleNav, type Mode, type PanelName, type UiState } from "@/client/app/ui/state";
import { shortId } from "@/client/app/userId";

const REFRESH_MS = 500;
const HEALTH_MS = 20_000;
const REROUTE_DISTANCE_M = 60;
const MANUAL_TARGET_MAX_M = 800;
/** Farther from the route than this, the car left it: the next light is found along its heading. */
const ROUTE_TARGET_MAX_OFFSET_M = 30;
/** localStorage key of the admin key */
export const ADMIN_KEY_STORAGE = "openLights_adminKey";
/** Roads shown around the light an admin places (meters from it): the cells of the speed limits */
const EDIT_ROADS_M = 400;
/** Zoom of the map while the admin slides the light along its road */
const EDIT_ZOOM = 19;
/** A tap selects a road this close (screen pixels) */
const ROAD_TAP_PX = 28;
/** Duration (ms) of the exit animation of a replaced speed limit sign (style.css) */
const LIMIT_LEAVE_MS = 700;
/** Overspeed starts this far above the limit (km/h: GPS speeds read a little high)... */
const OVERSPEED_ON_KMH = 3;
/** ... and ends at this far above it, so it does not blink around the limit */
const OVERSPEED_OFF_KMH = 1;

export interface ControllerDeps {
	ui: UiState;
	db: Database | null;
	api: Api | null;
	gps: GpsProvider;
	routing: RoutingProvider;
	userId: string;
	mapElement: HTMLElement;
}

const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtDate = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: "short", timeStyle: "medium" });

function relative(ms: number, now: number): string {
	const s = Math.round((now - ms) / 1000);
	if (s < 60) return `${s} s ago`;
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86400) return `${Math.round(s / 3600)} h ago`;
	return fmtDate(ms);
}

export class Controller {
	readonly ui: UiState;
	readonly store: LightStore;
	readonly outbox: Outbox;
	readonly fetcher: Fetcher;
	/** The lights of the map on screen: its own queue, so GPS fetches never delay it */
	readonly viewFetcher: Fetcher;
	readonly trips: TripRecorder;
	readonly speedRoads: SpeedRoadStore;
	private limitTracker = new SpeedLimitTracker();
	private limitKey = 0;
	map!: MapView;
	private passDetector = new PassDetector();
	private route: LatLon[] | null = null;
	private routeInfo: Route | null = null;
	private destination: LatLon | null = null;
	/** the route options of the current route (JSON): a change computes it again */
	private routedWith = "";
	private lastReroute = 0;
	private lastFix: GpsFix | null = null;
	private currentTarget: Target | null = null;
	private toastId = 0;
	private tileAbort: AbortController | null = null;
	private lastMapRefresh = 0;
	private geocoder = new Geocoder(options.GEOCODING_URL);
	private searchTimer: ReturnType<typeof setTimeout> | null = null;
	private searchAbort: AbortController | null = null;
	private places: Place[] = [];
	/** The camera moved since the last search: Enter searches again, around the new view */
	private searchStale = false;
	// Admin light placement
	private editRoads: Road[] = [];
	/** the points shared by two of editRoads (their crossings) */
	private editCrossings = new Set<string>();
	private placement: Placement | null = null;
	/** where the light starts: the center of the map (new light) or the light's position (move) */
	private editStart: LatLon | null = null;
	private editBearing: number | null = null;

	constructor(private readonly deps: ControllerDeps) {
		this.ui = deps.ui;
		this.store = new LightStore(deps.db, deps.ui.settings.cacheServerData);
		this.outbox = new Outbox(deps.api, deps.db, () => clock.now());
		this.fetcher = new Fetcher((plan) => this.executeFetch(plan));
		this.viewFetcher = new Fetcher((plan) => this.executeFetch(plan));
		this.trips = new TripRecorder(deps.db);
		const api = deps.api;
		this.speedRoads = new SpeedRoadStore(api ? (box) => api.speedRoads(box) : null, deps.db, deps.ui.settings.cacheServerData);
	}

	get settings(): Settings {
		return this.ui.settings;
	}

	async start(): Promise<void> {
		const { gps, mapElement, db } = this.deps;
		const start = gps.last ?? parseLatLon(options.GPS_DOTS_STARTPOS);
		this.map = new MapView(mapElement, start, db, options.MAP_STYLE_URL, {
			onLightClick: (id) => this.onLightClick(id),
			onMapClick: (p) => this.onMapClick(p),
			onUserDrag: () => {
				if (this.settings.followPosition) {
					this.settings.followPosition = false;
					this.toast("Map no longer follows you (tap ◎ to recenter)");
				}
			},
			topInset: () => {
				// The search bar or the navigation banner, and the strips under them (hidden ones measure 0)
				let bottom = 0;
				for (const el of document.querySelectorAll(".top > .search, .top > .strip, .top > .guide")) {
					const rect = el.getBoundingClientRect();
					if (rect.height) bottom = Math.max(bottom, rect.bottom);
				}
				return Math.max(0, bottom - mapElement.getBoundingClientRect().top);
			},
			bottomInset: () => {
				const dash = document.querySelector(".dash")?.getBoundingClientRect();
				return dash && dash.height ? Math.max(0, mapElement.getBoundingClientRect().bottom - dash.top) : 0;
			},
			onUserMove: () => (this.searchStale = true),
			onUserRotate: () => this.toast("Map no longer turns with you (tap ◎ to recenter)"),
			onBearing: (bearing) => {
				// 0 within half a degree: the compass hides once the map is north up
				const b = Math.round((((bearing % 360) + 540) % 360) - 180);
				if (b !== this.ui.mapBearing) this.ui.mapBearing = b;
			},
			onViewChange: (bounds, zoom) => this.onViewChange(bounds, zoom),
		});

		// The position keeps clear of the interface when it changes size (dashboard, strips)
		const insets = new ResizeObserver(() => this.map.refreshCamera());
		for (const el of document.querySelectorAll(".dash, .top")) insets.observe(el);
		mountZoomScale(this.map);

		// Debug mode: the MapLibre map is reachable from the console
		if (options.DEBUG) Object.assign(window, { openlightsMap: this.map.map, openlightsView: this.map });

		// Server data kept on the device: only when the setting allows it (an old copy would stay forever)
		const cached = this.ui.settings.cacheServerData ? await this.store.loadCache() : 0;
		if (this.ui.settings.cacheServerData) await this.speedRoads.loadCache().catch(() => 0);
		this.ui.lightsLoaded = this.store.lights.size;
		if (cached) this.toast(`${cached} lights loaded from the device`);
		this.store.onChange(() => (this.ui.lightsLoaded = this.store.lights.size));
		this.outbox.onChange((pending) => (this.ui.pending = pending));
		// The lights on screen are loaded even without a GPS fix
		this.map.emitView();
		this.ui.pending = await this.outbox.count();

		gps.onStatus((status, message) => {
			this.ui.gpsStatus = status;
			this.ui.gpsMessage = message;
			this.ui.dotsBlocked = gps instanceof DotsGpsProvider && gps.popupBlocked;
		});
		gps.onFix((fix) => this.onFix(fix));
		await gps.start();
		this.ui.gpsStatus = gps.status;
		this.ui.dotsBlocked = gps instanceof DotsGpsProvider && gps.popupBlocked;

		this.ui.admin.key = localStorage.getItem(ADMIN_KEY_STORAGE) ?? "";
		if (this.ui.admin.key) void this.verifyAdmin(true);

		setInterval(() => this.refresh(), REFRESH_MS);
		void this.checkServer();
		setInterval(() => void this.checkServer(), HEALTH_MS);
		void this.refreshTileCount();
		void this.refreshStorage();
		this.ui.ready = true;
	}

	// ------------------------------------------------------------ server

	private async checkServer(): Promise<void> {
		const api = this.deps.api;
		if (!api) return;
		try {
			await api.health();
			this.ui.online = true;
			await this.outbox.flush();
		} catch {
			this.ui.online = false;
		}
	}

	private async executeFetch(plan: FetchPlan): Promise<void> {
		const api = this.deps.api;
		if (!api) return;
		try {
			const result = await api.queryLights(plan.query);
			this.ui.online = true;
			await this.store.merge(result, clock.now());
		} catch (error) {
			this.ui.online = false;
			// Offline: the cached data is already in the store. Fail the plan so it is retried later.
			throw error;
		}
	}

	/** Loads the lights of the visible map (a view still being fetched is retried at the next move). */
	private onViewChange(bounds: ViewBounds, zoom: number): void {
		const plan = planViewFetch(bounds, zoom);
		if (plan) this.viewFetcher.run([plan], clock.now()).catch(() => undefined);
	}

	// ------------------------------------------------------------ GPS

	private onFix(fix: GpsFix): void {
		this.lastFix = fix;
		this.ui.speedKmh = Math.round(fix.speed * 3.6);
		this.ui.accuracy = Math.round(fix.accuracy);
		this.updateSpeedLimit(fix);
		this.updateOverspeed();
		const s = this.settings;
		this.map.setPosition(fix, fix.heading, fix.speed, fix.accuracy, { position: s.followPosition, headingUp: s.headingUp, speedZoom: s.speedZoom });
		this.trips.add(fix);
		if (this.trips.trip) this.ui.recordDistanceKm = Math.round(this.trips.trip.distanceM / 100) / 10;

		this.updateNavigation(fix);

		const plans = planFetches({
			position: fix,
			heading: fix.heading,
			speed: fix.speed,
			route: this.route,
			intersections: this.store.intersections.values(),
			settings: this.settings,
			// Standing still: show everything the server allows around us
			aroundRadius: options.MAX_INTERSECTION_RADIUS,
		});
		this.fetcher.run(plans, clock.now()).catch(() => undefined);

		this.currentTarget = this.findTarget(fix);
		// The camera frames the next light: always, or only along a route (Settings)
		const frame = s.frameNextLight === "always" || (s.frameNextLight === "route" && this.route !== null);
		this.map.setFocus(frame && this.currentTarget ? this.currentTarget.light : null);
		const passed = this.passDetector.update(fix, fix.heading, this.currentTarget);
		if (passed) this.onPassed(passed, fix.time);
		this.updateTargetView();
	}

	/** Matches the fix on a road and shows its speed limit; loads the roads ahead. */
	private updateSpeedLimit(fix: GpsFix): void {
		this.speedRoads
			.ensure(fix, fix.heading, clock.now())
			.then(() => {
				// The first roads of a place: show the limit without waiting for the next fix
				if (this.limitTracker.shown === null && this.lastFix === fix) this.showLimit(this.limitTracker.update(fix, this.speedRoads.near(fix)));
			})
			.catch(() => undefined);
		this.showLimit(this.limitTracker.update(fix, this.speedRoads.near(fix)));
	}

	/** Replaces the speed limit sign: the old one leaves, the new one enters (style.css). */
	private showLimit(kmh: number | null): void {
		const current = this.ui.limitSigns.find((sign) => !sign.leaving);
		if ((current?.kmh ?? null) === kmh) return;
		const signs = this.ui.limitSigns.filter((sign) => !sign.leaving).map((sign) => ({ ...sign, leaving: true }));
		if (kmh !== null) signs.push({ key: ++this.limitKey, kmh, leaving: false });
		this.ui.limitSigns = signs;
		this.updateOverspeed();
		const leaving = new Set(signs.filter((sign) => sign.leaving).map((sign) => sign.key));
		if (leaving.size) setTimeout(() => (this.ui.limitSigns = this.ui.limitSigns.filter((sign) => !leaving.has(sign.key))), LIMIT_LEAVE_MS);
	}

	/** How far above the shown limit the driver is (hysteresis between ON and OFF). */
	private updateOverspeed(): void {
		const limit = this.ui.limitSigns.find((sign) => !sign.leaving)?.kmh ?? null;
		const over = limit === null ? 0 : this.ui.speedKmh - limit;
		const threshold = this.ui.overspeedKmh > 0 ? OVERSPEED_OFF_KMH : OVERSPEED_ON_KMH;
		this.ui.overspeedKmh = over >= threshold ? Math.max(1, over) : 0;
	}

	private findTarget(fix: GpsFix): Target | null {
		if (this.ui.manualTargetId !== null) {
			const light = this.store.lights.get(this.ui.manualTargetId);
			if (light && haversine(fix, light) <= MANUAL_TARGET_MAX_M) return { light, distance: haversine(fix, light) };
			this.ui.manualTargetId = null;
		}
		// On a motorway there is no light: only one whose approach road is known can be ahead (the end of
		// a slip road); a light found by the heading alone belongs to the town beside the motorway
		const onMotorway = this.limitTracker.match?.road.highway === "motorway";
		const lights = onMotorway ? [...this.store.lights.values()].filter(hasApproachPath) : this.store.lights.values();
		// Along a GPS route: the next light is the one of the route (the car may still turn before a light ahead)
		if (this.route) {
			const projection = projectOnPolyline(fix, this.route);
			if (projection.offset <= ROUTE_TARGET_MAX_OFFSET_M) {
				return findRouteTargetLight(this.route, projection.along, lights, this.settings.routeLookahead);
			}
		}
		const maxDistance = this.route ? this.settings.routeLookahead : this.settings.axisLookahead;
		return findTargetLight(fix, fix.heading, lights, { maxDistance, currentId: this.currentTarget?.light.id, knownApproachOnly: onMotorway });
	}

	/** Passing a light means it was green (unless the user may run red lights). `dateMs`: the fix that saw it. */
	private onPassed(light: Light, dateMs: number): void {
		if (this.ui.manualTargetId === light.id) this.ui.manualTargetId = null;
		if (!this.settings.autoGreenOnPass) return;
		this.sendEvent(light.id, EventType.AG, false, dateMs);
		this.toast(`Passed light #${light.id}: AG sent`, "ok");
	}

	// ------------------------------------------------------------ periodic refresh

	private refresh(): void {
		const now = clock.now();
		this.ui.clockText = fmtTime(now);
		this.updateTargetView();
		if (now - this.lastMapRefresh >= clock.toSim(1000)) {
			this.lastMapRefresh = now;
			this.map.setTarget(this.currentTarget?.light.id ?? null);
			this.map.updateLights(this.store.lights.values(), (light) => this.store.predict(light.id, now).state?.color ?? "unknown");
		}
		if (this.ui.panel === "light" && this.ui.detail) this.fillDetail(this.ui.detail.id);
	}

	private updateTargetView(): void {
		const target = this.currentTarget;
		const fix = this.lastFix;
		if (!target || !fix) {
			this.ui.target = null;
			return;
		}
		const now = clock.now();
		const distance = haversine(fix, target.light);
		const prediction = this.store.predict(target.light.id, now);
		// keep the switch uncertainty (2 sigma) out of the green windows
		const marginMs = Math.max(1000, 2 * (prediction.schedule?.uncertaintyMs ?? 0));
		const limits = { minKmh: this.settings.minSpeedKmh, maxKmh: this.settings.maxSpeedKmh, marginMs };
		const ranges = prediction.schedule ? speedRanges(prediction.schedule, now, distance, limits) : [];
		const speedKmh = fix.speed * 3.6;
		let hint = "";
		if (prediction.confidence === "outage") hint = "Outage reported: be careful";
		else if (!prediction.schedule) hint = prediction.lastEvent ? "Not enough data for this light yet" : "No data for this light yet";
		else if (ranges.length === 0) hint = "No green reachable: prepare to stop";
		else if (prediction.confidence === "desync") hint = "Timing may be out of sync";
		else if (prediction.confidence === "stale") hint = "Old data: timing uncertain";
		this.ui.target = {
			id: target.light.id,
			distance: Math.round(distance),
			color: prediction.state?.color ?? "unknown",
			remainingS: prediction.state ? Math.ceil(prediction.state.remainingMs / 1000) : null,
			nextColor: prediction.state?.nextColor ?? "unknown",
			confidence: prediction.confidence,
			cycleS: prediction.schedule ? Math.round(prediction.schedule.cycleMs / 1000) : null,
			ranges: ranges.slice(0, 2).map((r) => formatRange(r, limits)),
			speedOk: ranges.length ? speedKmh >= ranges[0].minKmh - 1 && speedKmh <= ranges[0].maxKmh + 1 : null,
			hint,
			approach: approachFromLabel(target.light.approachBearing),
			road: roadName(target.light.road),
			lastSync: prediction.lastEvent ? `${eventLabel(prediction.lastEvent.type)} ${relative(prediction.lastEvent.dateMs, now)} by ${shortId(prediction.lastEvent.userId)}` : null,
			totalEvents: target.light.totalEvents,
			manual: this.ui.manualTargetId === target.light.id,
		};
	}

	// ------------------------------------------------------------ events and reports

	/**
	 * Records an event dated on this device's clock when it happened (the tap, or the GPS
	 * fix), never when it reaches the server: the outbox may send it much later, and the
	 * rhythm estimation needs the exact date.
	 */
	private sendEvent(lightId: number, type: EventType, notify = true, dateMs = clock.now()): LightEvent {
		const event: LightEvent = { lightId, dateMs, type, userId: this.deps.userId };
		this.store.addLocalEvent(event);
		void this.outbox.addEvent(event);
		if (notify) this.toast(`${eventLabel(type)} sent for light #${lightId}`, "ok");
		return event;
	}

	report(type: EventType): void {
		const id = this.ui.target?.id ?? this.ui.manualTargetId;
		if (id == null) {
			this.toast("No light ahead: tap a light on the map to select it", "error");
			return;
		}
		this.sendEvent(id, type);
		this.updateTargetView();
	}

	reportOutage(lightId: number, kind: OutageKind): void {
		const outage = { lightId, kind, userId: this.deps.userId, dateMs: clock.now(), resolved: false };
		const light = this.store.lights.get(lightId);
		if (light) light.outages.push(outage);
		void this.outbox.addOutage(outage);
		this.toast(`Outage reported for light #${lightId}`, "ok");
		this.fillDetail(lightId);
	}

	// ------------------------------------------------------------ map interactions

	private onLightClick(id: number): void {
		if (this.ui.edit.active) return;
		if (this.ui.link.active) {
			this.linkPick(id);
			return;
		}
		this.fillDetail(id);
		this.ui.panel = "light";
	}

	private onMapClick(p: LatLon): void {
		if (this.ui.edit.active) {
			this.editPickRoad(p);
			return;
		}
		if (this.ui.nav.picking) {
			this.ui.nav.picking = false;
			this.ui.nav.destinationLabel = "";
			void this.navigateTo(p);
		}
		this.ui.search.open = false;
	}

	selectTarget(id: number | null): void {
		this.ui.manualTargetId = id;
		this.passDetector.reset();
		if (this.lastFix) this.currentTarget = this.findTarget(this.lastFix);
		this.updateTargetView();
		this.ui.panel = null;
	}

	fillDetail(id: number): void {
		const light = this.store.lights.get(id);
		if (!light) return;
		const now = clock.now();
		const events = this.store.eventsFor(id);
		const prediction = predict(events, now, light.outages.some((o) => !o.resolved), this.store.rhythmFor(id));
		const s = prediction.schedule;
		this.ui.detail = {
			id,
			intersectionId: light.intersectionId,
			approach: light.approachBearing >= 0 ? `from ${approachFromLabel(light.approachBearing)} (heading ${Math.round(light.approachBearing)}°)` : "unknown",
			road: light.road ? roadName(light.road) || "unnamed road" : "unknown",
			roadDetails: light.road ? roadDetails(light.road) : "",
			osmWayId: light.road?.osmWayId ?? 0,
			osmNodeId: light.osmNodeId,
			totalEvents: light.totalEvents,
			color: prediction.state?.color ?? "unknown",
			confidence: prediction.confidence,
			schedule: s
				? `green ${Math.round(s.greenMs / 1000)} s · orange ${Math.round(s.orangeMs / 1000)} s · red ${Math.round(s.redMs / 1000)} s (cycle ${Math.round(s.cycleMs / 1000)} s)` +
					(s.source === "rhythm" ? ` · statistical, ±${(2 * s.uncertaintyMs / 1000).toFixed(1)} s` : " · latest reports")
				: "unknown",
			lastSync: prediction.lastEvent ? `${eventLabel(prediction.lastEvent.type)} ${relative(prediction.lastEvent.dateMs, now)} by ${shortId(prediction.lastEvent.userId)}` : null,
			partners: this.store.partners(id),
			outages: light.outages.filter((o) => !o.resolved).map((o) => `${OutageKind[o.kind]} ${relative(o.dateMs, now)}`),
			recent: events
				.slice(-8)
				.reverse()
				.map((e) => ({ date: fmtTime(e.dateMs), type: eventLabel(e.type), user: e.userId === this.deps.userId ? "me" : shortId(e.userId) })),
		};
	}

	// ------------------------------------------------------------ couples (synchronized lights)

	startLink(fromId: number | null): void {
		this.ui.link = { active: true, firstId: fromId };
		this.ui.panel = null;
		this.map.setHighlights(fromId !== null ? [fromId] : []);
		this.toast(fromId !== null ? `Tap the light synchronized with #${fromId}` : "Tap the first light");
	}

	cancelLink(): void {
		this.ui.link = { active: false, firstId: null };
		this.map.setHighlights([]);
	}

	private linkPick(id: number): void {
		const first = this.ui.link.firstId;
		if (first === null) {
			this.ui.link.firstId = id;
			this.map.setHighlights([id]);
			this.toast(`Now tap the light synchronized with #${id}`);
			return;
		}
		if (first === id) return;
		const group = { id: -Date.now(), lightIds: [first, id], userId: this.deps.userId, dateMs: clock.now() };
		this.store.addLocalGroup(group);
		void this.outbox.addGroup(group);
		this.toast(`Lights #${first} and #${id} marked as synchronized`, "ok");
		this.cancelLink();
	}

	// ------------------------------------------------------------ intersection phase order

	openPhases(lightId: number): void {
		const light = this.store.lights.get(lightId);
		if (!light) return;
		const intersection = this.store.intersections.get(light.intersectionId);
		const lights = this.store.lightsOfIntersection(light.intersectionId).sort((a, b) => a.approachBearing - b.approachBearing);
		const order = intersection?.phaseOrder?.phases ?? [];
		const phaseOf = (id: number) => {
			const index = order.findIndex((phase) => phase.includes(id));
			return index >= 0 ? index + 1 : 1;
		};
		this.ui.phaseEditor = {
			intersectionId: light.intersectionId,
			lights: lights.map((l) => ({ id: l.id, label: `Light ${l.id}, from ${approachFromLabel(l.approachBearing)}`, phase: phaseOf(l.id) })),
			phaseCount: Math.max(2, order.length),
		};
		this.map.setHighlights(lights.map((l) => l.id));
		this.ui.panel = "phases";
	}

	savePhases(): void {
		const editor = this.ui.phaseEditor;
		if (!editor) return;
		const phases: number[][] = [];
		for (let p = 1; p <= editor.phaseCount; p++) {
			const ids = editor.lights.filter((l) => Number(l.phase) === p).map((l) => l.id);
			if (ids.length) phases.push(ids);
		}
		const order = { intersectionId: editor.intersectionId, phases, userId: this.deps.userId, dateMs: clock.now() };
		const intersection = this.store.intersections.get(editor.intersectionId);
		if (intersection) intersection.phaseOrder = order;
		void this.outbox.addPhases(order);
		this.toast(`Phase order of intersection #${editor.intersectionId} saved (${phases.length} phases)`, "ok");
		this.map.setHighlights([]);
		this.ui.panel = null;
	}

	// ------------------------------------------------------------ admin: create and move lights

	/** Checks the admin key with the server; a verified key is kept on this device. */
	async verifyAdmin(silent = false): Promise<void> {
		const api = this.deps.api;
		const admin = this.ui.admin;
		admin.key = admin.key.trim();
		if (!api || !admin.key) {
			admin.verified = false;
			admin.message = api ? "" : "No server";
			return;
		}
		api.adminKey = admin.key;
		admin.checking = true;
		try {
			await api.adminCheck();
			admin.verified = true;
			admin.message = "";
			localStorage.setItem(ADMIN_KEY_STORAGE, admin.key);
			if (!silent) this.toast("Admin mode on", "ok");
			void this.loadReviews();
		} catch (error) {
			admin.verified = false;
			const status = (error as { status?: number }).status;
			// Offline: the key is kept and checked again at the next start
			admin.message = status === 403 ? "Wrong key" : status === 404 ? "Admin disabled on this server" : `Server unreachable (${(error as Error).message})`;
			if (status === 403 || status === 404) localStorage.removeItem(ADMIN_KEY_STORAGE);
		} finally {
			admin.checking = false;
		}
	}

	forgetAdmin(): void {
		if (this.ui.edit.active) this.cancelEdit();
		this.ui.admin = { key: "", verified: false, checking: false, message: "", reviews: null };
		localStorage.removeItem(ADMIN_KEY_STORAGE);
		if (this.deps.api) this.deps.api.adminKey = "";
	}

	/** The lights to check (their road changed in OpenStreetMap), for the settings panel. */
	async loadReviews(): Promise<void> {
		const api = this.deps.api;
		if (!api || !this.ui.admin.verified) return;
		try {
			const reviews = await api.adminReviews();
			this.ui.admin.reviews = {
				lights: reviews.lights,
				roadCells: reviews.roadCells,
				roads: reviews.roads,
				changes: reviews.changes.slice(0, 20).map((c) => ({
					text: `${new Date(c.dateMs).toLocaleDateString()} · ${c.name || "way " + c.osmWayId} ${c.kind}${c.lightIds.length ? " · lights " + c.lightIds.map((id) => "#" + id).join(", ") : ""}`,
				})),
				error: "",
			};
		} catch (error) {
			this.ui.admin.reviews = { lights: [], changes: [], roadCells: 0, roads: 0, error: (error as Error).message };
		}
	}

	/** Shows a light to check on the map, with its sheet. */
	async showReview(lightId: number, position: LatLon): Promise<void> {
		this.ui.panel = null;
		this.settings.followPosition = false;
		this.map.showPoint(position, 18);
		const api = this.deps.api;
		if (!this.store.lights.get(lightId) && api) {
			try {
				await this.store.merge(await api.queryLights({ circle: { center: position, radiusM: 100 } }), clock.now());
			} catch {
				// offline: the map shows the place, the sheet needs the light
			}
		}
		if (!this.store.lights.get(lightId)) return;
		this.refreshMap();
		this.fillDetail(lightId);
		this.ui.panel = "light";
	}

	/** The light was checked: it leaves the list without moving. */
	async reviewChecked(lightId: number): Promise<void> {
		const api = this.deps.api;
		if (!api) return;
		try {
			await api.adminLightChecked(lightId);
			this.toast(`Light #${lightId} checked`, "ok");
		} catch (error) {
			this.toast(`Not saved: ${(error as Error).message}`, "error");
		}
		await this.loadReviews();
	}

	/** Starts placing a light: a new one at the center of the map (null), or an existing one. */
	async startEdit(lightId: number | null): Promise<void> {
		const api = this.deps.api;
		if (!api || !this.ui.admin.verified) return;
		const light = lightId !== null ? this.store.lights.get(lightId) : undefined;
		if (lightId !== null && !light) return;
		const mapCenter = this.map.getCenter();
		// A new light starts where the map looks (not at my position)
		const start: LatLon = light ?? mapCenter;
		this.cancelEdit();
		this.editStart = start;
		this.editBearing = light && light.approachBearing >= 0 ? light.approachBearing : null;
		this.ui.panel = null;
		this.ui.edit = { active: true, lightId, step: "road", roadName: "", canFlip: false, toCrossingM: null };
		this.settings.followPosition = false;
		this.map.showPoint(start, 17);
		this.map.setEditLight(start, this.editBearing ?? 0);
		// Its old place disappears while it moves
		this.map.hideLight(lightId);
		this.refreshMap();
		// The roads of the speed limits: on the device already when the admin drove there,
		// downloaded once otherwise (the server keeps them, and places the light on them)
		const missing = await this.speedRoads.ensureArea(start, EDIT_ROADS_M, clock.now(), (count) => {
			if (count) this.ui.edit.step = "loading";
		});
		if (!this.ui.edit.active || this.editStart !== start) return;
		const roads = [...this.speedRoads.near(start, EDIT_ROADS_M)];
		if (roads.length === 0) {
			this.toast(missing.length ? "Roads unavailable: the server did not send them, try again" : "No road around here", "error");
			this.cancelEdit();
			return;
		}
		if (missing.length) this.toast("Some roads around are missing: the server did not send them", "error");
		this.editRoads = roads;
		this.editCrossings = crossingKeys(roads);
		this.map.setRoads(roads);
		this.ui.edit.step = "road";
		// A moved light starts on its own road
		const own = light ? (roads.find((road) => road.osmWayId === light.road?.osmWayId) ?? nearestRoad(roads, light, 15)) : null;
		if (own) this.selectRoad(own, light!);
		else this.toast("Tap the road of the light", "info");
	}

	private editPickRoad(p: LatLon): void {
		if (this.ui.edit.step !== "road" && this.ui.edit.step !== "drag") return;
		const road = nearestRoad(this.editRoads, p, Math.max(8, ROAD_TAP_PX * this.map.metersPerPixel()));
		if (!road) {
			this.toast("Tap closer to a road", "error");
			return;
		}
		// Keep the light where it is, projected on the new road (my position at first)
		this.selectRoad(road, this.placement ? placedLight(this.placement).position : this.editStart!);
	}

	private selectRoad(road: Road, from: LatLon): void {
		const bearing = this.placement ? placedLight(this.placement).bearing : this.editBearing;
		const first = this.placement === null;
		this.placement = placeOnRoad(road, from, bearing, crossingsAlong(road, this.editCrossings));
		this.ui.edit.step = "drag";
		this.ui.edit.roadName = road.name;
		this.ui.edit.canFlip = road.oneway === 0;
		this.map.setRoads(this.editRoads, this.editRoads.indexOf(road));
		this.showPlacement();
		// Close enough to place it to the meter
		if (first) this.map.showPoint(placedLight(this.placement).position, EDIT_ZOOM);
	}

	private showPlacement(): void {
		if (!this.placement) return;
		const { position, bearing } = placedLight(this.placement);
		this.showCrossingDistance();
		this.map.setEditLight(position, bearing, (to) => {
			if (!this.placement) return { position: to, bearing: 0 };
			this.placement = slideTo(this.placement, to);
			this.showCrossingDistance();
			return placedLight(this.placement);
		});
	}

	private showCrossingDistance(): void {
		const distance = this.placement ? toNextCrossing(this.placement) : null;
		this.ui.edit.toCrossingM = distance === null ? null : Math.round(distance);
	}

	/** Moves the light `meters` along its road, towards the traffic's next crossing (negative: back). */
	nudgeEdit(meters: number): void {
		if (!this.placement || this.ui.edit.step !== "drag") return;
		this.placement = nudge(this.placement, meters);
		this.showPlacement();
	}

	/** The light faces the traffic of the other direction (two-way road). */
	flipEdit(): void {
		const placement = this.placement;
		if (!placement || !canDrive(placement.road, !placement.forward)) return;
		this.placement = { ...placement, forward: !placement.forward };
		this.showPlacement();
	}

	async saveEdit(): Promise<void> {
		const api = this.deps.api;
		const placement = this.placement;
		if (!api || !placement || this.ui.edit.step !== "drag") return;
		const { position, bearing } = placedLight(placement);
		const lightId = this.ui.edit.lightId;
		this.ui.edit.step = "saving";
		try {
			const id = await api.adminSaveLight({ id: lightId ?? 0, position, approachBearing: bearing, osmWayId: placement.road.osmWayId });
			// The server snapped it and gave it an intersection: reload it
			const result = await api.queryLights({ circle: { center: position, radiusM: 100 } });
			await this.store.merge(result, clock.now());
			this.toast(lightId === null ? `Light #${id} created` : `Light #${id} moved`, "ok");
			this.cancelEdit();
			this.refreshMap();
			if (this.ui.admin.reviews?.lights.some((review) => review.lightId === id)) void this.loadReviews();
		} catch (error) {
			this.toast(`Not saved: ${(error as Error).message}`, "error");
			if (this.ui.edit.active) this.ui.edit.step = "drag";
		}
	}

	/** Deletes a light (admin), after confirmation. */
	async deleteLight(id: number): Promise<void> {
		const api = this.deps.api;
		if (!api || !this.ui.admin.verified) return;
		const sure = window.confirm(`Delete light #${id}?\n\nIt disappears from the map for everyone. Its reports are kept on the server.`);
		if (!sure) return;
		try {
			await api.adminDeleteLight(id);
		} catch (error) {
			this.toast(`Not deleted: ${(error as Error).message}`, "error");
			return;
		}
		if (this.ui.manualTargetId === id) this.ui.manualTargetId = null;
		if (this.currentTarget?.light.id === id) this.currentTarget = null;
		await this.store.remove(id);
		this.ui.panel = null;
		this.updateTargetView();
		this.toast(`Light #${id} deleted`, "ok");
		this.refreshMap();
	}

	cancelEdit(): void {
		this.ui.edit = { active: false, lightId: null, step: "loading", roadName: "", canFlip: false, toCrossingM: null };
		this.editRoads = [];
		this.editCrossings = new Set();
		this.map.hideLight(null);
		this.placement = null;
		this.editStart = null;
		this.map.setRoads(null);
		this.map.setEditLight(null);
		this.refreshMap(); // a light that was being moved shows again
	}

	private refreshMap(): void {
		this.lastMapRefresh = 0;
		this.refresh();
	}

	// ------------------------------------------------------------ navigation (optional GPS route)

	async navigateTo(target: LatLon, label = ""): Promise<void> {
		const from = this.lastFix;
		if (!from) {
			this.toast("Waiting for the GPS position", "error");
			return;
		}
		this.ui.nav.computing = true;
		try {
			const routeOptions = this.routeOptions();
			const route = await this.deps.routing.route([from, target], routeOptions);
			this.routedWith = JSON.stringify(routeOptions);
			this.route = route.points;
			if (this.deps.gps instanceof DotsGpsProvider) this.deps.gps.setNavRoute(route.points);
			this.routeInfo = route;
			this.destination = target;
			this.ui.nav.active = true;
			this.updateGuidance(from);
			// the search bar hides while navigating: drop a search still running
			if (this.searchTimer) clearTimeout(this.searchTimer);
			this.searchAbort?.abort();
			this.ui.search.open = false;
			this.ui.search.loading = false;
			if (label) this.ui.nav.destinationLabel = label;
			else if (!this.ui.nav.destinationLabel) this.ui.nav.destinationLabel = "Selected point";
			this.map.setRoute(route.points);
			this.map.setDestination(target);
			this.fetcher.reset("route:");
			if (label) {
				this.settings.followPosition = false;
				this.map.fitRoute(route.points);
			}
		} finally {
			this.ui.nav.computing = false;
		}
	}

	private routeOptions() {
		return { mode: this.settings.travelMode, contraflow: this.settings.bikeContraflow };
	}

	/** Car or bike: saved in the settings, the current route is computed again. */
	setTravelMode(mode: TravelMode): void {
		if (this.settings.travelMode === mode) return;
		this.settings.travelMode = mode;
		this.saveSettings();
	}

	/** The route of the current destination, computed again with the current settings. */
	private reroute(): void {
		if (this.destination && this.route) void this.navigateTo(this.destination);
	}

	stopNavigation(): void {
		this.route = null;
		if (this.deps.gps instanceof DotsGpsProvider) this.deps.gps.setNavRoute(null);
		this.routeInfo = null;
		this.destination = null;
		this.ui.nav = idleNav();
		this.ui.search.query = "";
		this.map.setRoute(null);
		this.map.setDestination(null);
	}

	private updateNavigation(fix: GpsFix): void {
		if (!this.route || !this.destination) return;
		const projection = this.updateGuidance(fix);
		if (haversine(fix, this.destination) < 25) {
			this.toast("Destination reached", "ok");
			this.stopNavigation();
		} else if (projection.offset > REROUTE_DISTANCE_M && clock.now() - this.lastReroute > 15_000) {
			this.lastReroute = clock.now();
			void this.navigateTo(this.destination);
		}
	}

	/** Next maneuver, time and distance left, from the position projected on the route. */
	private updateGuidance(fix: LatLon): { along: number; offset: number } {
		const route = this.routeInfo!;
		const projection = projectOnPolyline(fix, route.points);
		this.ui.nav.guide = guidance(route, projection.along);
		this.ui.nav.remaining = remaining(route, projection.along, clock.now());
		return projection;
	}

	// ------------------------------------------------------------ destination search

	/** Called on every keystroke: searches after a short pause. */
	searchInput(): void {
		this.ui.search.open = true;
		this.map.setSearchPins([], () => {});
		if (this.searchTimer) clearTimeout(this.searchTimer);
		this.searchTimer = setTimeout(() => void this.runSearch(), 600);
	}

	async runSearch(): Promise<void> {
		const query = this.ui.search.query.trim();
		this.searchAbort?.abort();
		if (query.length < 3) {
			this.ui.search.results = [];
			this.ui.search.error = "";
			this.ui.search.loading = false;
			return;
		}
		const abort = (this.searchAbort = new AbortController());
		this.searchStale = false;
		this.ui.search.loading = true;
		this.ui.search.error = "";
		try {
			// around the camera: where the user is looking, not necessarily where they are
			const near = this.map.getCenter();
			const places = await this.geocoder.search(query, near, abort.signal);
			if (abort.signal.aborted) return;
			this.places = places;
			this.ui.search.results = places.map((p) => ({
				label: p.label,
				detail: p.detail,
				lat: p.lat,
				lon: p.lon,
				distance: p.distance === null ? "" : p.distance < 1000 ? `${Math.round(p.distance / 10) * 10} m` : `${(p.distance / 1000).toFixed(1)} km`,
			}));
			if (places.length === 0) this.ui.search.error = "No result";
		} catch (error) {
			if (abort.signal.aborted) return;
			this.places = [];
			this.ui.search.results = [];
			this.ui.search.error = `Search unavailable (${(error as Error).message})`;
		} finally {
			if (!abort.signal.aborted) this.ui.search.loading = false;
		}
	}

	/**
	 * Enter key: searches now if needed (no result yet, or the camera moved since: the new view),
	 * then shows the places found as pins on the map.
	 */
	async searchSubmit(): Promise<void> {
		if (this.searchTimer) clearTimeout(this.searchTimer);
		if (this.places.length === 0 || this.ui.search.loading || this.searchStale) await this.runSearch();
		if (this.ui.nav.active) return;
		if (this.places.length === 0) {
			// nothing in the new view: the old pins would mislead (the list says why)
			this.map.setSearchPins([], () => {});
			this.ui.search.open = true;
			return;
		}
		this.ui.search.open = false;
		this.settings.followPosition = false;
		this.map.setSearchPins(this.places, (i) => this.chooseResult(i));
	}

	chooseResult(index: number): void {
		const place = this.places[index];
		if (!place) return;
		this.map.setSearchPins([], () => {});
		this.ui.search.open = false;
		this.ui.search.query = place.label;
		void this.navigateTo(place, place.label);
	}

	chooseOnMap(): void {
		this.ui.search.open = false;
		this.ui.nav.picking = true;
	}

	clearSearch(): void {
		this.searchAbort?.abort();
		this.places = [];
		this.map.setSearchPins([], () => {});
		this.ui.search = { query: "", open: false, loading: false, error: "", results: [] };
		if (this.ui.nav.active) this.stopNavigation();
	}

	// ------------------------------------------------------------ trips

	toggleRecording(): void {
		if (this.trips.recording) {
			void this.trips.stop().then((trip) => {
				this.ui.recording = false;
				this.toast(trip ? `Trip saved (${(trip.distanceM / 1000).toFixed(1)} km)` : "Trip too short, not saved", trip ? "ok" : "info");
			});
		} else {
			this.trips.start(clock.now());
			if (this.lastFix) this.trips.add(this.lastFix);
			this.ui.recording = true;
			this.ui.recordDistanceKm = 0;
		}
	}

	async loadTrips(): Promise<void> {
		if (!this.deps.db) return;
		const trips = await listTrips(this.deps.db);
		this.ui.trips = trips.map((t) => {
			const durationS = (t.endMs - t.startMs) / 1000;
			return {
				id: t.id,
				date: fmtDate(t.startMs),
				distanceKm: (t.distanceM / 1000).toFixed(2),
				duration: `${Math.floor(durationS / 60)} min ${Math.round(durationS % 60)} s`,
				maxKmh: Math.round(t.maxSpeed * 3.6),
				avgKmh: durationS > 0 ? Math.round((t.distanceM / durationS) * 3.6) : 0,
			};
		});
	}

	async showTrip(id: string): Promise<void> {
		const trip = await this.deps.db?.get("trips", id);
		if (!trip) return;
		this.settings.followPosition = false;
		this.map.showTrip(trip.points);
		this.ui.panel = null;
	}

	async deleteTrip(id: string): Promise<void> {
		await this.deps.db?.delete("trips", id);
		await this.loadTrips();
	}

	// ------------------------------------------------------------ history (my synchronizations)

	async loadHistory(): Promise<void> {
		const db = this.deps.db;
		if (db) {
			const events = (await db.getAllFromIndex("myEvents", "byDate")).reverse().slice(0, 300);
			this.ui.history = events.map((e) => ({ date: fmtDate(e.dateMs), type: eventLabel(e.type), lightId: e.lightId, synced: e.synced }));
		}
		const api = this.deps.api;
		if (!api) return;
		this.ui.serverHistory = { total: 0, loading: true, error: "" };
		try {
			const result = await api.userEvents(this.deps.userId, 1);
			this.ui.serverHistory = { total: result.total, loading: false, error: "" };
		} catch (error) {
			this.ui.serverHistory = { total: 0, loading: false, error: (error as Error).message };
		}
	}

	// ------------------------------------------------------------ settings and storage

	saveSettings(): void {
		const previousCache = this.store.cacheEnabled;
		const clean = saveSettings(this.ui.settings);
		Object.assign(this.ui.settings, clean);
		this.store.cacheEnabled = clean.cacheServerData;
		this.speedRoads.cacheEnabled = clean.cacheServerData;
		// The camera follows the new settings at once, not at the next GPS fix
		if (clean.followPosition && !this.map.isFollowing() && this.lastFix) this.map.center(this.lastFix);
		this.map.setFollow({ position: clean.followPosition, headingUp: clean.headingUp, speedZoom: clean.speedZoom });
		this.fetcher.reset();
		this.viewFetcher.reset();
		if (previousCache && !clean.cacheServerData) this.toast("Server data will no longer be kept on this device");
		if (this.routedWith !== JSON.stringify(this.routeOptions())) this.reroute();
	}

	/** Deletes the light data of this device (events included), then reloads it from the server. */
	async clearCache(): Promise<void> {
		await this.store.clear();
		await this.speedRoads.clear();
		this.limitTracker.reset();
		this.showLimit(null);
		this.map.clearLights();
		this.currentTarget = null;
		this.passDetector.reset();
		this.fetcher.reset();
		this.viewFetcher.reset();
		this.updateTargetView();
		this.toast("Light data deleted from this device", "ok");
		void this.refreshStorage();
		// Reload what is on screen, and around the position at the next fix
		this.map.emitView();
	}

	/** Deletes every piece of data stored on this device, after confirmation, then restarts the app. */
	async deleteAllData(): Promise<void> {
		const sure = window.confirm(
			"Delete all data on this device?\n\nSettings, trips, history, downloaded map, light data and reports not yet sent will be lost. This device will get a new user id. This cannot be undone.",
		);
		if (!sure) return;
		try {
			await deleteAllDeviceData(this.deps.db);
		} catch (error) {
			console.error("[storage] cannot delete the device data", error);
			this.toast("Could not delete all data");
			return;
		}
		window.location.reload();
	}

	async refreshTileCount(): Promise<void> {
		if (this.deps.db) this.ui.tiles.count = await countTiles(this.deps.db);
	}

	async refreshStorage(): Promise<void> {
		const estimate = await storageEstimate();
		this.ui.storage = estimate ? `${(estimate.usage / 1e6).toFixed(1)} MB used of ${(estimate.quota / 1e6).toFixed(0)} MB` : "unknown";
	}

	async downloadMap(): Promise<void> {
		const db = this.deps.db;
		const center = this.lastFix ?? this.map.getCenter();
		if (!db) return;
		const s = this.settings;
		const tiles = tilesAround(center, s.tileRadiusKm, s.tileMinZoom, s.tileMaxZoom);
		if (tiles.length > options.MAX_TILE_DOWNLOAD) {
			this.toast(`${tiles.length} tiles needed, the limit is ${options.MAX_TILE_DOWNLOAD}: reduce the radius or the zoom`, "error");
			return;
		}
		this.tileAbort = new AbortController();
		this.ui.tiles = { ...this.ui.tiles, downloading: true, done: 0, total: tiles.length, failed: 0 };
		const result = await downloadTiles(db, this.map.loadedStyle(), tiles, (p) => Object.assign(this.ui.tiles, p), this.tileAbort.signal);
		this.ui.tiles.downloading = false;
		this.tileAbort = null;
		await this.refreshTileCount();
		void this.refreshStorage();
		this.toast(`Map downloaded: ${result.done - result.failed}/${result.total} tiles`, result.failed ? "error" : "ok");
	}

	cancelDownload(): void {
		this.tileAbort?.abort();
	}

	async clearMap(): Promise<void> {
		if (this.deps.db) await clearTiles(this.deps.db);
		await this.refreshTileCount();
		this.toast("Downloaded map deleted", "ok");
	}

	northUp(): void {
		this.map.northUp();
	}

	recenter(): void {
		this.settings.followPosition = true;
		this.searchStale = true;
		this.map.showTrip(null);
		if (this.lastFix) this.map.center(this.lastFix);
	}

	// ------------------------------------------------------------ misc

	setMode(mode: Mode): void {
		this.ui.mode = mode;
		if (mode === "circulation") this.ui.manualTargetId = null;
		setTimeout(() => this.map.invalidate(), 50);
	}

	openPanel(panel: PanelName | null): void {
		this.ui.panel = panel;
		if (panel === "trips") void this.loadTrips();
		if (panel === "history") void this.loadHistory();
		if (panel === "settings") {
			void this.refreshTileCount();
			void this.refreshStorage();
		}
		if (panel === null) this.map.setHighlights([]);
	}

	openDots(): void {
		const gps = this.deps.gps;
		if (gps instanceof DotsGpsProvider) this.ui.dotsBlocked = !gps.openPage();
	}

	toast(text: string, kind: "info" | "ok" | "error" = "info"): void {
		const id = ++this.toastId;
		this.ui.toasts.push({ id, text, kind });
		if (this.ui.toasts.length > 4) this.ui.toasts.shift();
		setTimeout(() => {
			const index = this.ui.toasts.findIndex((t) => t.id === id);
			if (index >= 0) this.ui.toasts.splice(index, 1);
		}, 3500);
	}
}

/** The methods called from index.html. */
export function createActions(c: Controller) {
	return {
		setMode: (mode: Mode) => c.setMode(mode),
		open: (panel: PanelName | null) => c.openPanel(panel),
		report: (type: EventType) => c.report(type),
		reportOutage: (lightId: number, kind: number) => c.reportOutage(lightId, kind as OutageKind),
		selectTarget: (id: number | null) => c.selectTarget(id),
		startLink: (id: number | null) => c.startLink(id),
		cancelLink: () => c.cancelLink(),
		openPhases: (id: number) => c.openPhases(id),
		addPhase: () => c.ui.phaseEditor && c.ui.phaseEditor.phaseCount++,
		savePhases: () => c.savePhases(),
		searchInput: () => c.searchInput(),
		searchSubmit: () => c.searchSubmit(),
		chooseResult: (index: number) => c.chooseResult(index),
		chooseOnMap: () => c.chooseOnMap(),
		clearSearch: () => c.clearSearch(),
		cancelPicking: () => (c.ui.nav.picking = false),
		stopNavigation: () => c.stopNavigation(),
		setTravelMode: (mode: TravelMode) => c.setTravelMode(mode),
		toggleRecording: () => c.toggleRecording(),
		showTrip: (id: string) => c.showTrip(id),
		deleteTrip: (id: string) => c.deleteTrip(id),
		saveSettings: () => c.saveSettings(),
		clearCache: () => c.clearCache(),
		deleteAllData: () => c.deleteAllData(),
		downloadMap: () => c.downloadMap(),
		cancelDownload: () => c.cancelDownload(),
		clearMap: () => c.clearMap(),
		recenter: () => c.recenter(),
		northUp: () => c.northUp(),
		openDots: () => c.openDots(),
		verifyAdmin: () => c.verifyAdmin(),
		forgetAdmin: () => c.forgetAdmin(),
		createLight: () => c.startEdit(null),
		moveLight: (id: number) => c.startEdit(id),
		deleteLight: (id: number) => c.deleteLight(id),
		flipEdit: () => c.flipEdit(),
		nudgeEdit: (meters: number) => c.nudgeEdit(meters),
		showReview: (id: number, lat: number, lon: number) => c.showReview(id, { lat, lon }),
		reviewChecked: (id: number) => c.reviewChecked(id),
		loadReviews: () => c.loadReviews(),
		saveEdit: () => c.saveEdit(),
		cancelEdit: () => c.cancelEdit(),
		copyUserId: () => navigator.clipboard?.writeText(c.ui.userId).then(() => c.toast("User id copied", "ok")),
		EventType,
	};
}
