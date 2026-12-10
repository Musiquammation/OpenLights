// Section 4: protobuf codec (the same .proto as the Python server).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ProtoCodec } from "@/client/app/net/proto";
import { EventType } from "@/client/app/model/types";
import { USER } from "./helpers";

const codec = ProtoCodec.fromSource(readFileSync("protocols/openlights.proto", "utf8"));

describe("protobuf codec", () => {
	it("roundtrips an event batch with camelCase fields", () => {
		const batch = { events: [{ lightId: 12, dateMs: 1_700_000_000_123, type: EventType.SO, userId: USER }] };
		const bytes = codec.encode("EventBatch", batch);
		expect(codec.decode("EventBatch", bytes)).toEqual(batch);
	});

	it("handles the circle / corridor oneof", () => {
		const corridor = { corridor: { points: [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }], widthM: 30 }, maxEventsPerLight: 0 };
		const decoded = codec.decode("LightsQuery", codec.encode("LightsQuery", corridor));
		expect(decoded.corridor.points).toHaveLength(2);
		expect(decoded.circle).toBeUndefined();
	});

	it("decodes int64 OSM ids as numbers", () => {
		const bytes = codec.encode("Light", { id: 1, osmNodeId: 12_345_678_901, position: { lat: 1, lon: 2 } });
		expect(codec.decode("Light", bytes).osmNodeId).toBe(12_345_678_901);
	});

	it("rejects invalid messages", () => {
		expect(() => codec.encode("LightEvent", { lightId: "x" })).toThrow();
	});
});
