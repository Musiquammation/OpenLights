// Protobuf codec (protobufjs runtime, parses protocols/openlights.proto).
// In the browser the .proto file is served from client/public/protocols.

import protobuf from "protobufjs";

export type ProtoObject = Record<string, any>;

export class ProtoCodec {
	constructor(private readonly root: protobuf.Root) {}

	static fromSource(source: string): ProtoCodec {
		return new ProtoCodec(protobuf.parse(source, { keepCase: false }).root);
	}

	static async fetch(url = "protocols/openlights.proto"): Promise<ProtoCodec> {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`cannot load ${url}: HTTP ${response.status}`);
		return ProtoCodec.fromSource(await response.text());
	}

	private type(name: string): protobuf.Type {
		return this.root.lookupType(`openlights.${name}`);
	}

	encode(typeName: string, value: ProtoObject): Uint8Array {
		const type = this.type(typeName);
		const error = type.verify(value);
		if (error) throw new Error(`invalid ${typeName}: ${error}`);
		return type.encode(type.fromObject(value)).finish();
	}

	decode<T = ProtoObject>(typeName: string, bytes: Uint8Array): T {
		const type = this.type(typeName);
		return type.toObject(type.decode(bytes), { longs: Number, enums: Number, defaults: true, arrays: true }) as T;
	}
}
