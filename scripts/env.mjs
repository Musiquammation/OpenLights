// Parses an OpenLights .env file.
// The file is split in sections by comment lines "# SHARED", "# SERVER" and "# CLIENT".
// Keys before any section header are considered SHARED.
import { readFileSync } from "node:fs";

const SECTIONS = ["SHARED", "SERVER", "CLIENT"];

/** Converts "12" -> 12, "true" -> true, everything else stays a string. */
export function convertValue(raw) {
	const value = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
	if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
	if (value === "true") return true;
	if (value === "false") return false;
	return value;
}

/** Returns { SHARED: {...}, SERVER: {...}, CLIENT: {...} }. */
export function parseEnv(text) {
	const result = { SHARED: {}, SERVER: {}, CLIENT: {} };
	let section = "SHARED";
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		const header = /^#\s*([A-Z]+)\s*$/.exec(trimmed);
		if (header && SECTIONS.includes(header[1])) {
			section = header[1];
			continue;
		}
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq < 0) continue;
		result[section][trimmed.slice(0, eq).trim()] = convertValue(trimmed.slice(eq + 1));
	}
	return result;
}

export function loadEnv(path) {
	return parseEnv(readFileSync(path, "utf8"));
}
