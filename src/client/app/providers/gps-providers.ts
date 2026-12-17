// GPS providers:
//   real  - the device GPS (Capacitor Geolocation, asks for the permission)
//   dots  - simulator: a map opens in another tab; click to add the next point,
//           a slider sets the speed. The position follows the streets (routing provider).
//   code  - a function of time given by debug() returns the position

import { Geolocation, type Position } from "@capacitor/geolocation";
import { clock } from "@/client/app/clock";
import { bearing, haversine, kmhToMs, pointAlong, polylineLength, projectOnPolyline, slicePolyline, type LatLon } from "@/client/app/geo";
import { GpsProvider, type GpsFix } from "@/client/app/providers/GpsProvider";
import type { RoutingProvider } from "@/client/app/providers/RoutingProvider";

/** Fills the speed/heading of a fix from the previous one when the source does not give them. */
function complete(raw: { lat: number; lon: number; speed?: number | null; heading?: number | null }, previous: GpsFix | null, time: number, accuracy: number): GpsFix {
	let speed = raw.speed ?? null;
	let heading = raw.heading ?? null;
	if (heading !== null && !Number.isFinite(heading)) heading = null;
	if (previous) {
		const d = haversine(previous, raw);
		const dt = (time - previous.time) / 1000;
		if ((speed === null || !Number.isFinite(speed)) && dt > 0) speed = d / dt;
		if (heading === null) heading = d > 2 ? bearing(previous, raw) : previous.heading;
	}
	return { lat: raw.lat, lon: raw.lon, speed: speed !== null && Number.isFinite(speed) ? Math.max(0, speed) : 0, heading, accuracy, time };
}

// ------------------------------------------------------------------ real

export class RealGpsProvider extends GpsProvider {
	readonly name = "real";
	private watchId: string | null = null;

	async start(): Promise<void> {
		this.setStatus("waiting", "asking for location permission");
		try {
			const permission = await Geolocation.checkPermissions();
			if (permission.location !== "granted") {
				const asked = await Geolocation.requestPermissions({ permissions: ["location"] });
				if (asked.location === "denied") {
					this.setStatus("denied", "location permission denied");
					return;
				}
			}
		} catch (error) {
			// On the web, the permission API is not implemented: the browser asks by itself.
			console.info("[gps] permission API unavailable, relying on the browser prompt", error);
		}
		this.setStatus("waiting", "waiting for the first fix");
		this.watchId = await Geolocation.watchPosition(
			{ enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
			(position: Position | null, error?: unknown) => {
				if (error || !position) {
					const message = error instanceof Error ? error.message : String(error ?? "no position");
					this.setStatus(/denied|permission/i.test(message) ? "denied" : "error", message);
					return;
				}
				const c = position.coords;
				this.emit(complete({ lat: c.latitude, lon: c.longitude, speed: c.speed, heading: c.heading }, this.last, clock.now(), c.accuracy));
			},
		);
	}

	async stop(): Promise<void> {
		if (this.watchId !== null) await Geolocation.clearWatch({ id: this.watchId });
		this.watchId = null;
		this.setStatus("idle");
	}
}

// ------------------------------------------------------------------ code

export interface CodeSample {
	lat: number;
	lon: number;
	/** m/s, computed from the previous sample when omitted */
	speed?: number;
	/** degrees, computed from the movement when omitted */
	heading?: number;
}

/** Position given by a function of the elapsed app time (ms since start()). */
export type CodeTrajectory = (elapsedMs: number) => CodeSample;

export class CodeGpsProvider extends GpsProvider {
	readonly name = "code";
	private timer: ReturnType<typeof setInterval> | null = null;
	private startTime = 0;

	constructor(private readonly trajectory: CodeTrajectory, private readonly periodMs = 1000) {
		super();
	}

	/** Computes and emits the fix of the current instant (also used by tests). */
	tick(): GpsFix {
		const now = clock.now();
		const sample = this.trajectory(now - this.startTime);
		const fix = complete(sample, this.last, now, 3);
		this.emit(fix);
		return fix;
	}

	async start(): Promise<void> {
		this.startTime = clock.now();
		this.setStatus("waiting");
		this.tick();
		this.timer = clock.setInterval(() => this.tick(), this.periodMs);
	}

	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.setStatus("idle");
	}
}

/** Trajectory helper: drives along a polyline at a constant speed, looping. */
export function polylineTrajectory(points: LatLon[], speedKmh: number, loop = true): CodeTrajectory {
	const length = polylineLength(points);
	const speed = kmhToMs(speedKmh);
	return (elapsedMs) => {
		let distance = (elapsedMs / 1000) * speed;
		if (loop && length > 0) distance %= length;
		const { point, bearing: heading } = pointAlong(points, Math.min(distance, length));
		return { ...point, speed: distance >= length && !loop ? 0 : speed, heading };
	};
}

// ------------------------------------------------------------------ dots

export const DOTS_CHANNEL = "openlights-dots";

/** Messages exchanged with the simulator tab (client/dots.html). */
export type DotsMessage =
	| { type: "hello" }
	| { type: "ping" }
	| { type: "pong" }
	| { type: "click"; lat: number; lon: number }
	| { type: "speed"; kmh: number }
	| { type: "clear" }
	| { type: "pause"; paused: boolean }
	/** drive along the app's navigation route */
	| { type: "followRoute" }
	| { type: "state"; position: LatLon; heading: number | null; kmh: number; paused: boolean; path: LatLon[]; timeSpeed: number; hasRoute: boolean };

