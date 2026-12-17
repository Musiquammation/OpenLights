// Turn-by-turn guidance: the next maneuver of a route (what to do, in how many
// meters, which lanes), and the time and distance left. Pure functions: the
// controller feeds them the route and the position along it.

import type { Lane, Route, RouteStep } from "@/client/app/providers/RoutingProvider";

/** Maneuvers that ask nothing of the driver */
const SILENT = new Set(["depart", "new name", "notification", "exit roundabout", "exit rotary"]);
/** A maneuver this close (meters) is "now" */
const NOW_M = 15;
/** The maneuver after the next one is shown when it comes this soon after it (meters) */
const THEN_M = 150;

export interface LaneView {
	/** SVG path (48×48 view box) of the lane arrows */
	d: string;
	/** the lane leads to the next maneuver */
	valid: boolean;
}

export interface Guidance {
	/** SVG path (48×48 view box) of the maneuver, empty for the arrival (pin) */
	icon: string;
	arrive: boolean;
	/** "250 m", "1.2 km", "Now" */
	distance: string;
	/** "Turn right", "At the roundabout, take the 2nd exit" */
	instruction: string;
	/** "onto Rue de Paris" */
	street: string;
	lanes: LaneView[];
	/** "Use the 2 left lanes" */
	laneHint: string;
	then: { icon: string; arrive: boolean; instruction: string } | null;
}

export interface Remaining {
	meters: number;
	seconds: number;
	/** "4.3 km" */
	distance: string;
	/** "12 min", "1 h 05" */
	time: string;
	/** clock time of arrival, "14:32" */
	arrival: string;
}

// ------------------------------------------------------------ formatting

export function formatDistance(m: number): string {
	if (m < NOW_M) return "Now";
	if (m < 100) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
	if (m < 1000) return `${Math.round(m / 50) * 50} m`;
	if (m < 10_000) return `${(m / 1000).toFixed(1)} km`;
	return `${Math.round(m / 1000)} km`;
}

export function formatDuration(s: number): string {
	const min = Math.round(s / 60);
	if (min < 1) return "< 1 min";
	if (min < 60) return `${min} min`;
	return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
}

const ordinal = (n: number) => {
	const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
	return `${n}${s}`;
};

// ------------------------------------------------------------ icons

/** Angle of a modifier, degrees clockwise from straight ahead. */
function modifierAngle(modifier: string): number {
	switch (modifier) {
		case "sharp right": return 135;
		case "right": return 90;
		case "slight right": return 40;
		case "slight left": return -40;
		case "left": return -90;
		case "sharp left": return -135;
		case "uturn": return -180; // right-hand traffic: U-turns go left
		default: return 0;
	}
}

const f = (n: number) => Math.round(n * 10) / 10;

/** Arrow head at (x, y) pointing along (dx, dy). */
function head(x: number, y: number, dx: number, dy: number, size: number): string {
	const parts: string[] = [];
	for (const a of [-0.65, 0.65]) {
		const c = Math.cos(a);
		const s = Math.sin(a);
		const bx = -(dx * c - dy * s);
		const by = -(dx * s + dy * c);
		parts.push(`M${f(x + bx * size)} ${f(y + by * size)}L${f(x)} ${f(y)}`);
	}
	return parts.join("");
}

/** Arrow turning by `angle` degrees (0 straight, 90 right, ±180 U-turn). */
export function arrowPath(angle: number): string {
	if (Math.abs(angle) >= 170) {
		// U-turn: up, over the top towards its side, down
		const s = angle > 0 ? 1 : -1;
		const x1 = 24 - 7 * s;
		const x2 = 24 + 7 * s;
		return `M${x1} 42V20a7 7 0 0 ${s > 0 ? 1 : 0} ${14 * s} 0V34` + head(x2, 34, 0, 1, 8);
	}
	if (angle === 0) return "M24 42V7" + head(24, 7, 0, -1, 9);
	const r = (angle * Math.PI) / 180;
	const dx = Math.sin(r);
	const dy = -Math.cos(r);
	const len = Math.abs(angle) > 100 ? 13 : 16;
	const ex = 24 + dx * len;
	const ey = 22 + dy * len;
	return `M24 42V22L${f(ex)} ${f(ey)}` + head(ex, ey, dx, dy, 8);
}

/** Roundabout: a ring, entered from the bottom, left by `angle`. */
function roundaboutPath(angle: number): string {
	const r = (angle * Math.PI) / 180;
	const dx = Math.sin(r);
	const dy = -Math.cos(r);
	const sx = 24 + dx * 7;
	const sy = 22 + dy * 7;
	const ex = 24 + dx * 18;
	const ey = 22 + dy * 18;
	return `M24 44V29M17 22a7 7 0 1 0 14 0a7 7 0 1 0 -14 0M${f(sx)} ${f(sy)}L${f(ex)} ${f(ey)}` + head(ex, ey, dx, dy, 7);
}

export function maneuverIcon(step: RouteStep): string {
	if (step.type === "arrive") return "";
	if (step.type === "roundabout" || step.type === "rotary" || step.type === "roundabout turn") {
		return roundaboutPath(modifierAngle(step.modifier));
	}
	return arrowPath(modifierAngle(step.modifier));
}

