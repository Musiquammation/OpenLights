# OpenLights server (production image, used by Northflank).
# The traffic lights of OSM_IMPORT_AREA are imported from OpenStreetMap at the first start
# (empty database), without any synthetic event: --debug is never passed here.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app

COPY src/server/requirements.txt src/server/requirements.txt
RUN pip install --no-cache-dir -r src/server/requirements.txt

COPY protocols protocols
COPY src/server src/server
RUN mkdir -p src/server/generated dist/data \
	&& python -m grpc_tools.protoc -Iprotocols --python_out=src/server/generated protocols/openlights.proto

# Production settings: the defaults of .env.example (HOST=0.0.0.0, PORT=8020, Maisons-Alfort)
COPY .env.example .env.prod

EXPOSE 8020
WORKDIR /app/src
CMD ["python", "-B", "-m", "server.server", "--env", "/app/.env.prod"]
