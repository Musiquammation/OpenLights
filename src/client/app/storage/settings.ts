// User settings (menu "Settings"), stored in localStorage and bounded by the .env maxima.

import { options } from "@/client/app/options";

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
		tileRadiusKm: 1.5,
		tileMinZoom: 13,
		tileMaxZoom: 16,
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
	s.tileMinZoom = clamp(Math.round(Number(s.tileMinZoom)), 3, 18);
	s.tileMaxZoom = clamp(Math.round(Number(s.tileMaxZoom)), s.tileMinZoom, 18);
	s.cacheServerData = !!s.cacheServerData;
	s.autoGreenOnPass = !!s.autoGreenOnPass;
	s.followPosition = !!s.followPosition;
	s.headingUp = !!s.headingUp;
	s.speedZoom = !!s.speedZoom;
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
