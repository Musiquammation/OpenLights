// Client-side data model (mirrors protocols/openlights.proto, camelCase).

import type { LatLon } from "@/client/app/geo";

export enum EventType {
	SR = 0, // switched to red
	SG = 1, // switched to green
	AR = 2, // at red (never sent)
	AG = 3, // at green (sent when passing a light)
	SO = 4, // switched to orange
}

export enum OutageKind {
	OFF = 0,
	BLINKING = 1,
	STUCK = 2,
	OTHER = 3,
}

export interface LightEvent {
	lightId: number;
	dateMs: number;
	type: EventType;
	userId: string;
}

export interface Outage {
	lightId: number;
	kind: OutageKind;
	userId: string;
	dateMs: number;
	resolved: boolean;
}

/** The road (OpenStreetMap way) a light stands on */
export interface LightRoad {
	osmWayId: number;
	/** "" when the way has none */
	name: string;
	/** road number ("D 6"), "" when none */
	ref: string;
	/** OSM class: primary, residential... */
	highway: string;
	/** speed limit, 0 when unknown */
	maxspeedKmh: number;
	oneway: boolean;
	/** 0 when unknown */
	lanes: number;
}

/** "Rue Jean Jaurès (D 6)", the ref alone, or "" */
export function roadName(road: LightRoad | null | undefined): string {
	if (!road) return "";
	if (road.name && road.ref) return `${road.name} (${road.ref})`;
	return road.name || road.ref;
}

/** "primary · 50 km/h · one way · 2 lanes" */
export function roadDetails(road: LightRoad): string {
	return [road.highway.replace(/_/g, " "), road.maxspeedKmh ? `${road.maxspeedKmh} km/h` : "", road.oneway ? "one way" : "two way", road.lanes ? `${road.lanes} lane${road.lanes > 1 ? "s" : ""}` : ""]
		.filter(Boolean)
		.join(" · ");
}

export interface Light {
	id: number;
	osmNodeId: number;
	lat: number;
	lon: number;
	/** bearing of the traffic facing this light, < 0 when unknown */
	approachBearing: number;
	/** the road the facing traffic comes along, from the light upstream (absent/empty: unknown) */
	approachPath?: LatLon[];
	/** the road the light stands on (absent/null: unknown) */
	road?: LightRoad | null;
	intersectionId: number;
	events: LightEvent[];
	totalEvents: number;
	outages: Outage[];
	/** statistical estimate computed by the server (null: too few events) */
	rhythm?: LightRhythm | null;
	/** app time of the last server answer containing this light */
	fetchedAt: number;
}

/** One light plan, from `startHour` until the next timeslot's start hour (local hours). */
export interface RhythmTimeslot {
	startHour: number;
	/** false: not enough data for this plan */
	estimated: boolean;
	/** local hour the anchor counts from */
	anchorOriginHour: number;
	cycleMs: number;
	/** everything that is not green (orange included) */
	redMs: number;
	redStdMs: number;
	/** a red starts at anchorOriginHour + anchorMs + n * cycleMs (local time) */
	anchorMs: number;
	anchorStdMs: number;
	anchors: number;
}

/** Rhythm of a light estimated by the server (skills/light-rhythm). */
export interface LightRhythm {
	timeslots: RhythmTimeslot[];
	/** IANA time zone of the start hours */
	timeZone: string;
	/** first part of the red; 0 when unknown */
	orangeMs: number;
	/** the most recent desynchronization happened between these dates (0: none) */
	desyncStartMs: number;
	desyncEndMs: number;
	computedMs: number;
	eventCount: number;
}

export interface PhaseOrder {
	intersectionId: number;
	phases: number[][];
	userId: string;
	dateMs: number;
}

export interface Intersection {
	id: number;
	lat: number;
	lon: number;
	phaseOrder: PhaseOrder | null;
}

export interface SyncGroup {
	id: number;
	lightIds: number[];
	userId: string;
	dateMs: number;
}

export const SWITCH_EVENTS = new Set([EventType.SR, EventType.SO, EventType.SG]);

export function eventLabel(type: EventType): string {
	return EventType[type] ?? String(type);
}

/** Where the traffic facing a light comes from (the opposite of its approach bearing). */
export function approachFromLabel(approachBearing: number): string {
	return approachBearing < 0 ? "?" : bearingLabel((approachBearing + 180) % 360);
}

export function bearingLabel(bearingDeg: number): string {
	if (bearingDeg < 0) return "?";
	const names = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
	return names[Math.round(bearingDeg / 45) % 8];
}
