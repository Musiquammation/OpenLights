#!/usr/bin/env bash
# Creates the Python virtualenv (.venv) and generates the Python protobuf code.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -x .venv/bin/python ]]; then
	python3 -m venv .venv
fi
if ! .venv/bin/python -c "import google.protobuf, grpc_tools" 2>/dev/null; then
	echo "[venv] installing python dependencies"
	.venv/bin/pip install -q -r src/server/requirements.txt
fi
mkdir -p src/server/generated
touch src/server/generated/__init__.py
if [[ ! -f src/server/generated/openlights_pb2.py || protocols/openlights.proto -nt src/server/generated/openlights_pb2.py ]]; then
	.venv/bin/python -m grpc_tools.protoc -Iprotocols --python_out=src/server/generated protocols/openlights.proto
	echo "[venv] generated src/server/generated/openlights_pb2.py"
fi
