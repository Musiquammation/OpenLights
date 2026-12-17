// Zoom scale (touch screens only), in the spirit of the camera zoom of Snapchat: a finger
// held on the right edge of the map (or slid along it) shows a vertical scale, and sliding
// it zooms (up: closer, down: farther), around the position while the map follows it.
// Hidden the rest of the time, so that it never covers the map.
//
// While a light is framed with the position, the part of the scale that would push one of
// them out of view is locked: the user may only zoom out from the framing.

import type { MapView } from "@/client/app/map/mapView";

/** Zooms (MapLibre) at the bottom and the top of the scale */
const SCALE_MIN = 11;
const SCALE_MAX = 18.5;
/** A finger still this long (ms) on the edge shows the scale */
const HOLD_MS = 160;
/** ...or a finger sliding this far (px) along it */
const SLIDE_PX = 10;
/** A finger going sideways this far first (px) is a swipe (system back gesture): ignored */
const SWIPE_PX = 14;
/** The scale stays this long (ms) after the finger leaves */
const HIDE_MS = 1500;

const TOUCH_SCREEN = "(hover: none) and (pointer: coarse)";

/** "350 m", "1.2 km" */
export function formatSpan(meters: number): string {
	if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
	return `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km`;
}

/** Position on the scale (0: top, 1: bottom) of a zoom */
export function scaleFraction(zoom: number): number {
	return Math.min(Math.max((SCALE_MAX - zoom) / (SCALE_MAX - SCALE_MIN), 0), 1);
}

export function mountZoomScale(view: MapView, parent: HTMLElement = document.body): void {
	const edge = document.createElement("div");
	edge.className = "zoom-edge";
	edge.setAttribute("aria-hidden", "true");
	const scale = document.createElement("div");
	scale.className = "zoom-scale";
	scale.setAttribute("aria-hidden", "true");
	scale.innerHTML =
		'<div class="zs-track"><div class="zs-locked"><span>light in view</span></div><div class="zs-thumb"><span class="zs-label"></span></div></div>' +
		'<button class="zs-auto" type="button">Auto</button>';
	parent.append(edge, scale);
	const track = scale.querySelector<HTMLElement>(".zs-track")!;
	const locked = scale.querySelector<HTMLElement>(".zs-locked")!;
	const thumb = scale.querySelector<HTMLElement>(".zs-thumb")!;
	const label = scale.querySelector<HTMLElement>(".zs-label")!;
	const auto = scale.querySelector<HTMLButtonElement>(".zs-auto")!;
	// One tick per zoom level
	track.style.setProperty("--levels", String(SCALE_MAX - SCALE_MIN));

	let touchId: number | null = null;
	let start = { x: 0, y: 0 };
	let holdTimer: ReturnType<typeof setTimeout> | null = null;
	let hideTimer: ReturnType<typeof setTimeout> | null = null;
	/** the finger zooms; the zoom it started from, and its height then */
	let dragging = false;
	let dragZoom = 0;
	let dragY = 0;
	let frame = 0;

	const render = () => {
		frame = 0;
		const state = view.zoomState();
		const height = track.clientHeight;
		thumb.style.transform = `translateY(${scaleFraction(state.zoom) * height}px)`;
		const map = view.map.getContainer();
		label.textContent = formatSpan(view.metersPerPixel() * map.clientWidth);
		// Locked above the zoom that keeps the framed light in view
		locked.style.height = state.limit === null ? "0" : `${scaleFraction(state.limit) * height}px`;
		scale.classList.toggle("limited", state.limit !== null);
		auto.classList.toggle("shown", state.auto && Math.abs(state.offset) > 0.05);
		if (scale.classList.contains("on")) frame = requestAnimationFrame(render);
	};

	const show = () => {
		if (hideTimer) clearTimeout(hideTimer);
		hideTimer = null;
		scale.classList.add("on");
		if (!frame) render();
	};
	const hideLater = () => {
		if (hideTimer) clearTimeout(hideTimer);
		hideTimer = setTimeout(() => {
			hideTimer = null;
			scale.classList.remove("on");
		}, HIDE_MS);
	};

	const activate = (y: number) => {
		if (holdTimer) clearTimeout(holdTimer);
		holdTimer = null;
		dragging = true;
		dragZoom = Math.min(Math.max(view.zoomState().zoom, SCALE_MIN), SCALE_MAX);
		dragY = y;
		edge.classList.add("active");
		show();
		navigator.vibrate?.(8);
	};

	const release = () => {
		if (holdTimer) clearTimeout(holdTimer);
		holdTimer = null;
		touchId = null;
		edge.classList.remove("active");
		if (dragging) hideLater();
		dragging = false;
	};

	const finger = (e: TouchEvent) => [...e.changedTouches].find((t) => t.identifier === touchId);

	edge.addEventListener(
		"touchstart",
		(e) => {
			if (!matchMedia(TOUCH_SCREEN).matches || touchId !== null) return;
			const t = e.changedTouches[0];
			e.preventDefault();
			touchId = t.identifier;
			start = { x: t.clientX, y: t.clientY };
			holdTimer = setTimeout(() => activate(start.y), HOLD_MS);
		},
		{ passive: false },
	);
	edge.addEventListener(
		"touchmove",
		(e) => {
			const t = finger(e);
			if (!t) return;
			e.preventDefault();
			const dx = Math.abs(t.clientX - start.x);
			const dy = Math.abs(t.clientY - start.y);
			if (!dragging) {
				if (holdTimer && dx > SWIPE_PX && dx > dy) {
					// A sideways swipe, not for the scale: ignored until the finger leaves
					clearTimeout(holdTimer);
					holdTimer = null;
				} else if (holdTimer && dy > SLIDE_PX) activate(start.y);
				if (!dragging) return;
			}
			// Up: closer. One zoom level per tick of the scale.
			const perPixel = (SCALE_MAX - SCALE_MIN) / Math.max(track.clientHeight, 1);
			const wanted = Math.min(Math.max(dragZoom + (dragY - t.clientY) * perPixel, SCALE_MIN), SCALE_MAX);
			const applied = view.setUserZoom(wanted);
			// Stopped by a bound (or the framed light): going back zooms back at once
			if (Math.abs(applied - wanted) > 1e-3 || wanted === SCALE_MIN || wanted === SCALE_MAX) {
				dragZoom = Math.min(Math.max(applied, SCALE_MIN), SCALE_MAX);
				dragY = t.clientY;
			}
		},
		{ passive: false },
	);
	edge.addEventListener("touchend", (e) => finger(e) && release());
	edge.addEventListener("touchcancel", (e) => finger(e) && release());

	auto.addEventListener("click", () => {
		view.resetUserZoom();
		show();
		hideLater();
	});
}
