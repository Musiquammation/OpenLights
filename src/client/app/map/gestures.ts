// Touch rotation threshold in the spirit of CoMaps / Organic Maps: a pinch turns the map
// only once the fingers have turned past a clear angle, so that zooming never rotates
// the map by accident. MapLibre already zooms out on a two-finger tap and zooms with one
// finger on a double tap held then dragged.

import type * as maplibregl from "maplibre-gl";

/** The fingers must turn this much (degrees) before the map turns. */
export const ROTATE_THRESHOLD = 15;
/** Threshold once the pinch already zoomed noticeably: the user wants to zoom, not to turn. */
export const ROTATE_THRESHOLD_ZOOMING = 25;
/** Pinch scale (|log2|) above which the gesture counts as a zoom */
const ZOOMING_SCALE = 0.2;

/** Whether a pinch should turn the map, from its rotation (degrees) and scale since the start. */
export function rotationUnlocked(turned: number, scale: number): boolean {
	const zooming = Math.abs(Math.log2(scale)) > ZOOMING_SCALE;
	return Math.abs(turned) >= (zooming ? ROTATE_THRESHOLD_ZOOMING : ROTATE_THRESHOLD);
}

interface Vector {
	x: number;
	y: number;
	mag(): number;
	angleWith(other: Vector): number;
}

/** MapLibre's private two-finger rotate handler */
interface RotateHandler {
	_startVector?: Vector;
	_isBelowThreshold(vector: Vector): boolean;
}

/**
 * Replaces MapLibre's rotation threshold (25 px along the fingers' circle) by an angle.
 * Once past it, MapLibre turns the map by the angle of each move: there is no jump.
 */
export function applyRotationThreshold(map: maplibregl.Map): void {
	const rotate = (map.touchZoomRotate as unknown as { _touchRotate?: RotateHandler })._touchRotate;
	if (!rotate || typeof rotate._isBelowThreshold !== "function") {
		console.warn("[map] rotation threshold not applied: MapLibre internals changed");
		return;
	}
	rotate._isBelowThreshold = function (this: RotateHandler, vector: Vector): boolean {
		const start = this._startVector;
		if (!start) return true;
		const turned = (vector.angleWith(start) * 180) / Math.PI;
		return !rotationUnlocked(turned, vector.mag() / start.mag());
	};
}