const LANE_ANGLES: Record<string, number> = {
	"sharp left": -135, left: -90, "slight left": -40, straight: 0, none: 0,
	"slight right": 40, right: 90, "sharp right": 135, uturn: -180,
};

export function lanePath(lane: Lane): string {
	const indications = lane.indications.length ? lane.indications : ["none"];
	return [...new Set(indications.map((i) => LANE_ANGLES[i] ?? 0))].map(arrowPath).join("");
}

/** "Use the left lane", "Use the 2 right lanes", "" when every lane fits. */
export function laneHint(lanes: Lane[]): string {
	const valid = lanes.map((l, i) => (l.valid ? i : -1)).filter((i) => i >= 0);
	if (valid.length === 0 || valid.length === lanes.length) return "";
	const n = valid.length;
	const which = valid[0] === 0 ? "left" : valid[n - 1] === lanes.length - 1 ? "right" : "middle";
	return n === 1 ? `Use the ${which} lane` : `Use the ${n} ${which} lanes`;
}

// ------------------------------------------------------------ instructions

function side(modifier: string): string {
	return modifier.includes("left") ? "left" : modifier.includes("right") ? "right" : "";
}

function turnText(modifier: string): string {
	switch (modifier) {
		case "uturn": return "Make a U-turn";
		case "straight": return "Go straight";
		case "slight left": return "Bear left";
		case "slight right": return "Bear right";
		case "sharp left": return "Turn sharp left";
		case "sharp right": return "Turn sharp right";
		case "left": return "Turn left";
		case "right": return "Turn right";
		default: return "Continue";
	}
}

export function instruction(step: RouteStep): string {
	const s = side(step.modifier);
	switch (step.type) {
		case "arrive":
			return s ? `Arrive, destination on the ${s}` : "Arrive at the destination";
		case "roundabout":
		case "rotary":
			return step.exit ? `At the roundabout, take the ${ordinal(step.exit)} exit` : "Enter the roundabout";
		case "roundabout turn":
			return `At the roundabout, ${turnText(step.modifier).toLowerCase()}`;
		case "fork":
			return s ? `Keep ${s}` : "Keep straight";
		case "merge":
			return s ? `Merge ${s}` : "Merge";
		case "on ramp":
			return s ? `Take the ramp on the ${s}` : "Take the ramp";
		case "off ramp":
			return s ? `Take the exit on the ${s}` : "Take the exit";
		case "end of road":
			return s ? `At the end of the road, turn ${s}` : "At the end of the road, continue";
		case "continue":
			return step.modifier === "uturn" ? "Make a U-turn" : s ? `Keep ${s}` : "Continue straight";
		default:
			return turnText(step.modifier);
	}
}

function streetText(step: RouteStep): string {
	if (step.type === "arrive") return "";
	const road = step.name && step.ref ? `${step.name} (${step.ref})` : step.name || step.ref;
	return road ? `onto ${road}` : "";
}

// ------------------------------------------------------------ guidance

/** Index of the next maneuver the driver has to do, `along` meters into the route. */
export function nextStepIndex(steps: RouteStep[], along: number): number {
	for (let i = 0; i < steps.length; i++) {
		if (SILENT.has(steps[i].type)) continue;
		if (steps[i].along > along - 5) return i;
	}
	return -1;
}

export function guidance(route: Route, along: number): Guidance | null {
	const index = nextStepIndex(route.steps, along);
	if (index < 0) return null;
	const step = route.steps[index];
	let then: Guidance["then"] = null;
	for (let j = index + 1; j < route.steps.length; j++) {
		const later = route.steps[j];
		if (SILENT.has(later.type)) continue;
		if (later.along - step.along <= THEN_M) {
			then = { icon: maneuverIcon(later), arrive: later.type === "arrive", instruction: instruction(later) };
		}
		break;
	}
	const lanes = step.lanes && step.lanes.length > 1 ? step.lanes : [];
	return {
		icon: maneuverIcon(step),
		arrive: step.type === "arrive",
		distance: formatDistance(Math.max(0, step.along - along)),
		instruction: instruction(step),
		street: streetText(step),
		lanes: lanes.map((l) => ({ d: lanePath(l), valid: l.valid })),
		laneHint: laneHint(lanes),
		then,
	};
}

/** Distance and time left from `along` meters into the route. */
export function remaining(route: Route, along: number, now: number): Remaining {
	const meters = Math.max(0, route.distance - along);
	let seconds = 0;
	const steps = route.steps;
	if (steps.length > 0) {
		// each step's duration covers its stretch: count the part of it still ahead
		let total = 0;
		for (const step of steps) {
			total += step.duration;
			const end = step.along + step.distance;
			if (end <= along) continue;
			const ahead = step.distance > 0 ? Math.min(1, (end - along) / step.distance) : 0;
			seconds += step.duration * ahead;
		}
		// the route duration may be corrected (bike on a foot profile): steps follow it
		if (total > 0) seconds *= route.duration / total;
	} else if (route.distance > 0) {
		seconds = route.duration * (meters / route.distance);
	}
	const arrival = new Date(now + seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	return { meters, seconds, distance: formatDistance(meters).replace("Now", "0 m"), time: formatDuration(seconds), arrival };
}
