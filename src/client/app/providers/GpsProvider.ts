// Base class of every GPS provider (see gps-providers.ts).

export interface GpsFix {
	lat: number;
	lon: number;
	/** meters per second */
	speed: number;
	/** degrees, 0 = north, clockwise; null when unknown (e.g. standing still) */
	heading: number | null;
	/** meters */
	accuracy: number;
	/** app time (clock.now()), epoch ms */
	time: number;
}

export type GpsStatus = "idle" | "waiting" | "ok" | "denied" | "error";
export type GpsListener = (fix: GpsFix) => void;

export abstract class GpsProvider {
	abstract readonly name: string;
	status: GpsStatus = "idle";
	statusMessage = "";
	last: GpsFix | null = null;
	private listeners = new Set<GpsListener>();
	private statusListeners = new Set<(status: GpsStatus, message: string) => void>();

	abstract start(): Promise<void>;
	abstract stop(): Promise<void>;

	/** Subscribes to new fixes; returns the unsubscribe function. */
	onFix(listener: GpsListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onStatus(listener: (status: GpsStatus, message: string) => void): () => void {
		this.statusListeners.add(listener);
		return () => this.statusListeners.delete(listener);
	}

	protected setStatus(status: GpsStatus, message = ""): void {
		this.status = status;
		this.statusMessage = message;
		for (const listener of this.statusListeners) listener(status, message);
	}

	protected emit(fix: GpsFix): void {
		this.last = fix;
		if (this.status !== "ok") this.setStatus("ok");
		for (const listener of this.listeners) listener(fix);
	}
}