export class DotsGpsProvider extends GpsProvider {
	readonly name = "dots";
	/** Remaining path, path[0] is the current position */
	private path: LatLon[] = [];
	private position: LatLon;
	private heading: number | null = null;
	private kmh = 30;
	private paused = false;
	private lastTick = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private channel: BroadcastChannel | null = null;
	private routing: Promise<void> = Promise.resolve();
	/** Route of the app's navigation (null: none), driven on request from the simulator tab */
	private navRoute: LatLon[] | null = null;
	/** True when the browser blocked the simulator popup: the UI then shows a button. */
	popupBlocked = false;

	constructor(start: LatLon, private readonly router: RoutingProvider, private readonly pageUrl = "dots.html") {
		super();
		this.position = { ...start };
	}

	/** Opens the simulator tab. Must be called from a user gesture if the first try was blocked. */
	openPage(): boolean {
		const opened = typeof window !== "undefined" ? window.open(this.pageUrl, "openlights-dots") : null;
		this.popupBlocked = !opened;
		return !!opened;
	}

	async start(): Promise<void> {
		if (typeof BroadcastChannel !== "undefined") {
			this.channel = new BroadcastChannel(DOTS_CHANNEL);
			this.channel.onmessage = (event: MessageEvent<DotsMessage>) => this.handle(event.data);
		}
		// Reuse an already open simulator tab (e.g. after a hot reload) instead of opening another one
		if (!(await this.simulatorAlive())) this.openPage();
		this.lastTick = clock.now();
		this.timer = setInterval(() => this.tick(), 200);
		this.tick();
	}

	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.channel?.close();
		this.timer = null;
		this.channel = null;
		this.setStatus("idle");
	}

	/** Asks whether a simulator tab is already open. */
	private simulatorAlive(timeoutMs = 400): Promise<boolean> {
		const channel = this.channel;
		if (!channel) return Promise.resolve(false);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				channel.removeEventListener("message", listener);
				resolve(false);
			}, timeoutMs);
			const listener = (event: MessageEvent<DotsMessage>) => {
				if (event.data.type !== "pong") return;
				clearTimeout(timer);
				channel.removeEventListener("message", listener);
				resolve(true);
			};
			channel.addEventListener("message", listener);
			channel.postMessage({ type: "ping" } satisfies DotsMessage);
		});
	}

	/** Public for tests: same effect as a message from the simulator tab. */
	handle(message: DotsMessage): void {
		switch (message.type) {
			case "hello":
				this.broadcast();
				break;
			case "speed":
				this.kmh = Math.max(0, Math.min(200, message.kmh));
				break;
			case "pause":
				this.paused = message.paused;
				break;
			case "clear":
				this.path = [];
				break;
			case "click":
				this.addTarget({ lat: message.lat, lon: message.lon });
				break;
			case "followRoute":
				this.followRoute();
				break;
		}
	}

	/** The app's navigation route (null when it stops): the simulator tab can drive along it. */
	setNavRoute(points: LatLon[] | null): void {
		this.navRoute = points && points.length >= 2 ? points : null;
		this.broadcast();
	}

	/** Replaces the path with the rest of the navigation route, from the position. */
	followRoute(): void {
		if (!this.navRoute) return;
		const along = projectOnPolyline(this.position, this.navRoute).along;
		const rest = slicePolyline(this.navRoute, along, polylineLength(this.navRoute) - along);
		this.path = [{ ...this.position }, ...rest];
		this.broadcast();
	}

	/** Appends a street-following route from the end of the current path to `target`. */
	addTarget(target: LatLon): Promise<void> {
		this.routing = this.routing.then(async () => {
			const from = this.path.length > 0 ? this.path[this.path.length - 1] : this.position;
			const route = await this.router.route([from, target]);
			if (this.path.length === 0) this.path = [{ ...this.position }];
			this.path.push(...route.points.slice(1));
			this.broadcast();
		});
		return this.routing;
	}

	/** Advances the position according to the elapsed app time. */
	tick(): void {
		const now = clock.now();
		const dt = (now - this.lastTick) / 1000;
		this.lastTick = now;
		let speed = 0;
		if (!this.paused && this.path.length >= 2 && this.kmh > 0) {
			speed = kmhToMs(this.kmh);
			let travel = speed * dt;
			// Consume the path
			while (travel > 0 && this.path.length >= 2) {
				const next = this.path[1];
				const d = haversine(this.path[0], next);
				if (d > 0) this.heading = bearing(this.path[0], next);
				if (d <= travel) {
					travel -= d;
					this.path.shift();
				} else {
					const t = travel / d;
					this.path[0] = { lat: this.path[0].lat + (next.lat - this.path[0].lat) * t, lon: this.path[0].lon + (next.lon - this.path[0].lon) * t };
					travel = 0;
				}
			}
			this.position = { ...this.path[0] };
			if (this.path.length < 2) this.path = [];
		}
		this.emit({ lat: this.position.lat, lon: this.position.lon, speed, heading: this.heading, accuracy: 2, time: now });
		this.broadcast();
	}

	private broadcast(): void {
		this.channel?.postMessage({
			type: "state",
			position: this.position,
			heading: this.heading,
			kmh: this.kmh,
			paused: this.paused,
			path: this.path,
			timeSpeed: clock.speed,
			hasRoute: this.navRoute !== null,
		} satisfies DotsMessage);
	}
}
