// Actions waiting to be sent to the server. Survives restarts (IndexedDB),
// flushed whenever the server is reachable.

import { ApiError, type Api } from "@/client/app/net/api";
import type { LightEvent, Outage, PhaseOrder, SyncGroup } from "@/client/app/model/types";
import type { Database, OutboxItem } from "@/client/app/storage/db";

export class Outbox {
	private flushing: Promise<number> | null = null;
	private listeners = new Set<(pending: number) => void>();
	private memory: OutboxItem[] = [];
	private nextMemoryId = 1;

	constructor(private readonly api: Api | null, private readonly db: Database | null, private readonly now: () => number) {}

	onChange(listener: (pending: number) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private async notify(): Promise<void> {
		const count = await this.count();
		for (const listener of this.listeners) listener(count);
	}

	async count(): Promise<number> {
		return this.db ? this.db.count("outbox") : this.memory.length;
	}

	private async all(): Promise<OutboxItem[]> {
		return this.db ? this.db.getAll("outbox") : [...this.memory];
	}

	private async remove(id: number): Promise<void> {
		if (this.db) await this.db.delete("outbox", id);
		else this.memory = this.memory.filter((item) => item.id !== id);
	}

	private async add(item: OutboxItem): Promise<void> {
		if (this.db) await this.db.add("outbox", item);
		else this.memory.push({ ...item, id: this.nextMemoryId++ });
		await this.notify();
		void this.flush();
	}

	async addEvent(event: LightEvent): Promise<void> {
		await this.add({ kind: "event", payload: event, createdAt: this.now() });
		if (this.db) await this.db.add("myEvents", { ...event, synced: false });
	}

	addGroup(group: SyncGroup): Promise<void> {
		return this.add({ kind: "group", payload: group, createdAt: this.now() });
	}

	addPhases(order: PhaseOrder): Promise<void> {
		return this.add({ kind: "phases", payload: order, createdAt: this.now() });
	}

	addOutage(outage: Outage): Promise<void> {
		return this.add({ kind: "outage", payload: outage, createdAt: this.now() });
	}

	/** Sends everything that can be sent. Returns the number of sent items. */
	flush(): Promise<number> {
		if (!this.api) return Promise.resolve(0);
		if (!this.flushing) {
			this.flushing = this.doFlush().finally(() => {
				this.flushing = null;
				void this.notify();
			});
		}
		return this.flushing;
	}

	private async doFlush(): Promise<number> {
		const api = this.api!;
		const items = await this.all();
		let sent = 0;
		const events = items.filter((item) => item.kind === "event");
		try {
			if (events.length > 0) {
				for (let i = 0; i < events.length; i += 200) {
					const chunk = events.slice(i, i + 200);
					await this.send(() => api.postEvents(chunk.map((item) => item.payload as LightEvent)), chunk);
					sent += chunk.length;
				}
				await this.markSynced(events.map((item) => item.payload as LightEvent));
			}
			for (const item of items) {
				if (item.kind === "group") await this.send(() => api.postGroup(item.payload), [item]);
				else if (item.kind === "phases") await this.send(() => api.postPhases(item.payload), [item]);
				else if (item.kind === "outage") await this.send(() => api.postOutage(item.payload), [item]);
				else continue;
				sent++;
			}
		} catch (error) {
			// Network error: keep everything for the next attempt
			if (!(error instanceof ApiError) || error.rejected) throw error;
		}
		return sent;
	}

	/** Runs a request; removes the items when sent or when the server rejects them. */
	private async send(request: () => Promise<unknown>, items: OutboxItem[]): Promise<void> {
		try {
			await request();
		} catch (error) {
			if (error instanceof ApiError && error.rejected) {
				console.warn("[outbox] server rejected", items, error.message);
			} else {
				throw error;
			}
		}
		for (const item of items) await this.remove(item.id!);
	}

	private async markSynced(events: LightEvent[]): Promise<void> {
		if (!this.db) return;
		const keys = new Set(events.map((e) => `${e.lightId}|${e.dateMs}|${e.type}`));
		const tx = this.db.transaction("myEvents", "readwrite");
		let cursor = await tx.store.openCursor();
		while (cursor) {
			const e = cursor.value;
			if (!e.synced && keys.has(`${e.lightId}|${e.dateMs}|${e.type}`)) await cursor.update({ ...e, synced: true });
			cursor = await cursor.continue();
		}
		await tx.done;
	}
}
