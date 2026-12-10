// Provider registry. Boot order (src/client/main.ts):
//   1. loadProviders() registers the providers chosen by the options
//   2. debug() may replace some of them (in -debug mode)
//   3. providers.check() verifies that every required provider is there
//   4. startApp()

import type { GpsProvider } from "@/client/app/providers/GpsProvider";
import type { RoutingProvider } from "@/client/app/providers/RoutingProvider";

export interface ProviderMap {
	gps: GpsProvider;
	routing: RoutingProvider;
}

export type ProviderKind = keyof ProviderMap;
export const REQUIRED_PROVIDERS: ProviderKind[] = ["gps", "routing"];

export class ProviderRegistry {
	private map = new Map<ProviderKind, unknown>();

	set<K extends ProviderKind>(kind: K, provider: ProviderMap[K]): void {
		this.map.set(kind, provider);
	}

	has(kind: ProviderKind): boolean {
		return this.map.has(kind);
	}

	get<K extends ProviderKind>(kind: K): ProviderMap[K] {
		const provider = this.map.get(kind);
		if (!provider) throw new Error(`provider "${kind}" is not loaded`);
		return provider as ProviderMap[K];
	}

	missing(): ProviderKind[] {
		return REQUIRED_PROVIDERS.filter((kind) => !this.map.has(kind));
	}

	/** Throws when a required provider is missing. */
	check(): void {
		const missing = this.missing();
		if (missing.length > 0) {
			throw new Error(`missing providers: ${missing.join(", ")} (check GPS_PROVIDER / ROUTING_PROVIDER, or debug())`);
		}
	}

	clear(): void {
		this.map.clear();
	}
}

export const providers = new ProviderRegistry();
