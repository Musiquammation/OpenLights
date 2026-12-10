// Client-side data model (mirrors protocols/openlights.proto, camelCase).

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

export interface Light {
	id: number;
	osmNodeId: number;
	lat: number;
	lon: number;
	/** bearing of the traffic facing this light, < 0 when unknown */
	approachBearing: number;
	intersectionId: number;
	events: LightEvent[];
	totalEvents: number;
	outages: Outage[];
	/** app time of the last server answer containing this light */
	fetchedAt: number;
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
