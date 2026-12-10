// Starts the application once the providers are loaded and checked.

import Alpine from "alpinejs";
import { clock } from "@/client/app/clock";
import { Api } from "@/client/app/net/api";
import { ProtoCodec } from "@/client/app/net/proto";
import { options } from "@/client/app/options";
import { providers } from "@/client/app/providers/registry";
import { openDatabase, requestPersistentStorage, type Database } from "@/client/app/storage/db";
import { loadSettings } from "@/client/app/storage/settings";
import { Controller, createActions } from "@/client/app/ui/controller";
import { createUiState } from "@/client/app/ui/state";
import { getUserId, shortId } from "@/client/app/userId";

export async function startApp(): Promise<Controller> {
	const userId = getUserId();
	const gps = providers.get("gps");
	const routing = providers.get("routing");

	let db: Database | null = null;
	try {
		db = await openDatabase();
		void requestPersistentStorage();
	} catch (error) {
		console.error("[storage] IndexedDB unavailable, running without local storage", error);
	}

	let api: Api | null = null;
	try {
		api = new Api(options.SERVER_URL, await ProtoCodec.fetch("protocols/openlights.proto"));
	} catch (error) {
		console.error("[api] cannot load the protocol, running offline", error);
	}

	const ui = Alpine.reactive(createUiState(loadSettings(), userId, shortId(userId), options.DEBUG, clock.speed, gps.name));
	const mapElement = document.getElementById("map");
	if (!mapElement) throw new Error("#map element missing");
	const controller = new Controller({ ui, db, api, gps, routing, userId, mapElement });

	Alpine.data("openLights", () => ({ ui, a: createActions(controller) }));
	(window as unknown as { Alpine: typeof Alpine }).Alpine = Alpine;
	Alpine.start();
	// Map controls sit above the dashboard: expose its height to the CSS
	const dash = document.querySelector<HTMLElement>(".dash");
	if (dash) {
		new ResizeObserver(() => document.documentElement.style.setProperty("--dash-h", `${dash.offsetHeight}px`)).observe(dash);
	}
	await controller.start();
	console.info(`[app] started (user ${shortId(userId)}, gps ${gps.name}, time speed ${clock.speed})`);
	return controller;
}
