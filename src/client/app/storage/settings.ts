// User settings (menu "Settings"), stored in localStorage and bounded by the .env maxima.

import { options } from "@/client/app/options";
import { TRAVEL_MODES, type TravelMode } from "@/client/app/providers/RoutingProvider";

/** When the camera frames the position and the next light: never, while a route is followed, always */
export type FrameNextLight = "never" | "route" | "always";
export const FRAME_NEXT_LIGHT: FrameNextLight[] = ["never", "route", "always"];

export interface Settings {
	/** meters: lights requested around an intersection that comes in sight */
	intersectionRadius: number;
	/** meters: lights requested along the followed route */
	routeLookahead: number;
	/** meters: lights requested straight ahead when no route is followed */
	axisLookahead: number;
	/** keep a copy of the server synchronization data for offline use */
	cacheServerData: boolean;
	/** send AG automatically when passing a light (disable if you may run red lights) */
	autoGreenOnPass: boolean;
	/** speed advice bounds */
	minSpeedKmh: number;
	maxSpeedKmh: number;
	/** map follows the position */
	followPosition: boolean;
	/** while following: the map turns to the direction of travel */
	headingUp: boolean;
	/** while following: the map zooms out when going fast */
	speedZoom: boolean;
	/** while following: the camera sits between the position and the next light, zoomed to fit both */
	frameNextLight: FrameNextLight;
	/** itineraries: by car or by bike */
	travelMode: TravelMode;
	/** bike itineraries may ride against one-way streets */
	bikeContraflow: boolean;
	/** offline map download area */
	tileRadiusKm: number;
	tileMinZoom: number;
	tileMaxZoom: number;
}

export const SETTINGS_KEY = "openLights_settings";

export function defaultSettings(): Settings {
	return {
		intersectionRadius: options.DEFAULT_INTERSECTION_RADIUS,
		routeLookahead: options.DEFAULT_ROUTE_LOOKAHEAD,
		axisLookahead: options.DEFAULT_AXIS_LOOKAHEAD,
		cacheServerData: true,
		autoGreenOnPass: true,
		minSpeedKmh: 10,
		maxSpeedKmh: 50,
		followPosition: true,
		headingUp: true,
		speedZoom: true,
		frameNextLight: "route",
		travelMode: "car",
		bikeContraflow: true,
		tileRadiusKm: 5,
		tileMinZoom: 10,
		tileMaxZoom: 14,
	};
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));

/** Forces the settings into their allowed ranges. */
export function sanitize(settings: Settings): Settings {
	const s = { ...defaultSettings(), ...settings };
	s.intersectionRadius = clamp(Number(s.intersectionRadius), 20, options.MAX_INTERSECTION_RADIUS);
	s.routeLookahead = clamp(Number(s.routeLookahead), 100, options.MAX_ROUTE_LOOKAHEAD);
	s.axisLookahead = clamp(Number(s.axisLookahead), 100, options.MAX_AXIS_LOOKAHEAD);
	s.minSpeedKmh = clamp(Number(s.minSpeedKmh), 1, 60);
	s.maxSpeedKmh = clamp(Number(s.maxSpeedKmh), s.minSpeedKmh + 1, 130);
	s.tileRadiusKm = clamp(Number(s.tileRadiusKm), 0.2, 20);
	// Vector tiles stop at zoom 14 (VECTOR_MAX_ZOOM): the map draws the deeper zooms from them
	s.tileMinZoom = clamp(Math.round(Number(s.tileMinZoom)), 3, 14);
	s.tileMaxZoom = clamp(Math.round(Number(s.tileMaxZoom)), s.tileMinZoom, 14);
	s.cacheServerData = !!s.cacheServerData;
	s.autoGreenOnPass = !!s.autoGreenOnPass;
	s.followPosition = !!s.followPosition;
	s.headingUp = !!s.headingUp;
	s.speedZoom = !!s.speedZoom;
	s.bikeContraflow = !!s.bikeContraflow;
	if (!TRAVEL_MODES.includes(s.travelMode)) s.travelMode = "car";
	if (!FRAME_NEXT_LIGHT.includes(s.frameNextLight)) s.frameNextLight = "route";
	return s;
}

export function loadSettings(storage: Storage = localStorage): Settings {
	try {
		const raw = storage.getItem(SETTINGS_KEY);
		return sanitize(raw ? { ...defaultSettings(), ...JSON.parse(raw) } : defaultSettings());
	} catch {
		return defaultSettings();
	}
}

export function saveSettings(settings: Settings, storage: Storage = localStorage): Settings {
	const clean = sanitize(settings);
	storage.setItem(SETTINGS_KEY, JSON.stringify(clean));
	return clean;
}
