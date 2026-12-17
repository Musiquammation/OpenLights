# OpenLights server (production image, used by Northflank, which builds the `prod` branch).
# The database starts empty and nothing is imported from OpenStreetMap: `make prod` saves the
# database before a deployment and restores it once the new server is online, through the
# admin endpoints enabled by the ADMIN_KEY environment variable (Northflank secret).
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app

COPY src/server/requirements.txt src/server/requirements.txt
RUN pip install --no-cache-dir -r src/server/requirements.txt

COPY protocols protocols
COPY src/server src/server
RUN mkdir -p src/server/generated dist/data \
	&& python -m grpc_tools.protoc -Iprotocols --python_out=src/server/generated protocols/openlights.proto

# Production settings: the defaults of .env.example (HOST=0.0.0.0, PORT=8020); a Northflank environment
# variable named like a SHARED or SERVER key replaces its value (ADMIN_KEY: Northflank secret)
COPY .env.example .env.prod

EXPOSE 8020
WORKDIR /app/src
CMD ["python", "-B", "-m", "server.server", "--env", "/app/.env.prod"]
