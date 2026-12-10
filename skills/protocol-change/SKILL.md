---
name: protocol-change
description: Change the client/server protobuf protocol of OpenLights safely.
---

# Changing the protocol

1. Edit `protocols/openlights.proto`. Never reuse or renumber a field tag; dates are
   `double` epoch ms; prefer adding fields over changing them.
2. Server: `bash scripts/venv.sh` regenerates `src/server/generated/openlights_pb2.py`
   (automatic in every make target). Update `src/server/api.py` (+ `ROUTES` for a new endpoint).
3. Client: the `.proto` is parsed at runtime (protobufjs, camelCase field names).
   Update `src/client/app/net/api.ts` and the types in `src/client/app/model/types.ts`.
4. Tests: section 4 (codec + API) and section 5 (real client ↔ server).
