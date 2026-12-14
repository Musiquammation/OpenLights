// leaflet-rotate patches the global `L`: it must exist before the plugin is evaluated.

import L from "leaflet";

(globalThis as unknown as { L: typeof L }).L = L;
