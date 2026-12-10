// Anonymous device identifier: 256 random bits, hex encoded, created on first start.

export const USER_ID_KEY = "openLights_userId";
const USER_ID_PATTERN = /^[0-9a-f]{64}$/;

export function generateUserId(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function getUserId(storage: Storage = localStorage): string {
	let id = storage.getItem(USER_ID_KEY);
	if (!id || !USER_ID_PATTERN.test(id)) {
		id = generateUserId();
		storage.setItem(USER_ID_KEY, id);
	}
	return id;
}

/** Short form for display: first and last 6 hex characters. */
export function shortId(id: string): string {
	return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id;
}
