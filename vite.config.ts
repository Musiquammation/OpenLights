// Vite configuration: the web root is client/, sources live in src/ (alias "@").
import { defineConfig } from "vite";
import { resolve } from "node:path";
// @ts-ignore -- plain JS helper shared with the scripts
import { loadEnv } from "./scripts/env.mjs";

const env = loadEnv(resolve(import.meta.dirname, ".env"));

export default defineConfig({
	root: resolve(import.meta.dirname, "client"),
	publicDir: "public",
	resolve: {
		alias: { "@": resolve(import.meta.dirname, "src") },
	},
	server: {
		port: Number(env.CLIENT.CLIENT_PORT ?? 5173),
		host: true,
		// Full reload when a generated option file changes.
		watch: { ignored: ["**/node_modules/**", "**/.venv/**", "**/android/**"] },
	},
	build: {
		// dist/client: the web build (Capacitor webDir); dist/data holds the server database
		outDir: resolve(import.meta.dirname, "dist/client"),
		emptyOutDir: true,
		rollupOptions: {
			input: {
				main: resolve(import.meta.dirname, "client/index.html"),
				dots: resolve(import.meta.dirname, "client/dots.html"),
			},
		},
	},
});
