// In-memory light data, fed by server answers, the on-device cache and the
// user's own events. Computes predictions (with synchronized partners).

import type { LightsResult } from "@/client/app/net/api";
import { predict, type Prediction } from "@/client/app/model/prediction";
import type { Intersection, Light, LightEvent, LightRhythm, SyncGroup } from "@/client/app/model/types";
import { clearSyncCache, type Database } from "@/client/app/storage/db";

/** Maximum number of events kept in memory per light. */
const MAX_EVENTS = 300;

export class LightStore {
	readonly lights = new Map<number, Light>();
	readonly intersections = new Map<number, Intersection>();
	readonly groups = new Map<number, SyncGroup>();
	private partnersCache: Map<number, Set<number>> | null = null;
	private listeners = new Set<() => void>();

	constructor(private db: Database | null = null, public cacheEnabled = true) {}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		this.partnersCache = null;
		for (const listener of this.listeners) listener();
	}

	/** Forgets every light, intersection and group (memory and on-device copy): the next answers start afresh. */
	async clear(): Promise<void> {
		this.lights.clear();
		this.intersections.clear();
		this.groups.clear();
		this.changed();
		if (this.db) await clearSyncCache(this.db);
	}

	/** Loads the on-device copy of the server data. */
	async loadCache(): Promise<number> {
		if (!this.db) return 0;
		const [lights, intersections, groups] = await Promise.all([this.db.getAll("lights"), this.db.getAll("intersections"), this.db.getAll("groups")]);
		for (const light of lights) this.lights.set(light.id, light);
		for (const intersection of intersections) this.intersections.set(intersection.id, intersection);
		for (const group of groups) this.groups.set(group.id, group);
		this.changed();
		return lights.length;
	}

	/** Merges a server answer; keeps the local events not yet known by the server. */
	async merge(result: LightsResult, now: number): Promise<void> {
		for (const incoming of result.lights) {
			const existing = this.lights.get(incoming.id);
			const events = mergeEvents(incoming.events, existing?.events ?? []);
			this.lights.set(incoming.id, { ...incoming, events, fetchedAt: now });
		}
		for (const intersection of result.intersections) this.intersections.set(intersection.id, intersection);
		for (const group of result.groups) this.groups.set(group.id, group);
		this.changed();
		if (this.db && this.cacheEnabled) {
			const tx = this.db.transaction(["lights", "intersections", "groups"], "readwrite");
			for (const light of result.lights) tx.objectStore("lights").put(this.lights.get(light.id)!);
			for (const intersection of result.intersections) tx.objectStore("intersections").put(intersection);
			for (const group of result.groups) tx.objectStore("groups").put(group);
			await tx.done;
		}
	}

	/** Forgets a light (deleted by an admin), in memory and on the device. */
	async remove(lightId: number): Promise<void> {
		if (!this.lights.delete(lightId)) return;
		this.changed();
		if (this.db) await this.db.delete("lights", lightId);
	}

	/** Adds an event created on this device (visible immediately in predictions). */
	addLocalEvent(event: LightEvent): void {
		const light = this.lights.get(event.lightId);
		if (!light) return;
		light.events = mergeEvents([event], light.events);
		light.totalEvents += 1;
		this.changed();
		if (this.db && this.cacheEnabled) void this.db.put("lights", light);
	}

	addLocalGroup(group: SyncGroup): void {
		this.groups.set(group.id, group);
		this.changed();
	}

	/** Lights exactly synchronized with `lightId` (transitively), itself excluded. */
	partners(lightId: number): number[] {
		if (!this.partnersCache) this.partnersCache = buildPartners([...this.groups.values()]);
		return [...(this.partnersCache.get(lightId) ?? [])].filter((id) => id !== lightId);
	}

	/** Events of a light and of its synchronized partners. */
	eventsFor(lightId: number): LightEvent[] {
		const own = this.lights.get(lightId)?.events ?? [];
		const others = this.partners(lightId).flatMap((id) => this.lights.get(id)?.events ?? []);
		return others.length ? mergeEvents(own, others) : own;
	}

	/** Rhythm shared by a light and its synchronized partners: the server estimates one for
	 * the whole group, take the most recent copy so they all switch at exactly the same dates. */
	rhythmFor(lightId: number): LightRhythm | null {
		let best: LightRhythm | null = null;
		for (const id of [lightId, ...this.partners(lightId)]) {
			const rhythm = this.lights.get(id)?.rhythm ?? null;
			if (rhythm && (!best || rhythm.computedMs > best.computedMs)) best = rhythm;
		}
		return best;
	}

	predict(lightId: number, now: number): Prediction {
		const light = this.lights.get(lightId);
		const outage = !!light?.outages.some((o) => !o.resolved);
		return predict(this.eventsFor(lightId), now, outage, this.rhythmFor(lightId));
	}

	lightsOfIntersection(intersectionId: number): Light[] {
		return [...this.lights.values()].filter((l) => l.intersectionId === intersectionId);
	}
}

const eventKey = (e: LightEvent) => `${e.lightId}|${e.dateMs}|${e.type}|${e.userId}`;

export function mergeEvents(a: LightEvent[], b: LightEvent[]): LightEvent[] {
	const map = new Map<string, LightEvent>();
	for (const e of [...b, ...a]) map.set(eventKey(e), e);
	return [...map.values()].sort((x, y) => x.dateMs - y.dateMs).slice(-MAX_EVENTS);
}

/** Union-find over the synchronization groups. */
export function buildPartners(groups: SyncGroup[]): Map<number, Set<number>> {
	const parent = new Map<number, number>();
	const find = (x: number): number => {
		if (!parent.has(x)) parent.set(x, x);
		let root = x;
		while (parent.get(root) !== root) root = parent.get(root)!;
		parent.set(x, root);
		return root;
	};
	for (const group of groups) {
		for (const id of group.lightIds.slice(1)) parent.set(find(id), find(group.lightIds[0]));
	}
	const sets = new Map<number, Set<number>>();
	for (const id of parent.keys()) {
		const root = find(id);
		if (!sets.has(root)) sets.set(root, new Set());
		sets.get(root)!.add(id);
	}
	const result = new Map<number, Set<number>>();
	for (const set of sets.values()) for (const id of set) result.set(id, set);
	return result;
}
