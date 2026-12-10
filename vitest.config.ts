// Vitest configuration for the client tests (src/client/debug/tests).
import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
	resolve: {
		alias: { "@": resolve(import.meta.dirname, "src") },
	},
	test: {
		environment: "happy-dom",
		include: ["src/client/debug/tests/**/*.test.ts"],
		setupFiles: ["src/client/debug/tests/setup.ts"],
	},
});
