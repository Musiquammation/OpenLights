"""Number of the deployed version. `make prod` (scripts/prod.sh) increments it at every
deployment, then reads it on GET /api/version to know when the new server is online."""

VERSION_CODE = 4
