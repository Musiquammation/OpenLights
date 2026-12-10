import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
	appId: "org.openlights.app",
	appName: "OpenLights",
	webDir: "dist",
	server: {
		// Allows talking to a plain-http server during field tests.
		androidScheme: "https",
		cleartext: true,
	},
	android: {
		allowMixedContent: true,
	},
	plugins: {
		Geolocation: {},
	},
};

export default config;
