// Relative (simulated) time.
//
// TIME_SPEED = 10 means 10 seconds of app time pass in 1 real second.
// Every date of the app (GPS fixes, light events, predictions) comes from
// clock.now(), never from Date.now().

import { options } from "@/client/app/options";

export class Clock {
	private realOrigin: number;
	private simOrigin: number;

	constructor(
		public readonly speed: number = 1,
		private readonly realNow: () => number = () => Date.now(),
		simOrigin?: number,
	) {
		if (!(speed > 0)) throw new Error(`TIME_SPEED must be > 0, got ${speed}`);
		this.realOrigin = realNow();
		this.simOrigin = simOrigin ?? this.realOrigin;
	}

	/** Current app time, epoch milliseconds. */
	now(): number {
		return this.simOrigin + (this.realNow() - this.realOrigin) * this.speed;
	}

	/** Converts an app-time duration into a real duration (ms). */
	toReal(simMs: number): number {
		return simMs / this.speed;
	}

	/** Converts a real duration into an app-time duration (ms). */
	toSim(realMs: number): number {
		return realMs * this.speed;
	}

	setTimeout(callback: () => void, simMs: number): ReturnType<typeof setTimeout> {
		return setTimeout(callback, this.toReal(simMs));
	}

	setInterval(callback: () => void, simMs: number): ReturnType<typeof setInterval> {
		return setInterval(callback, this.toReal(simMs));
	}

	sleep(simMs: number): Promise<void> {
		return new Promise((resolve) => this.setTimeout(resolve, simMs));
	}
}

export const clock = new Clock(options.TIME_SPEED);
