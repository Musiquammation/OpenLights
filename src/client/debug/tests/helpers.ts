// Test helpers.
import { EventType, type Light, type LightEvent } from "@/client/app/model/types";

export const USER = "ab".repeat(32);

export function makeLight(id: number, lat: number, lon: number, approachBearing = -1, intersectionId = 1): Light {
	return { id, osmNodeId: id * 10, lat, lon, approachBearing, intersectionId, events: [], totalEvents: 0, outages: [], fetchedAt: 0 };
}

/** Regular cycle: green `g` s, orange `o` s, red `r` s, starting green at t0 (ms), `cycles` times. */
export function cycleEvents(lightId: number, t0: number, g: number, o: number, r: number, cycles: number): LightEvent[] {
	const events: LightEvent[] = [];
	const cycle = (g + o + r) * 1000;
	for (let i = 0; i < cycles; i++) {
		const start = t0 + i * cycle;
		events.push({ lightId, dateMs: start, type: EventType.SG, userId: USER });
		if (o > 0) events.push({ lightId, dateMs: start + g * 1000, type: EventType.SO, userId: USER });
		events.push({ lightId, dateMs: start + (g + o) * 1000, type: EventType.SR, userId: USER });
	}
	return events;
}
