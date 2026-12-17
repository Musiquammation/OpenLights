// Server API (protobuf over HTTP POST). The connection is optional: every call
// may fail, callers fall back on the local data.

import { ProtoCodec, type ProtoObject } from "@/client/app/net/proto";
import type { Intersection, Light, LightEvent, Outage, PhaseOrder, SyncGroup } from "@/client/app/model/types";
import type { SpeedRoad } from "@/client/app/model/speedLimit";

export interface Circle {
	center: { lat: number; lon: number };
	radiusM: number;
}

export interface Corridor {
	points: Array<{ lat: number; lon: number }>;
	widthM: number;
}

/** Rectangle (the part of the map on screen); the server caps its size. */
export interface Box {
	southWest: { lat: number; lon: number };
	northEast: { lat: number; lon: number };
}

export type LightsQuery = { circle: Circle } | { corridor: Corridor } | { box: Box };

export interface LightsResult {
	lights: Light[];
	intersections: Intersection[];
	groups: SyncGroup[];
	serverTimeMs: number;
}

/** A drivable road (OSM way), to place a light on it (admin). */
export interface Road {
	osmWayId: number;
	points: Array<{ lat: number; lon: number }>;
	/** 1: the traffic follows the points, -1: against them, 0: both ways */
	oneway: number;
	name: string;
}

/** Creates (id 0) or moves a light (admin); the server snaps it on the road. */
export interface LightEdit {
	id: number;
	position: { lat: number; lon: number };
	approachBearing: number;
	osmWayId: number;
}

export class ApiError extends Error {
	constructor(message: string, readonly status: number, readonly rejected: boolean) {
		super(message);
	}
}

export class Api {
	online = false;
	/** Sent with the admin endpoints (Authorization: Bearer) */
	adminKey = "";

	constructor(private readonly baseUrl: string, readonly codec: ProtoCodec, private readonly timeoutMs = 8000) {}

