// On-device storage (IndexedDB).
//
//   lights, intersections, groups : copy of the synchronization data received
//                                   from the server (offline use, optional)
//   outbox                        : actions waiting to be sent to the server
//   myEvents                      : every event created on this device (history)
//   trips                         : recorded itineraries with speeds
//   tiles                         : downloaded map tiles (key "z/x/y")
//   speedCells                    : roads with their speed limits, by grid cell
//
// Small preferences (settings, user id) live in localStorage.

import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Intersection, Light, LightEvent, Outage, PhaseOrder, SyncGroup } from "@/client/app/model/types";
import type { SpeedCell } from "@/client/app/sync/speedRoads";

export type OutboxItem =
	| { id?: number; kind: "event"; payload: LightEvent; createdAt: number }
	| { id?: number; kind: "group"; payload: SyncGroup; createdAt: number }
	| { id?: number; kind: "phases"; payload: PhaseOrder; createdAt: number }
	| { id?: number; kind: "outage"; payload: Outage; createdAt: number };

export interface MyEvent extends LightEvent {
	id?: number;
	synced: boolean;
}

export interface TripPoint {
	t: number;
	lat: number;
	lon: number;
	/** m/s */
	speed: number;
}

export interface Trip {
	id: string;
	startMs: number;
	endMs: number;
	distanceM: number;
	maxSpeed: number;
	points: TripPoint[];
}

interface OpenLightsDB extends DBSchema {
	lights: { key: number; value: Light };
	intersections: { key: number; value: Intersection };
	groups: { key: number; value: SyncGroup };
	outbox: { key: number; value: OutboxItem };
	myEvents: { key: number; value: MyEvent; indexes: { byDate: number } };
	trips: { key: string; value: Trip; indexes: { byStart: number } };
	tiles: { key: string; value: Blob };
	speedCells: { key: string; value: SpeedCell };
}

export const DB_NAME = "openlights";
// 2: speedCells
const DB_VERSION = 2;

export type Database = IDBPDatabase<OpenLightsDB>;

let instance: Promise<Database> | null = null;

export function openDatabase(name = DB_NAME): Promise<Database> {
	if (!instance || name !== DB_NAME) {
		const opening = openDB<OpenLightsDB>(name, DB_VERSION, {
			upgrade(db, oldVersion) {
				if (oldVersion < 1) {
					db.createObjectStore("lights", { keyPath: "id" });
					db.createObjectStore("intersections", { keyPath: "id" });
					db.createObjectStore("groups", { keyPath: "id" });
					db.createObjectStore("outbox", { keyPath: "id", autoIncrement: true });
					db.createObjectStore("myEvents", { keyPath: "id", autoIncrement: true }).createIndex("byDate", "dateMs");
					db.createObjectStore("trips", { keyPath: "id" }).createIndex("byStart", "startMs");
					db.createObjectStore("tiles");
				}
				if (oldVersion < 2) db.createObjectStore("speedCells", { keyPath: "key" });
			},
		});
		if (name !== DB_NAME) return opening;
		instance = opening;
	}
	return instance;
}

/** Asks the browser not to evict our data under storage pressure. */
export async function requestPersistentStorage(): Promise<boolean> {
	try {
		return (await navigator.storage?.persist?.()) ?? false;
	} catch {
		return false;
	}
}

export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
	try {
		const estimate = await navigator.storage?.estimate?.();
		return estimate ? { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 } : null;
	} catch {
		return null;
	}
}

/** Deletes the cached server data (not the user's own history nor trips). */
export async function clearSyncCache(db: Database): Promise<void> {
	const tx = db.transaction(["lights", "intersections", "groups", "speedCells"], "readwrite");
	await Promise.all([tx.objectStore("lights").clear(), tx.objectStore("intersections").clear(), tx.objectStore("groups").clear(), tx.objectStore("speedCells").clear(), tx.done]);
}

/**
 * Deletes everything this app stored on the device: the whole database (server copy,
 * outbox, history, trips, map tiles), localStorage (settings, user id), sessionStorage
 * and the Cache Storage. The page must be reloaded afterwards.
 */
export async function deleteAllDeviceData(db: Database | null): Promise<void> {
	db?.close();
	instance = null;
	await deleteDB(DB_NAME);
	try {
		localStorage.clear();
		sessionStorage.clear();
	} catch {
		// storage unavailable
	}
	try {
		if (typeof caches !== "undefined") await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
	} catch {
		// Cache Storage unavailable
	}
}
