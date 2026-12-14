// Server API (protobuf over HTTP POST). The connection is optional: every call
// may fail, callers fall back on the local data.

import { ProtoCodec, type ProtoObject } from "@/client/app/net/proto";
import type { Intersection, Light, LightEvent, Outage, PhaseOrder, SyncGroup } from "@/client/app/model/types";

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

export class ApiError extends Error {
	constructor(message: string, readonly status: number, readonly rejected: boolean) {
		super(message);
	}
}

export class Api {
	online = false;

	constructor(private readonly baseUrl: string, readonly codec: ProtoCodec, private readonly timeoutMs = 8000) {}

	private async call<T>(path: string, requestType: string, responseType: string, body: ProtoObject): Promise<T> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		let response: Response;
		try {
			response = await fetch(this.baseUrl + path, {
				method: "POST",
				headers: { "Content-Type": "application/x-protobuf" },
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
}
