// Itinerary recording: positions and speeds at every fix.

import { haversine } from "@/client/app/geo";
import type { GpsFix } from "@/client/app/providers/GpsProvider";
import type { Database, Trip, TripPoint } from "@/client/app/storage/db";

export class TripRecorder {
	private current: Trip | null = null;

	constructor(private readonly db: Database | null) {}

	get recording(): boolean {
		return this.current !== null;
	}

	get trip(): Trip | null {
		return this.current;
	}

	start(now: number): void {
		this.current = { id: `trip-${Math.round(now)}`, startMs: now, endMs: now, distanceM: 0, maxSpeed: 0, points: [] };
	}

	add(fix: GpsFix): void {
		const trip = this.current;
		if (!trip) return;
		const point: TripPoint = { t: fix.time, lat: fix.lat, lon: fix.lon, speed: fix.speed };
		const last = trip.points[trip.points.length - 1];
		if (last) {
			const d = haversine(last, point);
			// Ignore jitter while standing still, keep at least one point per 10 s
			if (d < 1 && point.t - last.t < 10_000) return;
			trip.distanceM += d;
		}
		trip.points.push(point);
		trip.maxSpeed = Math.max(trip.maxSpeed, fix.speed);
		trip.endMs = fix.time;
	}

	async stop(): Promise<Trip | null> {
		const trip = this.current;
		this.current = null;
		if (trip && trip.points.length > 1 && this.db) await this.db.put("trips", trip);
		return trip && trip.points.length > 1 ? trip : null;
	}
}

export async function listTrips(db: Database): Promise<Trip[]> {
	return (await db.getAllFromIndex("trips", "byStart")).reverse();
}
