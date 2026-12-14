// Types of the leaflet-rotate plugin (it ships none).

import "leaflet";

declare module "leaflet-rotate";

declare module "leaflet" {
	interface MapOptions {
		rotate?: boolean;
		bearing?: number;
		rotateControl?: boolean | { position?: ControlPosition; closeOnZeroBearing?: boolean; visualizePitch?: boolean };
		shiftKeyRotate?: boolean;
		pitchDrag?: boolean;
		touchRotate?: boolean;
		touchPitch?: boolean;
		compassBearing?: boolean;
	}
	namespace control {
		function rotate(options?: { position?: ControlPosition; closeOnZeroBearing?: boolean; visualizePitch?: boolean }): Control;
	}
	interface Map {
		/** degrees, clockwise rotation of the map: -heading puts the heading up */
		setBearing(degrees: number, options?: { animate?: boolean; duration?: number }): this;
		getBearing(): number;
	}
}