	private async call<T>(path: string, requestType: string, responseType: string, body: ProtoObject, timeoutMs = this.timeoutMs): Promise<T> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		let response: Response;
		const headers: Record<string, string> = { "Content-Type": "application/x-protobuf" };
		if (path.startsWith("/api/admin/")) headers.Authorization = `Bearer ${this.adminKey}`;
		try {
			response = await fetch(this.baseUrl + path, {
				method: "POST",
				headers,
				body: this.codec.encode(requestType, body) as BodyInit,
				signal: controller.signal,
			});
		} catch (error) {
			this.online = false;
			throw new ApiError(`network error: ${(error as Error).message}`, 0, false);
		} finally {
			clearTimeout(timer);
		}
		this.online = true;
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (!response.ok) {
			let message = `HTTP ${response.status}`;
			try {
				message = this.codec.decode<{ message: string }>("Ack", bytes).message || message;
			} catch {
				/* not an Ack */
			}
			// 4xx: the server refuses this request, retrying will not help
			throw new ApiError(message, response.status, response.status >= 400 && response.status < 500);
		}
		return this.codec.decode<T>(responseType, bytes);
	}

	async health(): Promise<{ version: string; serverTimeMs: number; lights: number; events: number; timeSpeed: number }> {
		return this.call("/api/health", "HealthRequest", "HealthResponse", {});
	}

	async queryLights(query: LightsQuery, maxEventsPerLight = 0): Promise<LightsResult> {
		const raw = await this.call<ProtoObject>("/api/lights/query", "LightsQuery", "LightsResponse", { ...query, maxEventsPerLight });
		return {
			lights: raw.lights.map(
				(l: ProtoObject): Light => ({
					id: l.id,
					osmNodeId: l.osmNodeId,
					lat: l.position.lat,
					lon: l.position.lon,
					approachBearing: l.approachBearing,
					approachPath: (l.approachPath ?? []).map((p: ProtoObject) => ({ lat: p.lat, lon: p.lon })),
					road: l.road
						? { osmWayId: l.road.osmWayId, name: l.road.name, ref: l.road.ref, highway: l.road.highway, maxspeedKmh: l.road.maxspeedKmh, oneway: l.road.oneway, lanes: l.road.lanes }
						: null,
					intersectionId: l.intersectionId,
					events: l.events,
					totalEvents: l.totalEvents,
					outages: l.outages,
					rhythm: l.rhythm ?? null,
					fetchedAt: 0,
				}),
			),
			intersections: raw.intersections.map(
				(i: ProtoObject): Intersection => ({
					id: i.id,
					lat: i.center.lat,
					lon: i.center.lon,
					phaseOrder: i.phases[0]
						? { intersectionId: i.id, phases: i.phases[0].phases.map((p: ProtoObject) => p.lightIds), userId: i.phases[0].userId, dateMs: i.phases[0].dateMs }
						: null,
				}),
			),
			groups: raw.groups,
			serverTimeMs: raw.serverTimeMs,
		};
	}

	/** The roads crossing a box (~1 km), with their speed limits. */
	async speedRoads(box: Box): Promise<SpeedRoad[]> {
		const raw = await this.call<ProtoObject>("/api/roads/speed", "Box", "SpeedRoadsResponse", box);
		return raw.roads.map((r: ProtoObject) => ({
			osmWayId: Number(r.osmWayId),
			points: r.points.map((p: ProtoObject) => ({ lat: p.lat, lon: p.lon })),
			oneway: r.oneway,
			forwardKmh: r.forwardKmh,
			backwardKmh: r.backwardKmh,
			highway: r.highway,
		}));
	}

	async postEvents(events: LightEvent[]): Promise<number> {
		const ack = await this.call<{ accepted: number }>("/api/events", "EventBatch", "Ack", { events });
		return ack.accepted;
	}

	async userEvents(userId: string, limit = 200): Promise<{ events: LightEvent[]; total: number }> {
		return this.call("/api/users/events", "UserEventsRequest", "UserEventsResponse", { userId, limit });
	}

	async postGroup(group: SyncGroup): Promise<number> {
		return (await this.call<{ id: number }>("/api/groups", "SyncGroup", "Ack", group)).id;
	}

	async postPhases(order: PhaseOrder): Promise<number> {
		const body = { ...order, phases: order.phases.map((lightIds) => ({ lightIds })) };
		return (await this.call<{ id: number }>("/api/phases", "PhaseOrder", "Ack", body)).id;
	}

	async postOutage(outage: Outage): Promise<number> {
		return (await this.call<{ id: number }>("/api/outages", "Outage", "Ack", outage)).id;
	}

	// ------------------------------------------------------------ admin (needs adminKey)

	/** Resolves when the server accepts the admin key (ApiError 403/404 otherwise). */
	async adminCheck(): Promise<void> {
		await this.call("/api/admin/check", "HealthRequest", "Ack", {});
	}

	/** The roads of a box (the server downloads them from OpenStreetMap: may take minutes). */
	async adminRoads(box: Box): Promise<Road[]> {
		const raw = await this.call<ProtoObject>("/api/admin/roads", "Box", "RoadsResponse", box, 200_000);
		return raw.roads.map((r: ProtoObject) => ({ osmWayId: r.osmWayId, points: r.points.map((p: ProtoObject) => ({ lat: p.lat, lon: p.lon })), oneway: r.oneway, name: r.name }));
	}

	/** Creates or moves a light; returns its id. */
	async adminSaveLight(edit: LightEdit): Promise<number> {
		return (await this.call<{ id: number }>("/api/admin/lights", "LightEdit", "Ack", edit, 200_000)).id;
	}

	/** Deletes a light (the server keeps its events). */
	async adminDeleteLight(id: number): Promise<void> {
		await this.call("/api/admin/lights/delete", "LightDelete", "Ack", { id });
	}
}
