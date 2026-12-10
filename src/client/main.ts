// Boot sequence:
//   a. load the providers selected by the options
//   b. run debug() when started with -debug (it may register providers)
//   c. check that every provider is loaded
//   d. start the application

import { options } from "@/client/app/options";
import { loadProviders } from "@/client/app/providers/loadProviders";
import { providers } from "@/client/app/providers/registry";
import { startApp } from "@/client/app/startApp";

function fatal(error: unknown): void {
	console.error(error);
	const box = document.getElementById("fatal");
	if (box) {
		box.hidden = false;
		box.textContent = `OpenLights could not start: ${(error as Error).message ?? error}`;
	}
}

async function boot(): Promise<void> {
	await loadProviders();
	if (options.DEBUG) {
		const { debug } = await import("@/client/debug/debug");
		await debug();
	}
	providers.check();
	const controller = await startApp();
	if (options.DEBUG) (window as unknown as Record<string, unknown>).openLights = controller;
}

boot().catch(fatal);
