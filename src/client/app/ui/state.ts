// Reactive UI state (wrapped by Alpine.reactive in startApp). Only plain data
// here: Leaflet objects and providers stay in the controller.

import type { Guidance, Remaining } from "@/client/app/model/guidance";
import type { Confidence, LightColor } from "@/client/app/model/prediction";
import type { Settings } from "@/client/app/storage/settings";

export type Mode = "circulation" | "training";
export type PanelName = "menu" | "settings" | "history" | "trips" | "light" | "phases" | "about";

export interface TargetView {
	id: number;
	distance: number;
	color: LightColor;
	remainingS: number | null;
	nextColor: LightColor;
	confidence: Confidence;
	cycleS: number | null;
	/** formatted speed ranges reaching a green light, best first */
	ranges: string[];
	/** whether the current speed is inside the first range */
	speedOk: boolean | null;
	hint: string;
	approach: string;
	/** name of the road the light stands on, "" when unknown */
	road: string;
	lastSync: string | null;
	totalEvents: number;
	manual: boolean;
}

export interface LightDetail {
	id: number;
	intersectionId: number;
	approach: string;
	/** road the light stands on: name, details, OSM way (0: unknown) */
	road: string;
	roadDetails: string;
	osmWayId: number;
	osmNodeId: number;
	totalEvents: number;
	color: LightColor;
	confidence: Confidence;
	schedule: string;
	lastSync: string | null;
	partners: number[];
	outages: string[];
	recent: Array<{ date: string; type: string; user: string }>;
}

/** Admin mode: unlocked by the server's ADMIN_KEY (Settings) */
export interface AdminState {
	key: string;
	verified: boolean;
	checking: boolean;
	message: string;
	/** the lights to check (their road changed in OpenStreetMap); null: not loaded */
	reviews: {
		lights: Array<{ lightId: number; position: { lat: number; lon: number }; reason: string }>;
		changes: Array<{ text: string }>;
		roadCells: number;
		roads: number;
		error: string;
	} | null;
}

/** A light being created or moved by an admin */
export interface LightEditState {
	active: boolean;
	/** null: a new light */
	lightId: number | null;
	/** loading the roads, choosing one, sliding the light along it, sending it */
	step: "loading" | "road" | "drag" | "saving";
	roadName: string;
	/** the chosen road is two-way: the facing traffic may be flipped */
	canFlip: boolean;
	/** meters from the light to the next crossing of the facing traffic, null: none */
	toCrossingM: number | null;
}

/** GPS navigation: the next maneuver and what is left of the trip */
export interface NavState {
	active: boolean;
	picking: boolean;
	computing: boolean;
	destinationLabel: string;
	/** null until the position is on the route */
	guide: Guidance | null;
	remaining: Remaining | null;
}

export function idleNav(): NavState {
	return { active: false, picking: false, computing: false, destinationLabel: "", guide: null, remaining: null };
}

/** The speed limit sign next to the speed (a new key replays its entrance animation) */
export interface LimitSign {
	key: number;
	kmh: number;
	leaving: boolean;
}

export interface Toast {
	id: number;
	text: string;
	kind: "info" | "ok" | "error";
}

export interface UiState {
	ready: boolean;
	mode: Mode;
	panel: PanelName | null;
	speedKmh: number;
	/** speed limit signs next to the speed: the shown one, and the one fading out after a change */
	limitSigns: LimitSign[];
	/** km/h above the speed limit, 0 when within it (or no limit) */
	overspeedKmh: number;
	gpsStatus: string;
	gpsMessage: string;
	accuracy: number;
	online: boolean;
	pending: number;
	lightsLoaded: number;
	target: TargetView | null;
	manualTargetId: number | null;
	nav: NavState;
	search: {
		query: string;
		open: boolean;
		loading: boolean;
		error: string;
		results: Array<{ label: string; detail: string; lat: number; lon: number; distance: string }>;
	};
	/** map bearing (degrees, rounded): the compass button shows when it is not 0 */
	mapBearing: number;
	recording: boolean;
	recordDistanceKm: number;
	settings: Settings;
	history: Array<{ date: string; type: string; lightId: number; synced: boolean }>;
	serverHistory: { total: number; loading: boolean; error: string } | null;
	trips: Array<{ id: string; date: string; distanceKm: string; duration: string; maxKmh: number; avgKmh: number }>;
	detail: LightDetail | null;
	link: { active: boolean; firstId: number | null };
	phaseEditor: { intersectionId: number; lights: Array<{ id: number; label: string; phase: number }>; phaseCount: number } | null;
	tiles: { count: number; downloading: boolean; done: number; total: number; failed: number };
	storage: string;
	admin: AdminState;
	edit: LightEditState;
	toasts: Toast[];
	dotsBlocked: boolean;
	userId: string;
	userIdShort: string;
	debug: boolean;
	timeSpeed: number;
	gpsProviderName: string;
	clockText: string;
}

export function createUiState(settings: Settings, userId: string, userIdShort: string, debug: boolean, timeSpeed: number, gpsProviderName: string): UiState {
	return {
		ready: false,
		mode: "circulation",
		panel: null,
		speedKmh: 0,
		limitSigns: [],
		overspeedKmh: 0,
		gpsStatus: "idle",
		gpsMessage: "",
		accuracy: 0,
		online: false,
		pending: 0,
		lightsLoaded: 0,
		target: null,
		manualTargetId: null,
		nav: idleNav(),
		search: { query: "", open: false, loading: false, error: "", results: [] },
		mapBearing: 0,
		recording: false,
		recordDistanceKm: 0,
		settings,
		history: [],
		serverHistory: null,
		trips: [],
		detail: null,
		link: { active: false, firstId: null },
		phaseEditor: null,
		tiles: { count: 0, downloading: false, done: 0, total: 0, failed: 0 },
		storage: "",
		admin: { key: "", verified: false, checking: false, message: "", reviews: null },
		edit: { active: false, lightId: null, step: "loading", roadName: "", canFlip: false, toCrossingM: null },
		toasts: [],
		dotsBlocked: false,
		userId,
		userIdShort,
		debug,
		timeSpeed,
		gpsProviderName,
		clockText: "",
	};
}
